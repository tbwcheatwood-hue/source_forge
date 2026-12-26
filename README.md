# Source Forge

<p align="center">
  <img src="docs/source-forge-concept.webp" alt="Source Forge concept art" width="128" />
</p>

<h1 align="center">Source Forge</h1>

<p align="center">
  <strong>A local-first, AI-native desktop coding studio.</strong><br />
  One desktop app, one real project, one local model backend, and a tool-execution loop that asks before it writes or runs anything.
</p>

<p align="center">
  <a href="#what-it-is">What it is</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#what-is-wired-in">What is wired in</a> ·
  <a href="#local-install">Local install</a>
</p>

---

## What it is

Source Forge is the local desktop coding studio at `/home/monolith/JAWBS/source-forge`.

It is an Electron desktop app with a React 19 renderer. It runs locally on this machine. It connects to LM Studio for local inference and to Tim's MCP Bridge for project tools. It does not use a cloud backend by default.

This repository is the active Source Forge project. It is separate from the parent workspace at `/home/monolith/JAWBS`, which still holds shared files from the earlier LM-Swarm desktop stack.

---

## Quick start

### 1. Launch the app

```bash
cd /home/monolith/JAWBS/source-forge
./desktop-launch.sh
```

The launcher starts the Electron binary from `node_modules/electron/dist` and opens the main window.

On this machine, Electron dev and test runs need `--no-sandbox` because the Chrome sandbox helper is not setuid root.

```bash
./desktop-launch.sh --no-sandbox
```

### 2. Start the model backend

Source Forge talks to LM Studio on loopback.

```bash
export PATH="$HOME/.lmstudio/bin:$PATH"
lms server start --bind 127.0.0.1
```

At build time, the app was pointed at `http://127.0.0.1:1234/v1`. The loaded tool-capable model was `liquid/lfm2.5-1.2b`.

### 3. Open or create a project

Source Forge keeps every file inside the project you choose. Use the Workspace panel to open an existing folder or create a new project.

### 4. Start a task

Use Ask, Plan, or Build mode. Build mode proposes a real change, shows the exact diff, asks for your approval, runs the real check, and only writes after the approval flow completes. The model never approves on your behalf.

---

## Screenshots

Screenshots are valid placeholder images until real screenshots exist. Replace the files in `docs/images/` with live captures of the installed app.

| Section | Image |
| --- | --- |
| App layout | `docs/images/app-layout.png` |
| Conversation and task state | `docs/images/conversation.png` |
| Editor and preview | `docs/images/editor-preview.png` |
| Settings panel | `docs/images/settings.png` |
| Approval flow | `docs/images/approval.png` |

Current concept art lives in `docs/source-forge-concept.webp`. That is a concept rendering, not a live screenshot from the installed app.

---

## What is wired in

Source Forge is built around real local execution, not simulated agent turns.

| Area | What it provides |
| --- | --- |
| Local inference | Streaming SSE calls to LM Studio with capability probe and tool-call reliability checks |
| Tool execution | Real file, editor, Git, process, terminal, preview, and MCP tool calls through the Bridge |
| Approval flow | UI-backed operator confirmation before any write or execute action |
| Editor | Monaco with manual save, diffs, diagnostics, split preview, and live reload |
| Preview | Isolated webview for web apps and a separate OS window for native processes |
| Terminal | Real PTY terminal via `resources/pty_bridge.py` |
| Changes | Agent patches, pending approvals, working-tree list, per-file Git diff, and safe undo |
| Conversation | Task state machine with checkpoints, patch records, and durable task state |
| Storage | SQLite via `node:sqlite` for workspaces, tasks, messages, receipts, approvals, and memory |

---

## Local install

### Desktop shortcut

The shortcut runs `desktop-launch.sh` from this repository.

```bash
./desktop-launch.sh --install-shortcut
```

That creates a `.desktop` entry in the user applications directory and on the desktop.

### Install a working launcher

The working launcher for this install is `desktop-launch.sh` in this repository.

```bash
cd /home/monolith/JAWBS/source-forge
./desktop-launch.sh --install-shortcut
```

After that, the desktop entry is:

- **Name:** Source Forge
- **Command:** `/home/monolith/JAWBS/source-forge/desktop-launch.sh`

If you want a separate launcher script instead of a `.desktop` entry, use the same script directly.

### Local checkout requirements

- Node.js at `~/.local/opt/node-v26.15.1-linux-x64` on this machine
- Electron 45.8.2 unpacked in `node_modules/electron/dist`
- LM Studio running on loopback
- Tim's MCP Bridge available at `~/.local/bin/tim-mcp-bridge`

Not tracked in git: `node_modules/`, `dist/`, `dist-electron/`, Electron cache artifacts, SQLite databases, and the local app state.

---

## Repository layout

```text
source-forge/
├── package.json
├── tsconfig.json
├── tsconfig.node.json
├── vite.config.ts
├── .gitignore
├── desktop-launch.sh
├── docs/
│   ├── source-forge-concept.webp
│   └── images/
├── resources/
│   ├── icon.png
│   └── pty_bridge.py
├── scripts/
│   ├── build-main.mjs
│   └── dev.mjs
├── src/
│   ├── main/
│   │   ├── index.ts
│   │   └── services/
│   ├── preload.ts
│   ├── shared/
│   ├── renderer/
│   │   ├── main.tsx
│   │   ├── App.tsx
│   │   └── components/
├── tests/
│   ├── e2e-live.ts
│   ├── providers-smoke.test.ts
│   └── slack-determinism.test.ts
└── README.md
```

---

## Checks

```bash
cd /home/monolith/JAWBS/source-forge

npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p tsconfig.node.json
node scripts/build-main.mjs
npx vite build --config vite.config.ts
bash -n desktop-launch.sh
```

Focused tests used during this build:

```bash
cd /home/monolith/JAWBS/source-forge
npx tsx --test tests/slack-determinism.test.ts tests/providers-smoke.test.ts
```

---

## Status

This install gives you a working local launcher and a README that marks screenshot sections as placeholders.

The live acceptance test `tests/e2e-live.ts` passes 4 tests against a real LM Studio model and Tim's MCP Bridge.

The following are not finished yet:

- Real screenshots (the files in `docs/images/` are valid placeholder images, not live captures)
- A packaged user-local install path beyond the working launcher and `.desktop` entry

Until those are done, this is a buildable local shell with real backend contracts, not a packaged release.

---

## Security notes

- Local-first by default
- Approval is real; the model never writes or runs without operator confirmation
- No mandatory cloud
- No unrestricted remote shell
- No fake results
- No VRAM or distributed inference acceleration claims
- Electron needs `--no-sandbox` on this machine for dev and test

---

## License

MIT, as declared in `package.json`. The repository does not include a `LICENSE` file yet.
