// codeshare host: serves the guest UI, a shared terminal, and live-synced files
// for one folder, entirely from this machine.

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

// ---------- config ----------

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string", short: "p", default: "4000" },
    tunnel: { type: "boolean", short: "t", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(`Usage: npm start -- [folder] [--port 4000] [--tunnel]

  folder      Folder to share (default: current directory)
  --port, -p  Port to listen on (default: 4000)
  --tunnel    Also expose a public link via a free Cloudflare quick tunnel`);
  process.exit(0);
}

// `npm start` runs from the package dir; INIT_CWD is where the user actually typed it.
const baseDir = process.env.INIT_CWD ?? process.cwd();
const root = path.resolve(baseDir, positionals[0] ?? ".");
if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
  console.error(`Not a folder: ${root}`);
  process.exit(1);
}
const realRoot = fs.realpathSync(root);
const port = Number(values.port);
const guestSecret = crypto.randomBytes(16).toString("base64url");
const hostSecret = crypto.randomBytes(16).toString("base64url");

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "..", "public");

// Never listed, opened, or watched.
const HIDDEN = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build", ".DS_Store"]);
const MAX_FILE_BYTES = 1024 * 1024;
const SCROLLBACK_MAX = 200_000;
const COLORS = ["#f97316", "#22c55e", "#3b82f6", "#e11d48", "#a855f7", "#14b8a6", "#eab308", "#ec4899"];

// ---------- types ----------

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
}

interface FileDoc {
  key: string;
  abs: string;
  doc: Y.Doc;
  text: Y.Text;
  eol: string;
  lastDisk: string; // normalized content we last read from / wrote to disk
  writeTimer?: NodeJS.Timeout;
}

const guests = new Set<Guest>();
let nextGuestId = 1;
let shuttingDown = false;

// ---------- logging + approval prompt ----------

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let asking = false;
let rlClosed = false;
const pendingApprovals: Guest[] = [];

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

function askNext() {
  if (asking) return;
  const g = pendingApprovals.shift();
  if (!g) return;
  if (g.ws.readyState !== WebSocket.OPEN) return askNext();
  if (rlClosed) {
    // No terminal to ask in (e.g. stdin was closed), so nobody can be approved.
    send(g, { t: "denied", reason: "The host can't approve guests right now" });
    g.ws.close(1000, "No approval prompt");
    return askNext();
  }
  asking = true;
  process.stdout.write("\x07"); // bell so the host notices
  rl.question(
    `\n\x1b[1m${g.name}\x1b[0m (${g.addr}) wants to join.\n  [f]ull (edit + terminal)  [e]dit files  [r]ead-only  [N]o: `,
    (answer) => {
      asking = false;
      const a = answer.trim().toLowerCase();
      const role: Role | null = a.startsWith("f") ? "full" : a.startsWith("e") ? "edit" : a.startsWith("r") ? "read" : null;
      if (g.ws.readyState === WebSocket.OPEN) {
        if (role) approve(g, role);
        else {
          send(g, { t: "denied" });
          g.ws.close(1000, "Declined by host");
          log(`  Declined ${g.name}.`);
        }
      }
      askNext();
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
  if (typeof given !== "string") return false;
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
  if (typeof rel !== "string" || rel.length > 1024 || rel.includes("\0")) return null;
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
    .map((g) => ({ id: g.id, name: g.name, color: g.color, role: g.role, isHost: g.isHost }));
}

function approve(g: Guest, role: Role) {
  g.role = role;
  send(g, { t: "welcome", role, isHost: g.isHost, you: { id: g.id, name: g.name, color: g.color }, rootName: path.basename(root), running });
  send(g, { t: "term-output", data: scrollback });
  broadcast({ t: "people", people: people() });
  log(`  \x1b[32m${g.name} joined (${role}).\x1b[0m`);
}

// ---------- shared terminal ----------

const shell = process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "bash";
let term: IPty;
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
  if (process.platform === "win32") {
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
  term = pty.spawn(shell, args, { name: "xterm-256color", cols: 100, rows: 30, cwd: root, env });
  let carry = ""; // the marker can be split across chunks
  term.onData((raw) => {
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
  term.onExit(() => {
    if (shuttingDown) return;
    setRunning(false);
    broadcast({ t: "term-output", data: "\r\n\x1b[2m[shell exited, restarting]\x1b[0m\r\n" });
    startShell();
  });
}

// ---------- run button ----------

const isWin = process.platform === "win32";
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
  const content = fd.text.toString();
  fd.lastDisk = content;
  fs.writeFileSync(fd.abs, fd.eol === "\n" ? content : content.replace(/\n/g, fd.eol));
}

function scheduleWrite(fd: FileDoc) {
  clearTimeout(fd.writeTimer);
  fd.writeTimer = setTimeout(() => {
    try {
      flushWrite(fd);
    } catch (err) {
      log(`  Failed to save ${fd.key}: ${(err as Error).message}`);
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
  const text = doc.getText("content");
  text.insert(0, content);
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
  const cur = fd.text.toString();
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
    if (endCur > start) fd.text.delete(start, endCur - start);
    if (endNext > start) fd.text.insert(start, next.slice(start, endNext));
  }, "disk");
}

const reloadTimers = new Map<string, NodeJS.Timeout>();
let treeTimer: NodeJS.Timeout | undefined;

function watchFolder() {
  try {
    fs.watch(root, { recursive: true }, (_event, filename) => {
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
  }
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
    case "term-input":
      if (g.role === "full" && typeof msg.data === "string") term.write(msg.data);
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
      for (const fd of loadedDocs) {
        if (!fd.writeTimer) continue;
        try {
          flushWrite(fd);
        } catch (err) {
          log(`  Failed to save ${fd.key}: ${(err as Error).message}`);
        }
      }
      // Right after Stop, the dying program can swallow keystrokes, so give it a moment.
      const sinceStop = Date.now() - lastStopAt;
      if (sinceStop < 800) await new Promise((r) => setTimeout(r, 800 - sinceStop));
      term.write(cmd + "\r");
      setRunning(true);
      log(`  ${g.name} ran ${target.key}`);
      break;
    }
    case "stop":
      if (g.role !== "full") return;
      lastStopAt = Date.now();
      term.write("\x03");
      break;
    case "term-resize": {
      if (g.role !== "full") return;
      const cols = Math.max(20, Math.min(500, Math.floor(Number(msg.cols)) || 0));
      const rows = Math.max(5, Math.min(200, Math.floor(Number(msg.rows)) || 0));
      try {
        term.resize(cols, rows);
      } catch {
        // shell may be restarting
      }
      break;
    }
  }
}

// ---------- http + websocket ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const server = http.createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405).end();
    return;
  }
  const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
  const file = path.join(publicDir, pathname === "/" ? "index.html" : pathname);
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

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 8 * 1024 * 1024 });

wss.on("connection", (ws, req) => {
  const remote = req.socket.remoteAddress ?? "?";
  const viaTunnel = (remote === "127.0.0.1" || remote === "::1") && req.headers["cf-connecting-ip"];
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
      const isLocal = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (secretMatches(msg.secret, hostSecret) && isLocal && !viaTunnel) {
        g.isHost = true;
        guests.add(g);
        approve(g, "full");
      } else if (secretMatches(msg.secret, guestSecret)) {
        guests.add(g);
        send(g, { t: "waiting" });
        log(`  ${g.name} is waiting for approval...`);
        pendingApprovals.push(g);
        askNext();
      } else {
        send(g, { t: "denied", reason: "Invalid or expired link" });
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
    if (g.role) {
      log(`  ${g.name} left.`);
      broadcast({ t: "people", people: people() });
      broadcast({ t: "peer-left", id: g.id });
    }
  });
});

// ---------- tunnel ----------

let tunnel: ChildProcess | undefined;

function startTunnel() {
  log("  Public:  starting Cloudflare tunnel...");
  tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://localhost:${port}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let found = false;
  const onData = (buf: Buffer) => {
    const m = buf.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !found) {
      found = true;
      log(`  \x1b[1mPublic:  ${m[0]}/#${guestSecret}\x1b[0m  <- send this to friends anywhere`);
    }
  };
  tunnel.stdout?.on("data", onData);
  tunnel.stderr?.on("data", onData);
  tunnel.on("error", () => {
    log("  \x1b[33mcloudflared isn't installed, so there's no public link.\x1b[0m");
    log("  Install it with:  winget install --id Cloudflare.cloudflared   (then open a new terminal)");
  });
  tunnel.on("exit", (code) => {
    if (!shuttingDown && found) log(`  Tunnel stopped (exit ${code}).`);
  });
}

// ---------- startup + shutdown ----------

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

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\nStopping session...");
  for (const fd of loadedDocs) {
    if (fd.writeTimer) {
      try {
        flushWrite(fd);
      } catch {
        // best effort
      }
    }
  }
  for (const g of guests) g.ws.close(1001, "Host ended the session");
  try {
    term.kill();
  } catch {
    // already gone
  }
  tunnel?.kill();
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

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${port} is in use. Try --port ${port + 1}` : err.message);
  process.exit(1);
});

server.listen(port, "0.0.0.0", () => {
  startShell();
  watchFolder();
  console.log(`\n\x1b[1mcodeshare\x1b[0m is sharing \x1b[36m${root}\x1b[0m\n`);
  console.log(`  You:     http://localhost:${port}/#${hostSecret}   (host link, don't share)`);
  const lan = lanAddresses();
  for (const { ip, label } of lan) console.log(`  ${`${label}:`.padEnd(9)}http://${ip}:${port}/#${guestSecret}   <- friends on the same ${label === "Tailscale" ? "tailnet" : "Wi-Fi"}`);
  if (!lan.length) console.log(`  Network: no Wi-Fi/Ethernet connection found`);
  if (values.tunnel) startTunnel();
  else console.log(`  Public:  run with --tunnel to get a link for friends outside your network`);
  console.log(`\n  Guests need your approval to join. "Full" access means they can run any command as you.`);
  console.log(`  Press Ctrl+C to end the session.\n`);
});
