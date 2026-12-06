# codeshare

Share a folder with friends using a link. They can edit files with you live and use a shared terminal. Everything runs on your machine, with no server to pay for.

## Run it

```sh
npm install
npm start -- C:\path\to\project            # share a folder (default: current dir)
npm start -- C:\path\to\project --tunnel   # also get a public link for friends anywhere
```

It prints three links:

- **You**: open this yourself. It joins with full access and no prompt. Don't share it.
- **Network**: send this to friends on the same Wi-Fi.
- **Public** (with `--tunnel`): send this to friends anywhere. It needs `cloudflared`, which is free and needs no account:
  `winget install --id Cloudflare.cloudflared`

When someone opens a link, your terminal asks how to let them in:

| Key | Access |
|---|---|
| `f` | Full: edit files **and type in your terminal** (they can run any command as you) |
| `e` | Edit files only |
| `r` | Read-only |
| Enter | Deny |

Press Ctrl+C to end the session. Pending edits are saved first.

## Running code

Open a file and click **▶ Run**, or press **Ctrl+Enter** in the editor. The file runs in the shared terminal, so everyone sees the output. While it runs, the button becomes **■ Stop**, which interrupts it (same as Ctrl+C). It switches back to Run when the program finishes. Only people with full access can run code. Unsaved edits are saved before each run.

| File | Command |
|---|---|
| `.py` | `python` |
| `.js` `.mjs` `.cjs` `.ts` | `node` |
| `.c` / `.cpp` / `.rs` | `gcc` / `g++` / `rustc`, then runs the program (built in your temp folder) |
| `.go` `.java` `.rb` `.php` `.sh` `.ps1` `.lua` `.pl` `.r` `.jl` `.dart` `.swift` | the usual runner |

The language itself must be installed on the host's machine. For anything else, type the command in the terminal.

## How it works

- `src/host.ts`: an HTTP + WebSocket server. It approves guests, runs one shared shell (`node-pty`), keeps a Yjs document per open file, saves edits to disk, and pulls in changes you make in your own editor.
- `client/main.ts`: the browser UI (CodeMirror 6 + `y-codemirror.next` for co-editing and cursors, xterm.js for the terminal). `npm run build` bundles it into `public/build/`.

## Security notes

- Links carry a random 128-bit secret in the URL fragment (`#...`), so it never appears in server logs.
- Nobody joins without your approval, and each session gets new links.
- File access is locked to the shared folder, including symlinks. `.git`, `node_modules` and similar folders are hidden.
- With `--tunnel`, traffic passes through Cloudflare.
