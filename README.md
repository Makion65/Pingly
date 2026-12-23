# Pingly

A local desktop chat client for [PolyStrata](https://github.com) — an OpenAI-compatible
model server — built with Electron. Pingly talks to a model server running on your own
machine (or LAN), so conversations, files, and settings never leave your computer.

![status](https://img.shields.io/badge/status-works_on_mine-orange) ![license](https://img.shields.io/badge/license-MIT-green)

## Features

### Chat
- **Streaming replies** with a Stop button, rendered as sanitized Markdown
  (code blocks, tables, lists, links — opened in your external browser, never in-app).
- **Live metrics**: tokens/sec while generating, and a context-fill bar showing how
  much of the model's context window the conversation is using.
- **Thinking controls**: per-model on/off for reasoning models, with effort levels
  passed through to servers that support them.
- **Re-send and delete** any message (deleting truncates the conversation from that
  point, and cleans up its attachments).

### Attachments
- Add files by **pasting**, **drag & drop**, or the **+** button — up to 10 per message.
- **Images** (PNG/JPEG/WebP, up to 20 MB) are sent as vision input and previewable in a
  lightbox; **text/code files** (up to 1 MB) are inlined into the prompt as fenced blocks.
- Toggle any image **in or out of context** per message, so old screenshots stop eating
  tokens when you no longer need them.
- Files are stored per-thread under `data/attachments/` with a configurable retention
  policy (keep always / 7 days / 30 days).

### Conversations
- Threads persist locally as JSON — restart the app and everything is where you left it.
- Create, rename, search, switch, and delete threads from the sidebar.
- Append-only history designed to keep the server's **prompt prefix cache** warm
  (no mid-history edits on the wire).

### Model server management
- **Status pill** in the header: offline / model loading (with elapsed seconds) / ready —
  and it tells you when the server is up but rejecting your API key.
- **Model profiles** with a one-click switcher: each profile can carry its own server URL,
  API key, generation options, and launcher script.
- **Optional launcher control**: point a profile at a `.bat` script and Pingly can start
  and stop the server for you — including killing the whole process tree on exit so the
  model never keeps holding VRAM. It will **never** touch a server it didn't start itself.
- Auto-start on launch is available if you want it.

### Settings
- Server URL, model, API key, context limit, temperature, repetition penalty,
  max response tokens, system prompt, thinking mode — all validated before saving,
  and snapshotted per model profile.
- A **Connect** button probes the server and lists the models it serves (works with
  PolyStrata and Ollama-style `/v1/models` endpoints).

## Getting started

### Requirements
- Windows (the launcher integration is Windows-specific; the rest is portable)
- Node.js 20 or newer
- A local OpenAI-compatible model server (e.g. PolyStrata) — or any server you point it at

### Install & run
```sh
npm install
npm start
```

Then open **Settings** (gear icon), set your server URL (e.g. `http://127.0.0.1:8080/v1`),
press **Connect**, pick a model, and **Save**. If your server manages its own models,
optionally set a launcher `.bat` path so Pingly can start/stop it for you.

### Smoke test
```sh
npm run smoke
```
Boots the app headlessly, verifies the window loads and the renderer survives, and exits
with code 0 on success — handy for CI or a quick sanity check after changes.

## Where your data lives

Everything is local, under `data/` (git-ignored):

| Path | Contents |
|---|---|
| `data/config.json` | Settings and model profiles (contains your API key — keep it private) |
| `data/threads/` | One JSON file per conversation |
| `data/attachments/` | Attached files, grouped by thread |
| `debug.log` | Runtime diagnostics (auto-rotates past 2 MB) |

## Architecture

- `src/main/` — Electron main process: all HTTP/SSE streaming, file storage, process
  management, and IPC handlers. Nothing else touches the network or disk.
- `src/preload/` — a minimal whitelisted bridge (`contextIsolation: true`, sandboxed).
- `src/renderer/` — plain HTML/CSS/JS UI, no framework, no runtime dependencies.

Security posture: strict CSP, markdown escaped before any markup is applied, path
traversal guards on attachment access, external links always open in your browser, and
a narrow IPC surface with per-channel validation.

## License

MIT — see [LICENSE](LICENSE).
