# codeshare

Share a folder with friends using a link. They can edit files with you live and use a shared terminal. Everything runs on your machine, with no server to pay for.

## Setup (once)

```sh
npm install
npm run build
npm link        # adds a global `codeshare` command
```

For public links (friends outside your Wi-Fi), also install cloudflared. It's free and needs no account:
`winget install --id Cloudflare.cloudflared`

## Start sharing

| Command | What it does |
|---|---|
| `codeshare` | Opens the **launcher** in your browser. Pick a recent project or **Choose a folder…** |
| `codeshare .` | Shares the folder you're in |
| `codeshare myapp` | Shares a saved project by name |
| `codeshare <path> --tunnel` | Shares a folder and creates a public link right away |

You can also double-click **Codeshare.cmd** in this folder (pin a shortcut to it on your desktop or taskbar).

Every folder you share is remembered in `projects.json` and listed in the launcher. To change a project's name for `codeshare <name>`, edit that file.

## Hosting a session

Sharing opens the workspace with you as host. In the top bar:

- **Invite**: copy the link for friends on your Wi-Fi, or click **Create public link** for friends anywhere.
- **Join requests** pop up when someone opens a link. Choose **Full access** (edit files and use your terminal, so they can run any command as you), **Edit**, **Read-only** or **Deny**. You can also answer in the terminal window: `f` / `e` / `r` / Enter.
- **End session** (click twice) disconnects everyone and takes you back to the launcher.

Pending edits are saved when a session ends. Ctrl+C in the terminal window quits codeshare.

## Files and folders

Right-click in the explorer for **New File…**, **New Folder…** and **Rename…**, like VS Code. Type the name in the box that appears, then press Enter (or click away) to confirm, or Escape to cancel. A name like `src/utils/helpers.js` creates the folders along the way. When something is renamed, everyone's open tabs follow it to the new name. Read-only guests can't create or rename.

## Following someone

Click a person's avatar in the top bar to follow them. Your editor switches to whatever file they have open and stays scrolled to where they are, and a bar in their color shows who you're following. Click their avatar again, or **Stop following**, to stop. Opening a different file yourself, closing their file, or scrolling with the mouse wheel also stops following. You can still type while following. People get a notice when someone starts following them, and a small dot on that person's avatar. On whiteboards, following opens the same board but doesn't sync the pan and zoom.

## Running code

Open a file and click **▶ Run**, or press **Ctrl+Enter** in the editor. The file runs in the shared terminal, so everyone sees the output. While it runs, the button becomes **■ Stop**, which interrupts it (same as Ctrl+C). It switches back to Run when the program finishes. Only people with full access can run code. Unsaved edits are saved before each run.

| File | Command |
|---|---|
| `.py` | `python` |
| `.js` `.mjs` `.cjs` `.ts` | `node` |
| `.c` / `.cpp` / `.rs` | `gcc` / `g++` / `rustc`, then runs the program (built in your temp folder) |
| `.go` `.java` `.rb` `.php` `.sh` `.ps1` `.lua` `.pl` `.r` `.jl` `.dart` `.swift` | the usual runner |

The language itself must be installed on the host's machine. For anything else, type the command in the terminal.

## Whiteboards

Click **＋ Whiteboard** in the explorer to create `untitled.board` in the shared folder. Any `.board` file opens as a shared whiteboard instead of the code editor. You get a pencil, highlighter, eraser, shapes, text, sticky notes, undo, and live cursors. Read-only guests can pan, zoom and watch. Boards save to disk like any other file (up to 1 MB, roughly 2,000+ strokes).

The whiteboard is a separate package ([Edison611/whiteboard](https://github.com/Edison611/whiteboard)), packed into `vendor/` so `npm install` works without it. After changing the whiteboard, with its repo cloned next to this one as `../whiteboard`, run `npm run update-whiteboard`, then `npm run build`.

## How it works

- `src/host.ts`: an HTTP + WebSocket server. It serves the launcher (localhost only), approves guests, runs one shared shell (`node-pty`), keeps a Yjs document per open file, saves edits to disk, and pulls in changes you make in your own editor.
- `public/launcher.html` + `launcher.js`: the folder picker page.
- `client/main.ts`: the browser UI (CodeMirror 6 + `y-codemirror.next` for co-editing and cursors, xterm.js for the terminal). `npm run build` bundles it into `public/build/`.

## Security notes

- Links carry a random 128-bit secret in the URL fragment (`#...`), so it never appears in server logs.
- Nobody joins without your approval, and each session gets new links.
- File access is locked to the shared folder, including symlinks. `.git`, `node_modules` and similar folders are hidden.
- The launcher and its API only answer the host's own browser on localhost. They aren't reachable from your network, through the tunnel, or by other websites.
- With a public link, traffic passes through Cloudflare.
