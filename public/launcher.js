// codeshare launcher: pick a folder to share. Only works from the host's own browser.

const $ = (id) => document.getElementById(id);
const COLORS = ["#7c5cff", "#3b82f6", "#14b8a6", "#f97316", "#e11d48", "#a855f7", "#22c55e", "#eab308"];
let busy = false;

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Codeshare": "1", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function showError(msg) {
  $("error").textContent = msg || "";
}

function colorFor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

async function share(path) {
  if (busy) return;
  busy = true;
  showError("");
  try {
    const { hostLink } = await api("/api/start", { path, tunnel: $("tunnel-toggle").checked });
    location.href = hostLink;
  } catch (err) {
    showError(err.message);
    busy = false;
  }
}

function render(state) {
  const s = state.session;
  $("active").hidden = !s;
  $("idle").hidden = !!s;

  if (s) {
    $("active-name").textContent = s.name;
    $("active-path").textContent = s.path;
    const parts = [`${s.guests} ${s.guests === 1 ? "guest" : "guests"} connected`];
    if (s.waiting) parts.push(`${s.waiting} waiting for approval`);
    if (s.tunnel === "on") parts.push("public link on");
    $("active-meta").textContent = parts.join(" · ");
    $("open-btn").href = s.hostLink;
    return;
  }

  $("browse-btn").hidden = !state.canPickFolder;
  $("recent-wrap").hidden = !state.projects.length;
  $("projects").replaceChildren(
    ...state.projects.map((p) => {
      const row = el("div", `project${p.exists ? "" : " missing"}`);
      const icon = el("div", "project-icon", (p.name[0] || "?").toUpperCase());
      icon.style.background = colorFor(p.name);
      const info = el("div", "project-info");
      info.append(el("div", "project-name", p.name), el("div", "project-path", p.exists ? p.path : `${p.path} (missing)`));
      const shareBtn = el("button", "btn btn-sm btn-accent", "Share");
      shareBtn.disabled = !p.exists;
      shareBtn.onclick = () => share(p.path);
      const remove = el("button", "icon-btn", "×");
      remove.title = "Remove from list (doesn't delete anything)";
      remove.onclick = async () => render(await api("/api/projects/remove", { path: p.path }));
      row.append(icon, info, shareBtn, remove);
      return row;
    }),
  );
}

async function refresh() {
  try {
    render(await api("/api/state"));
  } catch (err) {
    showError(`Can't reach codeshare: ${err.message}. Is it still running?`);
  }
}

$("browse-btn").onclick = async () => {
  showError("");
  const btn = $("browse-btn");
  btn.disabled = true;
  btn.textContent = "Choose a folder in the window that opened…";
  try {
    const { path } = await api("/api/pick-folder", {});
    if (path) await share(path);
  } catch (err) {
    showError(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Choose a folder…";
  }
};

$("path-form").onsubmit = (e) => {
  e.preventDefault();
  const path = $("path-input").value.trim().replace(/^"(.*)"$/, "$1"); // "Copy as path" adds quotes
  if (path) share(path);
};

$("stop-btn").onclick = async () => render(await api("/api/stop", {}));

const tunnelToggle = $("tunnel-toggle");
tunnelToggle.checked = localStorage.getItem("codeshare-tunnel") === "1";
tunnelToggle.onchange = () => localStorage.setItem("codeshare-tunnel", tunnelToggle.checked ? "1" : "0");

refresh();
setInterval(refresh, 2000);
