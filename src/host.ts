// codeshare host: serves a local launcher, plus the guest UI, a shared terminal, and
// live-synced files for whichever folder is being shared, entirely from this machine.

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WebSocketServer, WebSocket } from "ws";
import pty from "node-pty";
import type { IPty } from "node-pty";
import * as Y from "yjs";
import { boardToJSON, isBoardFile, loadBoardJSON } from "codeshare-whiteboard/server";

// ---------- config ----------

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string", short: "p", default: "4000" },
    tunnel: { type: "boolean", short: "t", default: false },
    "no-open": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(`Usage: codeshare [folder | project name] [--tunnel] [--port 4000] [--no-open]

  (nothing)     Open the launcher in your browser and pick a folder there
  folder        Share this folder right away (e.g. "codeshare ." for the current one)
  project name  Share a project saved in the launcher, by name
  --tunnel      Also create a public link via a free Cloudflare quick tunnel
  --port, -p    Port to listen on (default: 4000)
  --no-open     Don't open the browser automatically`);
  process.exit(0);
}

const port = Number(values.port);
const isWin = process.platform === "win32";
const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "..", "public");
const projectsFile = process.env.CODESHARE_PROJECTS ?? path.join(here, "..", "projects.json");

// Never listed, opened, or watched.
const HIDDEN = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build", ".DS_Store"]);
const MAX_FILE_BYTES = 1024 * 1024;
const SCROLLBACK_MAX = 200_000;
const COLORS = ["#f97316", "#22c55e", "#3b82f6", "#e11d48", "#a855f7", "#14b8a6", "#eab308", "#ec4899"];

// ---------- types + session state ----------

type Role = "read" | "edit" | "full";

interface Guest {
  id: number;
  ws: WebSocket;
  name: string;
  addr: string;
  color: string;
  role: Role | null; // null until approved
  isHost: boolean;
  open: Set<string>; // file keys this guest has open
  view: View; // what they're looking at, relayed to anyone following them
  following: number | null; // id of the person whose view they follow
}

interface View {
  path: string | null;
  line: number; // first visible line (1-based) in text files
}

interface FileDoc {
  key: string;
  abs: string;
  doc: Y.Doc;
  text: Y.Text | null; // null for whiteboards, whose content lives under the "whiteboard" map
  eol: string;
  lastDisk: string; // normalized content we last read from / wrote to disk
  writeTimer?: NodeJS.Timeout;
}

interface Session {
  tunnel?: ChildProcess;
  tunnelUrl?: string;
  tunnelState: "off" | "starting" | "on" | "error";
  watcher?: fs.FSWatcher;
}

// One folder is shared at a time. These are reset by startSession/endSession.
let session: Session | null = null;
let root = "";
let realRoot = "";
let guestSecret = "";
let hostSecret = "";

const guests = new Set<Guest>();
let nextGuestId = 1;
let shuttingDown = false;

// ---------- logging + approvals ----------

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let rlClosed = false;
const waiting: Guest[] = []; // guests awaiting a decision, in arrival order
let asking: { g: Guest; ac: AbortController } | null = null; // current terminal prompt

function log(msg: string) {
  if (asking && process.stdout.isTTY) {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    console.log(msg);
    rl.prompt(true);
  } else {
    console.log(msg);
  }
}

function requestApproval(g: Guest) {
  waiting.push(g);
  send(g, { t: "waiting" });
  log(`  ${g.name} is waiting for approval...`);
  broadcast({ t: "join-request", id: g.id, name: g.name, addr: g.addr }, (h) => h.isHost);
  askNext();
}

/** Approve or decline a waiting guest. Called from the terminal prompt or the host's browser. */
function decide(g: Guest, role: Role | null, via: "terminal" | "browser") {
  const i = waiting.indexOf(g);
  if (i === -1) return; // already decided
  waiting.splice(i, 1);
  broadcast({ t: "join-resolved", id: g.id }, (h) => h.isHost);
  if (asking?.g === g) {
    asking.ac.abort();
    asking = null;
    if (via === "browser") console.log("(answered in the browser)");
  }
  if (g.ws.readyState === WebSocket.OPEN) {
    if (role) approve(g, role);
    else {
      send(g, { t: "denied" });
      g.ws.close(1000, "Declined by host");
      log(`  Declined ${g.name}.`);
    }
  }
  askNext();
}

function askNext() {
  if (asking || rlClosed) return;
  const g = waiting.find((w) => w.ws.readyState === WebSocket.OPEN);
  if (!g) return;
  const ac = new AbortController();
  asking = { g, ac };
  process.stdout.write("\x07"); // bell so the host notices
  rl.question(
    `\n\x1b[1m${g.name}\x1b[0m (${g.addr}) wants to join.\n  [f]ull (edit + terminal)  [e]dit files  [r]ead-only  [N]o: `,
    { signal: ac.signal },
    (answer) => {
      if (asking?.g !== g) return;
      asking = null;
      const a = answer.trim().toLowerCase();
      decide(g, a.startsWith("f") ? "full" : a.startsWith("e") ? "edit" : a.startsWith("r") ? "read" : null, "terminal");
    },
  );
}

// ---------- helpers ----------

function send(g: Guest, msg: unknown) {
  if (g.ws.readyState === WebSocket.OPEN) g.ws.send(JSON.stringify(msg));
}

function broadcast(msg: unknown, filter: (g: Guest) => boolean = () => true) {
  const data = JSON.stringify(msg);
  for (const g of guests) {
    if (g.role && filter(g) && g.ws.readyState === WebSocket.OPEN) g.ws.send(data);
  }
}

function sanitizeName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, 32) : "";
  return s || "Guest";
}

function secretMatches(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || !expected) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const toB64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolve a client-supplied relative path, refusing anything outside the shared folder. */
async function resolveSafe(rel: unknown): Promise<{ abs: string; key: string } | null> {
  if (!session || typeof rel !== "string" || rel.length > 1024 || rel.includes("\0")) return null;
  const abs = path.resolve(root, rel);
  if (!isInside(root, abs)) return null;
  const key = path.relative(root, abs).split(path.sep).join("/");
  if (key.split("/").some((seg) => HIDDEN.has(seg))) return null;
  try {
    // Follow symlinks and make sure the real target is still inside.
    if (!isInside(realRoot, await fsp.realpath(abs))) return null;
  } catch {
    return null;
  }
  return { abs, key };
}

function people() {
  return [...guests]
    .filter((g) => g.role)
    .map((g) => ({ id: g.id, name: g.name, color: g.color, role: g.role, isHost: g.isHost, following: g.following }));
}

function sendView(to: Guest, of: Guest) {
  send(to, { t: "follow-view", id: of.id, path: of.view.path, line: of.view.line });
}

function approve(g: Guest, role: Role) {
  g.role = role;
  send(g, { t: "welcome", role, isHost: g.isHost, you: { id: g.id, name: g.name, color: g.color }, rootName: path.basename(root), running });
  send(g, { t: "term-output", data: scrollback });
  if (g.isHost) {
    send(g, { t: "host-info", ...hostInfo() });
    for (const w of waiting) send(g, { t: "join-request", id: w.id, name: w.name, addr: w.addr });
  }
  broadcast({ t: "people", people: people() });
  log(`  \x1b[32m${g.name} joined (${role}).\x1b[0m`);
}

// ---------- links ----------

// Adapters friends can't reach: VMs, WSL, Bluetooth, VPN shims.
const VIRTUAL_ADAPTER = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|Bluetooth|Loopback|OpenVPN|Npcap|docker/i;

function lanAddresses(): { ip: string; label: string }[] {
  const found: { ip: string; label: string }[] = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const i of infos ?? []) {
      if (i.family !== "IPv4" || i.internal) continue;
      if (i.address.startsWith("169.254.")) continue; // link-local: adapter isn't actually connected
      if (i.address.startsWith("192.168.56.")) continue; // VirtualBox host-only default
      if (VIRTUAL_ADAPTER.test(name)) continue;
      found.push({ ip: i.address, label: /tailscale/i.test(name) ? "Tailscale" : "Network" });
    }
  }
  return found;
}

function links() {
  return {
    host: `http://localhost:${port}/#${hostSecret}`,
    lan: lanAddresses().map(({ ip, label }) => ({ label, url: `http://${ip}:${port}/#${guestSecret}` })),
    public: session?.tunnelUrl ? `${session.tunnelUrl}/#${guestSecret}` : null,
  };
}

function hostInfo() {
  return { links: links(), tunnel: session?.tunnelState ?? "off" };
}

function notifyHosts() {
  broadcast({ t: "host-info", ...hostInfo() }, (h) => h.isHost);
}

// ---------- shared terminal ----------

const shell = isWin ? "powershell.exe" : process.env.SHELL || "bash";
let term: IPty | undefined;
let scrollback = "";

// The shell prints this invisible escape sequence every time it shows a prompt,
// which tells us a program started with Run has finished.
const PROMPT_MARK = "\x1b]633;D\x07";
let running = false;

function setRunning(value: boolean) {
  if (running === value) return;
  running = value;
  broadcast({ t: "run-state", running });
}

function shellLaunch(): { args: string[]; env: Record<string, string> } {
  const env = { ...process.env } as Record<string, string>;
  if (isWin) {
    // Runs after the user's profile, so it wraps whatever prompt they have (conda, oh-my-posh...).
    const setup = [
      "$global:__codesharePrompt = $function:prompt",
      "function global:prompt { [Console]::Write([char]27 + ']633;D' + [char]7); & $global:__codesharePrompt }",
    ].join("\n");
    return { args: ["-NoExit", "-EncodedCommand", Buffer.from(setup, "utf16le").toString("base64")], env };
  }
  const mark = `printf '\\033]633;D\\007'`;
  env.PROMPT_COMMAND = env.PROMPT_COMMAND ? `${mark}; ${env.PROMPT_COMMAND}` : mark;
  return { args: [], env };
}

function startShell() {
  const { args, env } = shellLaunch();
  const t = pty.spawn(shell, args, { name: "xterm-256color", cols: 100, rows: 30, cwd: root, env });
  term = t;
  let carry = ""; // the marker can be split across chunks
  t.onData((raw) => {
    if (term !== t) return; // output from a shell that's been replaced
    const combined = carry + raw;
    const sawPrompt = combined.includes(PROMPT_MARK);
    carry = sawPrompt ? "" : combined.slice(-PROMPT_MARK.length);
    const data = raw.split(PROMPT_MARK).join("");
    if (data) {
      scrollback = (scrollback + data).slice(-SCROLLBACK_MAX);
      broadcast({ t: "term-output", data });
    }
    if (sawPrompt) setRunning(false);
  });
  t.onExit(() => {
    if (term !== t || shuttingDown) return;
    setRunning(false);
    broadcast({ t: "term-output", data: "\r\n\x1b[2m[shell exited, restarting]\x1b[0m\r\n" });
    startShell();
  });
}

// ---------- run button ----------

let lastStopAt = 0;
const buildDir = path.join(os.tmpdir(), "codeshare-run");

function quoteArg(p: string) {
  return isWin ? `'${p.replace(/'/g, "''")}'` : `'${p.replace(/'/g, `'\\''`)}'`;
}

const INTERPRETERS: Record<string, string> = {
  ".py": isWin ? "python" : "python3",
  ".js": "node", ".mjs": "node", ".cjs": "node", ".ts": "node", ".mts": "node",
  ".rb": "ruby", ".php": "php", ".pl": "perl", ".lua": "lua", ".r": "Rscript", ".jl": "julia",
  ".go": "go run", ".java": "java", ".dart": "dart run", ".swift": "swift", ".sh": "bash",
};

/** The shell command that runs a file, chosen by extension. Null if we don't know how. */
function runCommand(abs: string): string | null {
  const ext = path.extname(abs).toLowerCase();
  const file = quoteArg(abs);
  if (ext in INTERPRETERS) return `${INTERPRETERS[ext]} ${file}`;
  if (ext === ".ps1") return isWin ? `& ${file}` : `pwsh ${file}`;

  // Compiled languages: build into a temp dir (not the shared folder), then run.
  const compilers: Record<string, string> = { ".c": "gcc", ".cpp": "g++", ".cc": "g++", ".cxx": "g++", ".rs": "rustc" };
  if (ext in compilers) {
    fs.mkdirSync(buildDir, { recursive: true });
    const exe = quoteArg(path.join(buildDir, path.basename(abs, ext) + (isWin ? ".exe" : "")));
    const compile = `${compilers[ext]} ${file} -o ${exe}`;
    // Windows PowerShell 5.1 has no &&.
    return isWin ? `${compile}; if ($?) { & ${exe} }` : `${compile} && ${exe}`;
  }
  return null;
}

// ---------- files + live docs ----------

const docs = new Map<string, Promise<FileDoc | string>>();
const loadedDocs = new Set<FileDoc>();

async function listDir(rel: unknown) {
  const target = await resolveSafe(rel);
  if (!target) return null;
  try {
    const entries = await fsp.readdir(target.abs, { withFileTypes: true });
    return entries
      .filter((e) => !HIDDEN.has(e.name))
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name)));
  } catch {
    return null;
  }
}

function flushWrite(fd: FileDoc) {
  clearTimeout(fd.writeTimer);
  fd.writeTimer = undefined;
  const content = fd.text ? fd.text.toString() : boardToJSON(fd.doc);
  // Never write a file we'd refuse to open again.
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("over 1 MB, not saved. Erase something to save again");
  fd.lastDisk = content;
  fs.writeFileSync(fd.abs, fd.eol === "\n" ? content : content.replace(/\n/g, fd.eol));
}

function flushAllWrites() {
  for (const fd of loadedDocs) {
    if (!fd.writeTimer) continue;
    try {
      flushWrite(fd);
    } catch (err) {
      log(`  Failed to save ${fd.key}: ${(err as Error).message}`);
    }
  }
}

function scheduleWrite(fd: FileDoc) {
  clearTimeout(fd.writeTimer);
  fd.writeTimer = setTimeout(() => {
    try {
      flushWrite(fd);
    } catch (err) {
      const message = `Failed to save ${fd.key}: ${(err as Error).message}`;
      log(`  ${message}`);
      broadcast({ t: "save-error", path: fd.key, message }, (g) => g.open.has(fd.key));
    }
  }, 250);
}

async function loadDoc(abs: string, key: string): Promise<FileDoc | string> {
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat?.isFile()) return "Not a file";
  if (stat.size > MAX_FILE_BYTES) return "File is too large to open (over 1 MB)";
  const raw = await fsp.readFile(abs, "utf8");
  if (raw.includes("\0")) return "Binary files can't be opened";

  // CodeMirror counts line breaks as one character, so keep \n in the doc and restore CRLF on save.
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const content = raw.replace(/\r\n/g, "\n");
  const doc = new Y.Doc();
  let text: Y.Text | null = null;
  if (isBoardFile(abs)) loadBoardJSON(doc, content); // validates; "" or junk gives an empty board
  else {
    text = doc.getText("content");
    text.insert(0, content);
  }
  const fd: FileDoc = { key, abs, doc, text, eol, lastDisk: content };

  doc.on("update", (update: Uint8Array, origin: unknown) => {
    broadcast({ t: "doc-update", path: key, update: toB64(update) }, (g) => g !== origin && g.open.has(key));
    if (origin !== "disk") scheduleWrite(fd);
  });
  loadedDocs.add(fd);
  return fd;
}

function getDoc(abs: string, key: string) {
  let p = docs.get(key);
  if (!p) {
    p = loadDoc(abs, key);
    docs.set(key, p);
    // Don't cache failures, so the file can be opened once it's fixed.
    p.then((r) => typeof r === "string" && docs.delete(key));
  }
  return p;
}

/** Apply an on-disk change (from the host's own editor, git, etc.) to the live doc. */
async function reloadFromDisk(key: string) {
  const fd = await docs.get(key);
  if (!fd || typeof fd === "string") return;
  let raw: string;
  try {
    raw = await fsp.readFile(fd.abs, "utf8");
  } catch {
    return; // deleted or locked; keep the in-memory copy
  }
  const next = raw.replace(/\r\n/g, "\n");
  if (next === fd.lastDisk) return; // our own write echoing back
  fd.lastDisk = next;
  const text = fd.text;
  if (!text) {
    // Whiteboards are replaced whole; the "disk" origin keeps this from being written straight back.
    fd.doc.transact(() => loadBoardJSON(fd.doc, next), "disk");
    return;
  }
  const cur = text.toString();
  if (cur === next) return;

  // Replace only the changed middle section so remote cursors stay put.
  let start = 0;
  while (start < cur.length && start < next.length && cur[start] === next[start]) start++;
  let endCur = cur.length;
  let endNext = next.length;
  while (endCur > start && endNext > start && cur[endCur - 1] === next[endNext - 1]) {
    endCur--;
    endNext--;
  }
  fd.doc.transact(() => {
    if (endCur > start) text.delete(start, endCur - start);
    if (endNext > start) text.insert(start, next.slice(start, endNext));
  }, "disk");
}

const reloadTimers = new Map<string, NodeJS.Timeout>();
let treeTimer: NodeJS.Timeout | undefined;

function watchFolder(): fs.FSWatcher | undefined {
  try {
    return fs.watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const key = filename.toString().split(path.sep).join("/");
      if (key.split("/").some((seg) => HIDDEN.has(seg))) return;

      clearTimeout(treeTimer);
      treeTimer = setTimeout(() => broadcast({ t: "tree-changed" }), 300);

      if (docs.has(key)) {
        clearTimeout(reloadTimers.get(key));
        reloadTimers.set(key, setTimeout(() => reloadFromDisk(key), 100));
      }
    });
  } catch (err) {
    log(`  File watching unavailable: ${(err as Error).message}`);
    return undefined;
  }
}

/** Creates untitled.board (or untitled-2.board, …) in the shared folder's root and returns its key. */
async function createBoard(): Promise<string | null> {
  const empty = boardToJSON(new Y.Doc());
  for (let n = 1; n < 100; n++) {
    const name = n === 1 ? "untitled.board" : `untitled-${n}.board`;
    try {
      await fsp.writeFile(path.join(root, name), empty, { flag: "wx" }); // wx: never overwrite
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
  }
  return null;
}

const WIN_BAD_CHARS = /[<>:"|?*]/;
const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Splits a typed name into path segments ("a/b.txt" creates inside a), or returns why it's not allowed. */
function parseName(raw: unknown): string[] | string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return "A name is required";
  if (name.length > 255) return "That name is too long";
  const segs = name.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") return `"${name}" isn't a valid name`;
    if (/[\x00-\x1f\\]/.test(seg)) return `"${name}" contains characters that aren't allowed`;
    if (isWin && (WIN_BAD_CHARS.test(seg) || WIN_RESERVED.test(seg) || /[. ]$/.test(seg))) {
      return `"${seg}" isn't a valid name on Windows`;
    }
    if (HIDDEN.has(seg)) return `"${seg}" is hidden from codeshare, so it can't be created here`;
  }
  return segs;
}

/** Resolves where a new entry would go inside an existing folder of the shared one. */
async function resolveNew(parentRel: string, segs: string[]): Promise<{ abs: string; key: string } | string> {
  const parent = await resolveSafe(parentRel);
  if (!parent) return "Path not allowed";
  const abs = path.join(parent.abs, ...segs);
  // Folders along the way that already exist may be symlinks, so check where they really lead.
  let existing = path.dirname(abs);
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  if (!isInside(realRoot, await fsp.realpath(existing))) return "Path not allowed";
  return { abs, key: path.relative(root, abs).split(path.sep).join("/") };
}

function fsErrorMessage(err: unknown, name: string): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EEXIST") return `"${name}" already exists`;
  if (code === "EPERM" || code === "EBUSY" || code === "EACCES") return `"${name}" is in use or locked`;
  return (err as Error).message;
}

/** Creates an empty file or folder and returns its key. */
async function createEntry(parentRel: string, segs: string[], dir: boolean): Promise<string> {
  const target = await resolveNew(parentRel, segs);
  if (typeof target === "string") throw new Error(target);
  try {
    await fsp.mkdir(path.dirname(target.abs), { recursive: true });
    if (dir) await fsp.mkdir(target.abs);
    else await fsp.writeFile(target.abs, isBoardFile(target.abs) ? boardToJSON(new Y.Doc()) : "", { flag: "wx" });
  } catch (err) {
    throw new Error(fsErrorMessage(err, segs.join("/")));
  }
  return target.key;
}

/** Renames a file or folder within its folder, closing any live docs under it. Returns [oldKey, newKey]. */
async function renameEntry(rel: unknown, segs: string[]): Promise<[string, string] | null> {
  const src = await resolveSafe(rel);
  if (!src || src.key === "") throw new Error("Path not allowed");
  const parentKey = src.key.includes("/") ? src.key.slice(0, src.key.lastIndexOf("/")) : "";
  const dest = await resolveNew(parentKey, segs);
  if (typeof dest === "string") throw new Error(dest);
  if (dest.key === src.key) return null;
  const caseOnly = samePath(src.abs, dest.abs); // "readme.md" -> "README.md" on Windows
  if (!caseOnly && isInside(src.abs, dest.abs)) throw new Error("Can't move a folder inside itself");
  const name = segs.join("/");
  if (!caseOnly && fs.existsSync(dest.abs)) throw new Error(`"${name}" already exists`);

  const affected = (key: string) => key === src.key || key.startsWith(src.key + "/");
  // Everything below is synchronous, so no edit can land between saving and renaming.
  try {
    fs.mkdirSync(path.dirname(dest.abs), { recursive: true });
    for (const fd of loadedDocs) if (fd.writeTimer && affected(fd.key)) flushWrite(fd);
    fs.renameSync(src.abs, dest.abs);
  } catch (err) {
    throw new Error(fsErrorMessage(err, name));
  }
  // Drop the live docs; clients reopen them from disk under the new name.
  for (const fd of loadedDocs) if (affected(fd.key)) loadedDocs.delete(fd);
  for (const key of [...docs.keys()]) if (affected(key)) docs.delete(key);
  for (const [key, timer] of reloadTimers) {
    if (!affected(key)) continue;
    clearTimeout(timer);
    reloadTimers.delete(key);
  }
  for (const g of guests) {
    for (const key of [...g.open]) if (affected(key)) g.open.delete(key);
    if (g.view.path && affected(g.view.path)) g.view = { path: null, line: 1 }; // they'll report the new name
  }
  return [src.key, dest.key];
}

// ---------- tunnel ----------

function startTunnel() {
  const s = session;
  if (!s || s.tunnel) return;
  s.tunnelState = "starting";
  s.tunnelUrl = undefined;
  notifyHosts();
  log("  Public:  starting Cloudflare tunnel...");

  const proc = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://localhost:${port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  s.tunnel = proc;
  let found = false;
  const onData = (buf: Buffer) => {
    const m = buf.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (!m || found || session !== s || m[0] === "https://api.trycloudflare.com") return;
    found = true;
    s.tunnelUrl = m[0];
    s.tunnelState = "on";
    log(`  \x1b[1mPublic:  ${m[0]}/#${guestSecret}\x1b[0m  <- send this to friends anywhere`);
    notifyHosts();
  };
  proc.stdout?.on("data", onData);
  proc.stderr?.on("data", onData);
  proc.on("error", () => {
    if (session !== s) return;
    log("  \x1b[33mcloudflared isn't installed, so there's no public link.\x1b[0m");
    log("  Install it with:  winget install --id Cloudflare.cloudflared   (then restart codeshare)");
  });
  proc.on("close", (code) => {
    if (session !== s || s.tunnel !== proc) return;
    s.tunnel = undefined;
    s.tunnelUrl = undefined;
    s.tunnelState = found ? "off" : "error";
    if (found) log(`  Tunnel stopped (exit ${code}).`);
    notifyHosts();
  });
}

// ---------- sessions ----------

function printLinks() {
  console.log(`\n\x1b[1mcodeshare\x1b[0m is sharing \x1b[36m${root}\x1b[0m\n`);
  const l = links();
  console.log(`  You:     ${l.host}   (host link, don't share)`);
  for (const { label, url } of l.lan) {
    console.log(`  ${`${label}:`.padEnd(9)}${url}   <- friends on the same ${label === "Tailscale" ? "tailnet" : "Wi-Fi"}`);
  }
  if (!l.lan.length) console.log(`  Network: no Wi-Fi/Ethernet connection found`);
}

function startSession(dir: string, withTunnel: boolean): string | null {
  if (session) return `Already sharing ${path.basename(root)}. Stop that session first.`;
  const abs = path.resolve(dir);
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) return `Not a folder: ${abs}`;

  root = abs;
  realRoot = fs.realpathSync(abs);
  // Prefixes let the page tell a host link (auto-join) from a guest link (ask for a name).
  guestSecret = "g" + crypto.randomBytes(16).toString("base64url");
  hostSecret = "h" + crypto.randomBytes(16).toString("base64url");
  session = { tunnelState: "off" };
  scrollback = "";
  running = false;
  startShell();
  session.watcher = watchFolder();
  rememberProject(abs);

  printLinks();
  if (withTunnel) startTunnel();
  else console.log(`  Public:  off. Use Invite > "Create public link" in the workspace, or start with --tunnel`);
  console.log(`\n  Approve guests in the workspace or here. "Full" access means they can run any command as you.`);
  console.log(`  Press Ctrl+C to quit codeshare.\n`);
  return null;
}

function endSession() {
  const s = session;
  if (!s) return;
  flushAllWrites();
  for (const g of guests) g.ws.close(1000, "Host ended the session");
  guests.clear();
  waiting.length = 0;
  if (asking) {
    asking.ac.abort();
    asking = null;
  }
  const t = term;
  term = undefined;
  try {
    t?.kill();
  } catch {
    // already gone
  }
  s.tunnel?.kill();
  s.watcher?.close();
  for (const timer of reloadTimers.values()) clearTimeout(timer);
  reloadTimers.clear();
  clearTimeout(treeTimer);
  docs.clear();
  loadedDocs.clear();
  scrollback = "";
  running = false;
  session = null;
  hostSecret = guestSecret = "";
  if (!shuttingDown) log(`\n  Stopped sharing ${root}.\n  Launcher: http://localhost:${port}/launcher\n`);
}

// ---------- saved projects ----------

interface Project {
  name: string;
  path: string;
  lastUsed: number;
}

const samePath = (a: string, b: string) =>
  isWin ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

function loadProjects(): Project[] {
  try {
    const raw = JSON.parse(fs.readFileSync(projectsFile, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p) => p && typeof p.path === "string")
      .map((p) => ({ name: String(p.name || path.basename(p.path)), path: String(p.path), lastUsed: Number(p.lastUsed) || 0 }));
  } catch {
    return [];
  }
}

function saveProjects(list: Project[]) {
  fs.writeFileSync(projectsFile, JSON.stringify(list, null, 2) + "\n");
}

function rememberProject(dir: string) {
  const list = loadProjects();
  let p = list.find((x) => samePath(x.path, dir));
  if (!p) {
    p = { name: path.basename(dir) || dir, path: dir, lastUsed: 0 };
    list.push(p);
  }
  p.lastUsed = Date.now();
  try {
    saveProjects(list);
  } catch (err) {
    log(`  Couldn't save project list: ${(err as Error).message}`);
  }
}

/** A CLI argument is either a folder path or the name of a saved project. */
function resolveFolderArg(arg: string): string | null {
  // `npm start` runs from the package dir; INIT_CWD is where the user actually typed it.
  const abs = path.resolve(process.env.INIT_CWD ?? process.cwd(), arg);
  if (fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) return abs;
  const match = loadProjects().find((p) => p.name.toLowerCase() === arg.toLowerCase());
  return match?.path ?? null;
}

// ---------- native folder picker ----------

let picking = false;

function pickFolder(): Promise<string | null> {
  // A topmost owner window so the dialog appears above the browser.
  const script = [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$d.Description = 'Choose a folder to share with codeshare'",
    "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
  ].join("\n");
  return new Promise((resolve) => {
    const proc = spawn("powershell.exe", ["-NoProfile", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let out = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.on("close", () => resolve(out.trim() || null));
    proc.on("error", () => resolve(null));
  });
}

// ---------- message handling ----------

async function handleMessage(g: Guest, msg: any) {
  const canEdit = g.role === "edit" || g.role === "full";

  switch (msg.t) {
    case "ls": {
      const entries = await listDir(msg.path);
      send(g, { t: "ls", path: msg.path, entries: entries ?? [], error: entries ? undefined : "Can't read folder" });
      break;
    }
    case "open": {
      const target = await resolveSafe(msg.path);
      if (!target) return send(g, { t: "open-error", path: msg.path, message: "Path not allowed" });
      const fd = await getDoc(target.abs, target.key);
      if (typeof fd === "string") return send(g, { t: "open-error", path: msg.path, message: fd });
      g.open.add(fd.key);
      send(g, { t: "doc-state", path: fd.key, update: toB64(Y.encodeStateAsUpdate(fd.doc)) });
      break;
    }
    case "close":
      if (typeof msg.path === "string") g.open.delete(msg.path);
      break;
    case "doc-update": {
      if (!canEdit || typeof msg.path !== "string" || !g.open.has(msg.path) || typeof msg.update !== "string") return;
      const fd = await docs.get(msg.path);
      if (fd && typeof fd !== "string") {
        try {
          Y.applyUpdate(fd.doc, fromB64(msg.update), g);
        } catch {
          // malformed update; ignore
        }
      }
      break;
    }
    case "awareness":
      if (typeof msg.path !== "string" || !g.open.has(msg.path) || typeof msg.update !== "string") return;
      broadcast({ t: "awareness", path: msg.path, update: msg.update }, (o) => o !== g && o.open.has(msg.path));
      break;
    case "view": {
      const p = msg.path === null || (typeof msg.path === "string" && g.open.has(msg.path)) ? msg.path : null;
      const line = Math.max(1, Math.min(10_000_000, Math.floor(Number(msg.line)) || 1));
      if (p === g.view.path && line === g.view.line) return;
      g.view = { path: p, line };
      for (const o of guests) if (o.role && o.following === g.id) sendView(o, g);
      break;
    }
    case "follow": {
      const target = msg.id === null ? null : [...guests].find((o) => o.id === msg.id && o.role && o !== g);
      if (target === undefined) return; // unknown or left already
      g.following = target?.id ?? null;
      if (target) sendView(g, target);
      broadcast({ t: "people", people: people() });
      break;
    }
    case "create-board": {
      if (!canEdit) return;
      const created = await createBoard();
      if (created) send(g, { t: "board-created", path: created });
      else send(g, { t: "open-error", path: "untitled.board", message: "Couldn't create the whiteboard" });
      break;
    }
    case "create": {
      if (!canEdit) return;
      const segs = parseName(msg.name);
      if (typeof segs === "string") return send(g, { t: "fs-error", message: segs });
      try {
        const key = await createEntry(typeof msg.parent === "string" ? msg.parent : "", segs, !!msg.dir);
        send(g, { t: "created", path: key, dir: !!msg.dir });
        broadcast({ t: "tree-changed" }); // don't wait on the watcher, which may be unavailable
        log(`  ${g.name} created ${key}${msg.dir ? "/" : ""}`);
      } catch (err) {
        send(g, { t: "fs-error", message: `Couldn't create: ${(err as Error).message}` });
      }
      break;
    }
    case "rename": {
      if (!canEdit) return;
      const segs = parseName(msg.name);
      if (typeof segs === "string") return send(g, { t: "fs-error", message: segs });
      try {
        const moved = await renameEntry(msg.path, segs);
        if (!moved) return;
        broadcast({ t: "renamed", from: moved[0], to: moved[1] });
        broadcast({ t: "tree-changed" });
        log(`  ${g.name} renamed ${moved[0]} to ${moved[1]}`);
      } catch (err) {
        send(g, { t: "fs-error", message: `Couldn't rename: ${(err as Error).message}` });
      }
      break;
    }
    case "term-input":
      if (g.role === "full" && typeof msg.data === "string") term?.write(msg.data);
      break;
    case "run": {
      if (g.role !== "full") return;
      if (running) return send(g, { t: "run-error", message: "Something is already running. Stop it first." });
      const target = await resolveSafe(msg.path);
      if (!target) return send(g, { t: "run-error", message: "Path not allowed" });
      const cmd = runCommand(target.abs);
      if (!cmd) {
        const ext = path.extname(target.abs);
        return send(g, { t: "run-error", message: `Don't know how to run ${ext ? `${ext} files` : "this file"} yet. Use the terminal.` });
      }
      // Save every pending edit first so the run sees exactly what's on screen.
      flushAllWrites();
      // Right after Stop, the dying program can swallow keystrokes, so give it a moment.
      const sinceStop = Date.now() - lastStopAt;
      if (sinceStop < 800) await new Promise((r) => setTimeout(r, 800 - sinceStop));
      term?.write(cmd + "\r");
      setRunning(true);
      log(`  ${g.name} ran ${target.key}`);
      break;
    }
    case "stop":
      if (g.role !== "full") return;
      lastStopAt = Date.now();
      term?.write("\x03");
      break;
    case "term-resize": {
      if (g.role !== "full") return;
      const cols = Math.max(20, Math.min(500, Math.floor(Number(msg.cols)) || 0));
      const rows = Math.max(5, Math.min(200, Math.floor(Number(msg.rows)) || 0));
      try {
        term?.resize(cols, rows);
      } catch {
        // shell may be restarting
      }
      break;
    }

    // Host-only controls
    case "approve": {
      if (!g.isHost) return;
      const w = waiting.find((x) => x.id === msg.id);
      const role = ["full", "edit", "read"].includes(msg.role) ? (msg.role as Role) : null;
      if (w) decide(w, role, "browser");
      break;
    }
    case "start-tunnel":
      if (g.isHost) startTunnel();
      break;
    case "end-session":
      if (g.isHost) endSession();
      break;
  }
}

// ---------- http: launcher API + static files ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const isLoopback = (addr: string | undefined) => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";

/** The launcher controls this machine, so only the host's own browser may use it: not LAN, not the tunnel. */
function isLauncherRequest(req: http.IncomingMessage) {
  const hostname = (req.headers.host ?? "").replace(/:\d+$/, "");
  return (
    isLoopback(req.socket.remoteAddress) &&
    !req.headers["cf-connecting-ip"] &&
    ["localhost", "127.0.0.1", "[::1]"].includes(hostname) // blocks DNS-rebinding
  );
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64 * 1024) throw new Error("Body too large");
  }
  return body ? JSON.parse(body) : {};
}

function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function launcherState() {
  return {
    session: session
      ? {
          name: path.basename(root),
          path: root,
          hostLink: links().host,
          guests: [...guests].filter((g) => g.role && !g.isHost).length,
          waiting: waiting.length,
          tunnel: session.tunnelState,
        }
      : null,
    projects: loadProjects()
      .sort((a, b) => b.lastUsed - a.lastUsed)
      .map((p) => ({ ...p, exists: fs.existsSync(p.path) })),
    canPickFolder: isWin,
  };
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  // The custom header forces a CORS preflight (which we never approve), so other websites can't call this.
  if (!isLauncherRequest(req) || req.headers["x-codeshare"] !== "1") return json(res, 403, { error: "Forbidden" });

  const route = `${req.method} ${pathname}`;
  if (route === "GET /api/state") return json(res, 200, launcherState());

  if (req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
  const body = await readJson(req).catch(() => null);
  if (!body) return json(res, 400, { error: "Bad request" });

  switch (route) {
    case "POST /api/start": {
      if (typeof body.path !== "string" || !body.path.trim()) return json(res, 400, { error: "Choose a folder first" });
      const error = startSession(body.path.trim(), !!body.tunnel);
      if (error) return json(res, 409, { error });
      return json(res, 200, { hostLink: links().host, state: launcherState() });
    }
    case "POST /api/stop":
      endSession();
      return json(res, 200, launcherState());
    case "POST /api/projects/remove": {
      if (typeof body.path !== "string") return json(res, 400, { error: "Missing path" });
      saveProjects(loadProjects().filter((p) => !samePath(p.path, body.path)));
      return json(res, 200, launcherState());
    }
    case "POST /api/pick-folder": {
      if (!isWin) return json(res, 501, { error: "The folder picker is only available on Windows" });
      if (picking) return json(res, 409, { error: "A folder picker is already open" });
      picking = true;
      try {
        return json(res, 200, { path: await pickFolder() });
      } finally {
        picking = false;
      }
    }
  }
  return json(res, 404, { error: "Not found" });
}

const server = http.createServer(async (req, res) => {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  if (pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, pathname);
    } catch (err) {
      json(res, 500, { error: (err as Error).message });
    }
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  if (pathname === "/launcher" && !isLauncherRequest(req)) {
    res.writeHead(404).end("Not found");
    return;
  }
  const file = path.join(publicDir, pathname === "/" ? "index.html" : pathname === "/launcher" ? "launcher.html" : pathname);
  if (!isInside(publicDir, file)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await fsp.readFile(file);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

// ---------- websocket ----------

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 8 * 1024 * 1024 });

// Heartbeat: drop connections that stop answering pings (closed laptop, lost Wi-Fi, a page
// the browser kept alive in the background) so they don't linger in the people list.
const alive = new WeakSet<WebSocket>();
setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, 15_000).unref();

wss.on("connection", (ws, req) => {
  alive.add(ws);
  ws.on("pong", () => alive.add(ws));
  const remote = req.socket.remoteAddress ?? "?";
  const viaTunnel = isLoopback(remote) && !!req.headers["cf-connecting-ip"];
  const addr = String(viaTunnel ? req.headers["cf-connecting-ip"] : remote).replace(/^::ffff:/, "");
  const g: Guest = {
    id: nextGuestId++,
    ws,
    name: "Guest",
    addr,
    color: COLORS[(nextGuestId - 2) % COLORS.length],
    role: null,
    isHost: false,
    open: new Set(),
    view: { path: null, line: 1 },
    following: null,
  };
  let greeted = false;
  const helloTimeout = setTimeout(() => !greeted && ws.close(1008, "No hello"), 10_000);

  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (!greeted) {
      if (msg.t !== "hello") return;
      greeted = true;
      clearTimeout(helloTimeout);
      g.name = sanitizeName(msg.name);
      if (!session) {
        send(g, { t: "denied", reason: "Nobody is sharing right now. Ask the host for a new link." });
        ws.close(1000, "No session");
      } else if (secretMatches(msg.secret, hostSecret) && isLoopback(remote) && !viaTunnel) {
        g.isHost = true;
        guests.add(g);
        approve(g, "full");
      } else if (secretMatches(msg.secret, guestSecret)) {
        guests.add(g);
        requestApproval(g);
      } else {
        send(g, { t: "denied", reason: "This link is invalid or has expired. Ask the host for a new one." });
        ws.close(1008, "Invalid link");
      }
      return;
    }

    if (!g.role) return; // still awaiting approval
    handleMessage(g, msg).catch((err) => log(`  Error handling ${msg.t}: ${(err as Error).message}`));
  });

  ws.on("close", () => {
    clearTimeout(helloTimeout);
    if (!guests.delete(g)) return;
    const i = waiting.indexOf(g);
    if (i !== -1) {
      // Gave up waiting: withdraw the request everywhere.
      waiting.splice(i, 1);
      broadcast({ t: "join-resolved", id: g.id }, (h) => h.isHost);
      if (asking?.g === g) {
        asking.ac.abort();
        asking = null;
        console.log(`(${g.name} stopped waiting)`);
        askNext();
      }
    }
    if (g.role) {
      for (const o of guests) if (o.following === g.id) o.following = null;
      log(`  ${g.name} left.`);
      broadcast({ t: "people", people: people() });
      broadcast({ t: "peer-left", id: g.id });
    }
  });
});

// ---------- startup + shutdown ----------

function openBrowser(url: string) {
  if (values["no-open"]) return;
  const [cmd, args] = isWin
    ? ["cmd", ["/c", "start", "", url]]
    : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(cmd, args as string[], { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\nQuitting codeshare...");
  endSession();
  server.close();
  rl.close();
  setTimeout(() => process.exit(0), 200);
}

rl.on("SIGINT", shutdown);
rl.on("close", () => {
  rlClosed = true;
  if (process.stdin.isTTY) shutdown();
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

let initialFolder: string | null = null;
if (positionals[0]) {
  initialFolder = resolveFolderArg(positionals[0]);
  if (!initialFolder) {
    const names = loadProjects().map((p) => p.name);
    console.error(`"${positionals[0]}" isn't a folder or a saved project.`);
    if (names.length) console.error(`Saved projects: ${names.join(", ")}`);
    process.exit(1);
  }
}

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(
    err.code === "EADDRINUSE"
      ? `Port ${port} is in use. Is codeshare already running? Open http://localhost:${port}/launcher, or use --port ${port + 1}`
      : err.message,
  );
  process.exit(1);
});

server.listen(port, "0.0.0.0", () => {
  const launcherUrl = `http://localhost:${port}/launcher`;
  if (initialFolder) {
    const error = startSession(initialFolder, values.tunnel);
    if (error) {
      console.error(error);
      process.exit(1);
    }
    console.log(`  Launcher: ${launcherUrl}\n`);
    openBrowser(links().host);
  } else {
    console.log(`\n\x1b[1mcodeshare\x1b[0m is running.\n`);
    console.log(`  Launcher: ${launcherUrl}   <- pick a folder to share`);
    console.log(`  Press Ctrl+C to quit.\n`);
    openBrowser(launcherUrl);
  }
});
