// codeshare guest UI: file explorer, co-editing (CodeMirror + Yjs), shared terminal (xterm.js).

import { EditorView, basicSetup } from "codemirror";
import { EditorState, Compartment, Prec, type Extension } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { oneDark } from "@codemirror/theme-one-dark";
import * as Y from "yjs";
import { yCollab } from "y-codemirror.next";
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { isBoardFile, mountWhiteboard, type WhiteboardHandle } from "codeshare-whiteboard";
import "codeshare-whiteboard/style.css";

type Role = "read" | "edit" | "full";
interface Person { id: number; name: string; color: string; role: Role; isHost: boolean; following: number | null }
interface OpenFile {
  path: string;
  doc: Y.Doc;
  awareness: Awareness;
  tab: HTMLElement;
  // Text files (CodeMirror)
  text: Y.Text | null;
  undo: Y.UndoManager | null;
  lang: Extension;
  // Whiteboards (.board): each keeps its own container so its view and undo history survive tab switches
  board: { el: HTMLElement; handle: WhiteboardHandle | null } | null;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- state ----------

const secret = location.hash.slice(1);
let ws: WebSocket;
let role: Role = "read";
let me: Person;
const files = new Map<string, OpenFile>();
let activePath: string | null = null;
let view: EditorView | null = null;
const langCompartment = new Compartment();
const expanded = new Set<string>([""]);
let term: Terminal;
let fit: FitAddon;
let running = false;
const saveErrorAt = new Map<string, number>();

const canEdit = () => role === "edit" || role === "full";

// ---------- utils ----------

function send(msg: unknown) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function toB64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function toast(msg: string, kind: "info" | "error" = "info") {
  const t = el("div", `toast ${kind}`, msg);
  $("toasts").append(t);
  setTimeout(() => t.remove(), 3500);
}

const EXT_COLORS: Record<string, string> = {
  ts: "#3178c6", tsx: "#3178c6", js: "#f7df1e", jsx: "#f7df1e", mjs: "#f7df1e", json: "#cbcb41",
  py: "#3776ab", html: "#e34c26", css: "#563d7c", scss: "#c6538c", md: "#8b92a5", rs: "#dea584",
  go: "#00add8", java: "#b07219", c: "#555555", cpp: "#f34b7d", h: "#555555", cs: "#178600",
  rb: "#cc342d", php: "#4f5d95", sh: "#89e051", yml: "#cb171e", yaml: "#cb171e", toml: "#9c4221",
  board: "#7c5cff",
};

function extColor(name: string) {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return EXT_COLORS[ext] ?? "#6b7280";
}

function fileIcon(name: string) {
  const i = el("span", "icon");
  i.style.background = extColor(name);
  return i;
}

function initials(name: string) {
  return name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
}

// ---------- gate ----------

function showGate(step: "join-form" | "waiting" | "denied") {
  for (const id of ["join-form", "waiting", "denied"]) $(id).hidden = id !== step;
}

function deny(title: string, reason: string) {
  $("gate").hidden = false;
  $("app").hidden = true;
  $("denied-title").textContent = title;
  $("denied-reason").textContent = reason;
  showGate("denied");
}

const nameInput = $<HTMLInputElement>("name-input");
nameInput.value = localStorage.getItem("codeshare-name") ?? "";
const isLocalhost = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
if (!secret) {
  // The host opening the bare address wants the launcher; anyone else has a broken link.
  if (isLocalhost) location.replace("/launcher");
  else deny("Missing invite", "This link is incomplete. Ask the host to send it again.");
} else if (secret.startsWith("h")) {
  connect(nameInput.value.trim() || "Host"); // host link: skip the name form
} else nameInput.focus();

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = nameInput.value.trim();
  if (!name) return;
  localStorage.setItem("codeshare-name", name);
  connect(name);
});
document.body.dataset.ready = "1";

// ---------- connection ----------

function connect(name: string) {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  let joined = false;
  let denied = false;

  ws.onopen = () => send({ t: "hello", secret, name });
  // Leave cleanly when navigating away, rather than lingering in everyone's people list.
  window.addEventListener("pagehide", () => ws.close(1000, "Left"));

  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    switch (msg.t) {
      case "waiting":
        showGate("waiting");
        break;
      case "denied":
        denied = true;
        deny("Couldn't join", msg.reason ?? "The host declined your request.");
        break;
      case "welcome":
        joined = true;
        role = msg.role;
        me = { ...msg.you, role: msg.role, isHost: msg.isHost };
        running = msg.running;
        startWorkspace(msg.rootName);
        break;
      case "run-state":
        running = msg.running;
        updateRunButtons();
        break;
      case "people":
        renderPeople(msg.people);
        break;
      case "follow-view":
        onFollowView(msg.id, msg.path, msg.line);
        break;
      case "term-output":
        term?.write(msg.data);
        break;
      case "ls":
        renderDir(msg.path, msg.entries);
        break;
      case "tree-changed":
        refreshTree();
        break;
      case "created":
        revealInTree(msg.path, msg.dir);
        if (!msg.dir) userOpen(msg.path);
        break;
      case "renamed":
        onRenamed(msg.from, msg.to);
        break;
      case "fs-error":
        toast(msg.message, "error");
        break;
      case "doc-state":
        onDocState(msg.path, fromB64(msg.update));
        break;
      case "doc-update": {
        const f = files.get(msg.path);
        if (f) Y.applyUpdate(f.doc, fromB64(msg.update), "remote");
        break;
      }
      case "awareness": {
        const f = files.get(msg.path);
        if (f) applyAwarenessUpdate(f.awareness, fromB64(msg.update), "remote");
        break;
      }
      case "peer-left":
        // Drop cursors of whoever left instead of waiting for them to time out.
        for (const f of files.values()) {
          const stale = [...f.awareness.getStates().entries()]
            .filter(([, s]) => s.user?.id === msg.id)
            .map(([clientId]) => clientId);
          if (stale.length) removeAwarenessStates(f.awareness, stale, "remote");
        }
        break;
      case "open-error":
        reopening.get(msg.path)?.placeholder.remove();
        reopening.delete(msg.path);
        toast(`Can't open ${msg.path}: ${msg.message}`, "error");
        break;
      case "board-created":
        userOpen(msg.path);
        break;
      case "save-error": {
        // Saves retry on every edit, so don't repeat the same warning more than every 10 s.
        const now = Date.now();
        if (now - (saveErrorAt.get(msg.path) ?? 0) > 10_000) toast(msg.message, "error");
        saveErrorAt.set(msg.path, now);
        break;
      }
      case "run-error":
        toast(msg.message, "error");
        break;
      case "host-info":
        renderInvite(msg);
        break;
      case "join-request":
        addJoinRequest(msg);
        break;
      case "join-resolved":
        document.querySelector(`.request[data-id="${msg.id}"]`)?.remove();
        break;
    }
  };

  ws.onclose = (e) => {
    if (denied) return;
    if (!joined) {
      deny("Couldn't connect", e.reason || "The session may have ended.");
      return;
    }
    if (me.isHost && endingSession) {
      location.href = "/launcher";
      return;
    }
    $("banner-text").textContent = `Disconnected${e.reason ? `: ${e.reason}` : ""}.${me.isHost ? "" : " Refresh to rejoin."}`;
    $("banner-link").hidden = !me.isHost;
    $("banner").hidden = false;
    $("host-controls").hidden = true;
    $("invite-pop").hidden = true;
    $("requests").replaceChildren();
    $("new-board-btn").hidden = true;
    role = "read";
    stopFollowing();
    hideMenu();
    finishTreeEdit(false);
    for (const f of files.values()) f.board?.handle?.setReadOnly(true);
    if (activePath) activate(activePath); // rebuild as read-only
    term.options.disableStdin = true;
    updateRunButtons();
  };
}

// ---------- workspace ----------

function startWorkspace(rootName: string) {
  $("gate").hidden = true;
  $("app").hidden = false;
  $("root-name").textContent = rootName;

  const badge = $("role-badge");
  badge.textContent = { full: "Full access", edit: "Can edit", read: "Read-only" }[role];
  badge.className = `badge ${role}`;
  $("term-mode").textContent = role === "full" ? "shared with everyone" : "view only";

  startTerminal();
  setupSplitter();
  $("run-btn").onclick = runActive;
  $("stop-btn").onclick = () => role === "full" && send({ t: "stop" });
  $("new-board-btn").hidden = !canEdit();
  $("new-board-btn").onclick = () => canEdit() && send({ t: "create-board" });
  $("follow-stop").onclick = () => stopFollowing();
  updateRunButtons();
  setupTreeMenu();
  if (me.isHost) setupHostControls();
  send({ t: "ls", path: "" });
}

// ---------- host controls ----------

let endingSession = false;

function setupHostControls() {
  $("host-controls").hidden = false;
  const pop = $("invite-pop");
  $("invite-btn").onclick = (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
  };
  document.addEventListener("click", (e) => {
    if (!pop.hidden && !pop.contains(e.target as Node)) pop.hidden = true;
  });

  // Two clicks to end, so a stray click doesn't kick everyone out.
  const end = $<HTMLButtonElement>("end-btn");
  let armed: number | undefined;
  end.onclick = () => {
    if (armed) {
      clearTimeout(armed);
      endingSession = true;
      send({ t: "end-session" });
      return;
    }
    end.textContent = "Click again to end";
    end.classList.add("btn-stop");
    armed = window.setTimeout(() => {
      armed = undefined;
      end.textContent = "End session";
      end.classList.remove("btn-stop");
    }, 3000);
  };
}

function linkRow(url: string, label?: string) {
  const row = el("div", "link-row");
  if (label) row.append(el("span", "link-tag", label));
  const input = el("input", "link-input");
  input.readOnly = true;
  input.value = url;
  input.onfocus = () => input.select();
  const copy = el("button", "btn btn-sm", "Copy");
  copy.onclick = async () => {
    await navigator.clipboard.writeText(url);
    copy.textContent = "Copied!";
    setTimeout(() => (copy.textContent = "Copy"), 1500);
  };
  row.append(input, copy);
  return row;
}

function renderInvite(info: { links: { lan: { label: string; url: string }[]; public: string | null }; tunnel: string }) {
  const lan = $("invite-lan");
  lan.replaceChildren(
    ...(info.links.lan.length
      ? info.links.lan.map((l) => linkRow(l.url, l.label === "Network" ? undefined : l.label))
      : [el("p", "muted small", "Not connected to a network.")]),
  );

  const pub = $("invite-public");
  if (info.tunnel === "on" && info.links.public) {
    pub.replaceChildren(linkRow(info.links.public));
  } else if (info.tunnel === "starting") {
    pub.replaceChildren(el("p", "muted small", "Creating a public link… (takes ~10 seconds)"));
  } else {
    const btn = el("button", "btn btn-sm btn-accent", info.tunnel === "error" ? "Try again" : "Create public link");
    btn.onclick = () => send({ t: "start-tunnel" });
    const parts: HTMLElement[] = [btn];
    if (info.tunnel === "error") {
      const p = el("p", "muted small");
      p.append("Couldn't start the tunnel. Is cloudflared installed? ", el("code", "", "winget install --id Cloudflare.cloudflared"));
      parts.unshift(p);
    }
    pub.replaceChildren(...parts);
  }
}

function addJoinRequest(req: { id: number; name: string; addr: string }) {
  if (document.querySelector(`.request[data-id="${req.id}"]`)) return;
  const card = el("div", "request");
  card.dataset.id = String(req.id);
  const head = el("div", "request-head");
  const who = el("div");
  who.append(el("strong", "", req.name), el("span", "muted small", ` wants to join · ${req.addr}`));
  head.append(who);
  const actions = el("div", "request-actions");
  const choices: [string, string, string][] = [
    ["full", "Full access", "Edit files and use your terminal"],
    ["edit", "Edit", "Edit files only"],
    ["read", "Read-only", "Watch only"],
  ];
  for (const [value, label, title] of choices) {
    const b = el("button", `btn btn-sm${value === "edit" ? " btn-accent" : ""}`, label);
    b.title = title;
    b.onclick = () => send({ t: "approve", id: req.id, role: value });
    actions.append(b);
  }
  const deny = el("button", "btn btn-sm btn-ghost", "Deny");
  deny.onclick = () => send({ t: "approve", id: req.id, role: null });
  actions.append(deny);
  card.append(head, actions);
  $("requests").append(card);
  toast(`${req.name} wants to join`);
}

// ---------- run ----------

function runActive() {
  if (!activePath || role !== "full" || running) return;
  send({ t: "run", path: activePath });
  term.scrollToBottom();
}

function updateRunButtons() {
  const allowed = role === "full";
  const runBtn = $<HTMLButtonElement>("run-btn");
  const stopBtn = $<HTMLButtonElement>("stop-btn");
  // Only one is shown at a time: Run when idle, Stop while a program is running.
  runBtn.hidden = running;
  stopBtn.hidden = !running;
  for (const b of [runBtn, stopBtn]) {
    b.disabled = !allowed;
    if (!allowed) b.title = "Only people with full access can run code";
  }
}

function renderPeople(list: Person[]) {
  // Let people know when someone starts watching their screen.
  const followers = new Set(list.filter((p) => p.following === me.id).map((p) => p.id));
  for (const p of list) if (followers.has(p.id) && !myFollowers.has(p.id)) toast(`${p.name} is following you`);
  myFollowers = followers;

  const gone = following != null && !list.some((p) => p.id === following) ? leader() : undefined;
  peopleList = list;
  if (gone) stopFollowing(`${gone.name} left, so you stopped following`);
  const box = $("people");
  box.replaceChildren(
    ...list.map((p) => {
      const isMe = p.id === me.id;
      const a = el("div", `avatar${isMe ? " me" : " followable"}${p.id === following ? " followed" : ""}`, initials(p.name));
      a.style.background = p.color;
      a.style.setProperty("--ring", p.color);
      const target = p.following != null ? list.find((o) => o.id === p.following) : undefined;
      const status = target ? ` · following ${target.id === me.id ? "you" : target.name}` : "";
      const hint = isMe ? "" : p.id === following ? "\nClick to stop following" : "\nClick to follow";
      a.title = `${p.name}${isMe ? " (you)" : ""}${p.isHost ? " · host" : ""} · ${p.role}${status}${hint}`;
      if (!isMe) {
        a.tabIndex = 0;
        a.setAttribute("role", "button");
        a.setAttribute("aria-pressed", String(p.id === following));
        const toggle = () => (p.id === following ? stopFollowing() : follow(p.id));
        a.onclick = toggle;
        a.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle());
      }
      if (followers.has(p.id)) a.append(el("span", "avatar-eye"));
      return a;
    }),
  );
  renderFollowBar();
}

// ---------- follow ----------

// Following someone opens whatever file they're on and keeps your editor scrolled to where they are.
let peopleList: Person[] = [];
let myFollowers = new Set<number>();
let following: number | null = null;
let followView: { path: string | null; line: number } | null = null;

const leader = () => peopleList.find((p) => p.id === following);

function follow(id: number) {
  if (id === me.id) return;
  following = id;
  followView = null;
  send({ t: "follow", id }); // the server replies with their current view
  renderPeople(peopleList);
}

function stopFollowing(reason?: string) {
  if (following == null) return;
  following = null;
  followView = null;
  send({ t: "follow", id: null });
  if (reason) toast(reason);
  renderPeople(peopleList);
}

function renderFollowBar() {
  const bar = $("follow-bar");
  const p = leader();
  bar.hidden = !p;
  $("editor").classList.toggle("following", !!p);
  if (!p) return;
  bar.style.setProperty("--ring", p.color);
  $("editor").style.setProperty("--ring", p.color);
  $("follow-name").textContent = p.name;
  $("follow-where").textContent = followView?.path ? ` · ${followView.path}` : followView ? " · no file open" : "";
}

function onFollowView(id: number, path: string | null, line: number) {
  if (id !== following) return;
  followView = { path, line };
  renderFollowBar();
  if (!path) return;
  if (files.has(path)) {
    const switching = activePath !== path;
    if (switching) activate(path, false);
    scrollToFollowed(switching);
  } else if (!reopening.has(path)) send({ t: "open", path }); // onDocState activates it, then scrolls
}

function isFollowedPath(path: string) {
  return following != null && followView?.path === path;
}

function topLine(v: EditorView) {
  const top = v.scrollDOM.getBoundingClientRect().top;
  return v.state.doc.lineAt(v.lineBlockAtHeight(top - v.documentTop).from).number;
}

function scrollToFollowed(force = false) {
  if (!view || !followView?.path || followView.path !== activePath || !files.get(activePath)?.text) return;
  const doc = view.state.doc;
  const line = Math.min(followView.line, doc.lines);
  // Skipping when already there also keeps two people following each other from looping.
  if (!force && topLine(view) === line) return;
  view.dispatch({ effects: EditorView.scrollIntoView(doc.line(line).from, { y: "start" }) });
}

/** Called when the user picks a file themselves: going somewhere else ends following. */
function userOpen(path: string) {
  if (following != null && !isFollowedPath(path)) stopFollowing();
  openFile(path);
}

// What I'm looking at, for anyone following me. Throttled since it fires on every scroll.
let viewTimer: number | undefined;
let lastView = "";
function reportView() {
  if (viewTimer) return;
  viewTimer = window.setTimeout(() => {
    viewTimer = undefined;
    const isText = !!(activePath && files.get(activePath)?.text && view);
    const next = { path: activePath, line: isText ? topLine(view!) : 1 };
    const key = JSON.stringify(next);
    if (key === lastView) return;
    lastView = key;
    send({ t: "view", ...next });
  }, 80);
}

// ---------- explorer ----------

function dirContainer(path: string): HTMLElement | null {
  return path === "" ? $("tree") : document.querySelector(`[data-children="${CSS.escape(path)}"]`);
}

const depthOf = (dirPath: string) => (dirPath === "" ? 0 : dirPath.split("/").length);
const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const rowFor = (path: string) => document.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(path)}"]`);

function refreshTree() {
  for (const p of expanded) send({ t: "ls", path: p });
}

function renderDir(dirPath: string, entries: { name: string; dir: boolean }[]) {
  const box = dirContainer(dirPath);
  if (!box) return;
  const depth = depthOf(dirPath);

  // Re-rendering a folder above an open name box would destroy it, so catch up once it closes.
  const edit = treeEdit;
  if (edit && dirPath !== edit.dir && (dirPath === "" || edit.dir.startsWith(`${dirPath}/`))) {
    treeStale = true;
    return;
  }
  const keep = edit?.dir === dirPath ? edit : null;
  const selection = keep && [keep.input.selectionStart, keep.input.selectionEnd];
  if (keep) keep.moving = true; // detaching the input blurs it, which would otherwise commit

  if (!entries.length) {
    const empty = el("div", "tree-empty", "empty");
    empty.style.paddingLeft = `${depth * 14 + 26}px`;
    box.replaceChildren(empty);
  } else box.replaceChildren(
    ...entries.map(({ name, dir }) => {
      const full = dirPath ? `${dirPath}/${name}` : name;
      const wrap = el("div");
      const row = el("div", "tree-row");
      row.style.paddingLeft = `${depth * 14 + 6}px`;
      row.dataset.path = full;
      if (dir) row.dataset.dir = "1";
      row.append(el("span", "chev", dir ? "▶" : ""), dir ? el("span", "icon folder") : fileIcon(name), el("span", "label", name));
      wrap.append(row);

      if (dir) {
        const children = el("div");
        children.dataset.children = full;
        wrap.append(children);
        if (expanded.has(full)) {
          row.classList.add("open");
          send({ t: "ls", path: full });
        } else children.hidden = true;
        row.onclick = () => setExpanded(full, !expanded.has(full));
      } else {
        if (full === activePath) row.classList.add("active");
        row.onclick = () => userOpen(full);
      }
      return wrap;
    }),
  );

  if (keep) {
    if (keep.kind === "create") placeCreateRow(box, keep);
    else {
      const row = rowFor(keep.path);
      if (!row) {
        // Renamed or deleted by someone else while we were typing.
        treeEdit = null;
        if (treeStale) {
          treeStale = false;
          refreshTree();
        }
        return;
      }
      attachRenameInput(row, keep);
    }
    keep.input.focus();
    keep.input.setSelectionRange(selection![0], selection![1]);
    keep.moving = false;
  }
}

function setExpanded(path: string, open: boolean) {
  if (path === "" || expanded.has(path) === open) return;
  rowFor(path)?.classList.toggle("open", open);
  const children = dirContainer(path);
  if (children) children.hidden = !open;
  if (open) {
    expanded.add(path);
    send({ t: "ls", path });
  } else expanded.delete(path);
}

/** Expands the folders leading to a new entry (and the entry itself if it's a folder). */
function revealInTree(path: string, isDir: boolean) {
  const parts = path.split("/");
  for (let i = 1; i < parts.length + (isDir ? 1 : 0); i++) setExpanded(parts.slice(0, i).join("/"), true);
}

// ---------- explorer: context menu ----------

type MenuItem = [label: string, action: () => void] | "-";
let menuTarget: HTMLElement | null = null;

function setupTreeMenu() {
  const tree = $("tree");
  tree.addEventListener("contextmenu", (e) => {
    if (!canEdit() || (e.target as Element).closest("input")) return; // read-only, or the name box: browser menu
    e.preventDefault();
    const row = (e.target as Element).closest<HTMLElement>(".tree-row:not(.editing)");
    const path = row?.dataset.path;
    if (!row || path == null) {
      showMenu(e.clientX, e.clientY, null, [
        ["New File…", () => startCreate("", false)],
        ["New Folder…", () => startCreate("", true)],
      ]);
      return;
    }
    const isDir = row.dataset.dir === "1";
    const into = isDir ? path : parentOf(path);
    showMenu(e.clientX, e.clientY, row, [
      ["New File…", () => startCreate(into, false)],
      ["New Folder…", () => startCreate(into, true)],
      "-",
      ["Rename…", () => startRename(path)],
    ]);
  });

  document.addEventListener("mousedown", (e) => {
    if (!$("context-menu").contains(e.target as Node)) hideMenu();
  });
  document.addEventListener("keydown", (e) => e.key === "Escape" && hideMenu());
  window.addEventListener("blur", hideMenu);
  window.addEventListener("resize", hideMenu);
  tree.addEventListener("scroll", hideMenu);
}

function showMenu(x: number, y: number, target: HTMLElement | null, items: MenuItem[]) {
  hideMenu();
  const menu = $("context-menu");
  menu.replaceChildren(
    ...items.map((item) => {
      if (item === "-") return el("hr");
      const b = el("button", "", item[0]);
      b.setAttribute("role", "menuitem");
      b.onclick = () => {
        hideMenu();
        item[1]();
      };
      return b;
    }),
  );
  menu.hidden = false;
  // Keep it on screen near the pointer.
  menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 4)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 4)}px`;
  menuTarget = target;
  target?.classList.add("menu-target");
}

function hideMenu() {
  $("context-menu").hidden = true;
  menuTarget?.classList.remove("menu-target");
  menuTarget = null;
}

// ---------- explorer: inline create + rename ----------

interface TreeEdit {
  kind: "create" | "rename";
  dir: string; // folder whose listing holds the name box
  path: string; // rename: the entry being renamed
  isDir: boolean;
  wrap: HTMLElement; // create: the row added to the listing
  input: HTMLInputElement;
  moving: boolean;
}
let treeEdit: TreeEdit | null = null;
let treeStale = false;

function treeInput(value: string) {
  const input = el("input", "tree-input");
  input.value = value;
  input.spellcheck = false;
  input.autocomplete = "off";
  for (const type of ["click", "dblclick", "mousedown"]) input.addEventListener(type, (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finishTreeEdit(true);
    else if (e.key === "Escape") finishTreeEdit(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  input.addEventListener("blur", () => treeEdit?.input === input && !treeEdit.moving && finishTreeEdit(true));
  return input;
}

function startCreate(dir: string, isDir: boolean) {
  finishTreeEdit(false);
  setExpanded(dir, true);
  const box = dirContainer(dir);
  if (!box) return;
  const input = treeInput("");
  const icon = isDir ? el("span", "icon folder") : fileIcon("");
  if (!isDir) input.addEventListener("input", () => (icon.style.background = extColor(input.value)));
  const row = el("div", "tree-row editing");
  row.style.paddingLeft = `${depthOf(dir) * 14 + 6}px`;
  row.append(el("span", "chev", isDir ? "▶" : ""), icon, input);
  const wrap = el("div");
  wrap.append(row);
  treeEdit = { kind: "create", dir, path: "", isDir, wrap, input, moving: false };
  placeCreateRow(box, treeEdit);
  wrap.scrollIntoView({ block: "nearest" });
  input.focus();
}

/** Like VS Code: new folders go first, new files go after the folders. */
function placeCreateRow(box: HTMLElement, edit: TreeEdit) {
  box.querySelector(":scope > .tree-empty")?.remove();
  const firstFile = [...box.children].find((w) => w !== edit.wrap && (w.firstElementChild as HTMLElement | null)?.dataset.dir !== "1");
  box.insertBefore(edit.wrap, edit.isDir ? box.firstChild : firstFile ?? null);
}

function startRename(path: string) {
  finishTreeEdit(false);
  const row = rowFor(path);
  if (!row) return;
  const name = path.split("/").pop()!;
  const isDir = row.dataset.dir === "1";
  const edit: TreeEdit = { kind: "rename", dir: parentOf(path), path, isDir, wrap: row, input: treeInput(name), moving: false };
  treeEdit = edit;
  attachRenameInput(row, edit);
  edit.input.focus();
  // Select the name without its extension, so typing replaces just that.
  const dot = name.lastIndexOf(".");
  edit.input.setSelectionRange(0, !isDir && dot > 0 ? dot : name.length);
}

function attachRenameInput(row: HTMLElement, edit: TreeEdit) {
  const label = row.querySelector<HTMLElement>(".label")!;
  label.hidden = true;
  label.after(edit.input);
  row.classList.add("editing");
  edit.wrap = row;
}

function finishTreeEdit(commit: boolean) {
  const edit = treeEdit;
  if (!edit) return;
  treeEdit = null;
  const name = edit.input.value.trim();
  if (edit.kind === "create") {
    edit.wrap.remove();
    if (!commit || !name) send({ t: "ls", path: edit.dir }); // bring back the "empty" placeholder
  } else {
    edit.input.remove();
    edit.wrap.querySelector<HTMLElement>(".label")!.hidden = false;
    edit.wrap.classList.remove("editing");
  }

  if (commit && name) {
    if (edit.kind === "create") send({ t: "create", parent: edit.dir, name, dir: edit.isDir });
    else if (name !== edit.path.split("/").pop()) send({ t: "rename", path: edit.path, name });
  }
  if (treeStale) {
    treeStale = false;
    refreshTree();
  }
}

// ---------- explorer: renames from anyone ----------

// Tabs being reopened under a new name, keyed by the new path: where the tab goes, and whether to focus it.
const reopening = new Map<string, { placeholder: HTMLElement; activate: boolean }>();

function onRenamed(from: string, to: string) {
  const moved = (p: string) => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : null);
  for (const p of [...expanded]) {
    const next = moved(p);
    if (next == null) continue;
    expanded.delete(p);
    expanded.add(next);
  }
  // The server dropped the old docs, so reopen each affected tab from disk in the same spot.
  for (const f of [...files.values()]) {
    const next = moved(f.path);
    if (next == null) continue;
    const placeholder = el("span");
    placeholder.hidden = true;
    f.tab.replaceWith(placeholder);
    reopening.set(next, { placeholder, activate: f.path === activePath });
    closeFile(f.path);
    send({ t: "open", path: next });
  }
}

function highlightActiveRow() {
  document.querySelectorAll(".tree-row.active").forEach((r) => r.classList.remove("active"));
  if (activePath) document.querySelector(`.tree-row[data-path="${CSS.escape(activePath)}"]`)?.classList.add("active");
}

// ---------- editor ----------

function openFile(path: string) {
  if (files.has(path)) return activate(path);
  send({ t: "open", path });
}

function onDocState(path: string, update: Uint8Array) {
  if (files.has(path)) return activate(path, !isFollowedPath(path));

  const doc = new Y.Doc();
  Y.applyUpdate(doc, update, "remote");
  const isBoard = isBoardFile(path);
  const text = isBoard ? null : doc.getText("content");
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin !== "remote") send({ t: "doc-update", path, update: toB64(u) });
  });

  const awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: me.id, name: me.name, color: me.color, colorLight: `${me.color}33` });
  awareness.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
    if (origin === "remote") return;
    const changed = added.concat(updated, removed);
    send({ t: "awareness", path, update: toB64(encodeAwarenessUpdate(awareness, changed)) });
  });

  const name = path.split("/").pop()!;
  const tab = el("div", "tab");
  const close = el("span", "tab-close", "×");
  close.title = "Close";
  const userClose = () => {
    if (isFollowedPath(path)) stopFollowing();
    closeFile(path);
  };
  close.onclick = (e) => {
    e.stopPropagation();
    userClose();
  };
  tab.append(fileIcon(name), el("span", "", name), close);
  tab.title = path;
  tab.onclick = () => userOpen(path);
  tab.onauxclick = (e) => e.button === 1 && userClose();
  const slot = reopening.get(path);
  reopening.delete(path);
  if (slot) slot.placeholder.replaceWith(tab);
  else $("tabs").append(tab);

  const file: OpenFile = {
    path, doc, awareness, tab,
    text,
    undo: text && new Y.UndoManager(text),
    lang: [],
    board: isBoard ? { el: el("div", "board-host"), handle: null } : null,
  };
  files.set(path, file);
  if (file.board) $("editor").append(file.board.el);

  if (text) LanguageDescription.matchFilename(languages, name)
    ?.load()
    .then((support) => {
      file.lang = support;
      if (activePath === path) view?.dispatch({ effects: langCompartment.reconfigure(support) });
    })
    .catch(() => {});

  if (isFollowedPath(path)) {
    // Opened because the person we follow went here: show it without taking keyboard focus.
    activate(path, false);
    scrollToFollowed(true);
  } else if (following != null && followView?.path) {
    // Reopened after a rename while following someone elsewhere: stay on their file.
    if (!activePath) activate(path, false);
  } else if (!slot || slot.activate || !activePath) activate(path); // a background tab reopened after a rename shouldn't steal focus
}

const editorTheme = EditorView.theme({
  "&": { backgroundColor: "#0d0f14" },
  ".cm-gutters": { backgroundColor: "#0d0f14" },
  ".cm-activeLine": { backgroundColor: "#ffffff08" },
  ".cm-activeLineGutter": { backgroundColor: "#ffffff08" },
});

function buildState(file: OpenFile, text: Y.Text) {
  // A fresh state per activation: inactive tabs keep receiving updates in their Y.Doc,
  // so the CodeMirror doc is always rebuilt from the current Y.Text.
  return EditorState.create({
    doc: text.toString(),
    extensions: [
      basicSetup,
      Prec.highest(keymap.of([{ key: "Mod-Enter", run: () => (runActive(), true) }])),
      keymap.of([indentWithTab]),
      oneDark,
      editorTheme,
      langCompartment.of(file.lang),
      EditorState.readOnly.of(!canEdit()),
      EditorView.editable.of(canEdit()),
      yCollab(text, file.awareness, { undoManager: file.undo ?? false }),
    ],
  });
}

function activate(path: string, focus = true) {
  const file = files.get(path);
  if (!file) return;
  activePath = path;
  for (const f of files.values()) f.tab.classList.toggle("active", f === file);
  for (const f of files.values()) if (f.board) f.board.el.hidden = f !== file;
  $("empty").hidden = true;
  $("run-actions").hidden = !!file.board;
  if (file.board) {
    if (view) view.dom.hidden = true;
    // Mount on first show, once the container has a size to fit the board's content to.
    file.board.handle ??= mountWhiteboard(file.board.el, {
      doc: file.doc,
      awareness: file.awareness,
      user: { id: me.id, name: me.name, color: me.color },
      readOnly: !canEdit(),
    });
    if (focus) file.board.handle.focus();
  } else if (file.text) {
    const state = buildState(file, file.text);
    if (view) view.setState(state);
    else {
      view = new EditorView({ state, parent: $("editor") });
      view.scrollDOM.addEventListener("scroll", reportView, { passive: true });
      // Scrolling yourself means you want to look around on your own.
      view.scrollDOM.addEventListener("wheel", () => following != null && stopFollowing(), { passive: true });
    }
    view.dom.hidden = false;
    if (focus) view.focus();
  }
  file.tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  highlightActiveRow();
  reportView();
}

function closeFile(path: string) {
  const file = files.get(path);
  if (!file) return;
  send({ t: "close", path });
  file.board?.handle?.destroy(); // clears its cursor fields before we drop our awareness state
  file.board?.el.remove();
  removeAwarenessStates(file.awareness, [file.doc.clientID], "local");
  file.awareness.destroy();
  file.undo?.destroy();
  file.doc.destroy();
  file.tab.remove();
  files.delete(path);

  if (activePath === path) {
    const next = [...files.keys()].pop();
    if (next) activate(next);
    else {
      activePath = null;
      view?.destroy();
      view = null;
      $("empty").hidden = false;
      $("run-actions").hidden = true;
      highlightActiveRow();
      reportView();
    }
  }
}

// ---------- terminal ----------

function startTerminal() {
  term = new Terminal({
    fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.2,
    cursorBlink: role === "full",
    disableStdin: role !== "full",
    allowTransparency: true,
    scrollback: 5000,
    theme: {
      background: "#13161d",
      foreground: "#e6e8ee",
      cursor: "#7c5cff",
      selectionBackground: "#7c5cff55",
      black: "#1f2330", brightBlack: "#5c6370",
      red: "#f43f5e", brightRed: "#fb7185",
      green: "#22c55e", brightGreen: "#4ade80",
      yellow: "#eab308", brightYellow: "#facc15",
      blue: "#3b82f6", brightBlue: "#60a5fa",
      magenta: "#a855f7", brightMagenta: "#c084fc",
      cyan: "#14b8a6", brightCyan: "#2dd4bf",
      white: "#e6e8ee", brightWhite: "#ffffff",
    },
  });
  fit = new FitAddon();
  term.loadAddon(fit);
  term.open($("terminal"));
  term.onData((data) => role === "full" && send({ t: "term-input", data }));
  fitTerminal();
  new ResizeObserver(() => fitTerminal()).observe($("terminal"));
}

let resizeTimer: number | undefined;
function fitTerminal() {
  try {
    fit.fit();
  } catch {
    return;
  }
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    if (role === "full") send({ t: "term-resize", cols: term.cols, rows: term.rows });
  }, 100);
}

function setupSplitter() {
  const splitter = $("splitter");
  const panel = $("terminal-panel");
  splitter.addEventListener("pointerdown", (e) => {
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("dragging");
    const startY = e.clientY;
    const startH = panel.offsetHeight;
    const move = (ev: PointerEvent) => {
      const max = window.innerHeight - 200;
      panel.style.height = `${Math.max(80, Math.min(max, startH - (ev.clientY - startY)))}px`;
    };
    const up = () => {
      splitter.classList.remove("dragging");
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
  });
}
