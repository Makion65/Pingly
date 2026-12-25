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
- **Right-click menus** everywhere: cut/copy/paste/select-all in fields, copy message
  or selection on chat text, and copy/open on links and code blocks.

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
  (no mid-history edits on the wire) — with one documented exception: context
  compaction, below.
- **Context guard & compaction**: before every send, Pingly estimates the
  request's actual wire size — the serialized messages, inlined attachments,
  and the tool schemas the server counts too — and, when it would exceed the
  model's context window, compacts the conversation instead of letting the
  server reject it: the oldest turns are summarized by the model (or trimmed,
  per Settings → "When the context window fills"), and a failed summarizer
  falls back to trimming so your message still gets an answer. The estimate
  calibrates itself against the server's own token counter: if a request is
  still rejected, Pingly learns the server's true tokens-per-character ratio
  for that conversation, compacts until it fits, and tells you to re-send.
  The 🧹 button compacts on demand — and offers a force-bypass (extra
  headroom) when its estimate says "fits" but the server keeps disagreeing.
- **AI-polished titles**: threads get an instant local title from your first message,
  then an optional tiny LLM request refreshes it at conversation checkpoints (turn 3,
  then every 5). Refreshes are anchored to the conversation's origin — after a
  compaction the title prompt still sees the current title plus a summary of the
  compacted history, so names don't drift to whatever the recent turns happen to be
  about. Manual renames lock a thread forever, and the feature can be turned off in
  Settings.

### Tool use (MCP)
- Connect any [Model Context Protocol](https://modelcontextprotocol.io) server from
  **Settings → MCP** — both **stdio** (local command) and **streamable-HTTP**
  transports, up to 20 servers.
- Tools are namespaced per server (`server__tool`) and the model can call them in a
  multi-step loop. Click **Tools** on any connected server to pick exactly which tools
  it may use (per-tool checkboxes, like Cline) — or leave it on *all tools allowed*.
- **Whole-PC file access in one click**: the **+ Filesystem server (all drives)** button
  asks for confirmation, then prefills an `@modelcontextprotocol/server-filesystem`
  entry allowed on every drive found (`C:\`, `D:\`, …). Turning on the global
  "Enable MCP tool calling" toggle also shows a safety confirmation.
- **Web search (🌐)**: the globe button next to 🧹 toggles web search per
  conversation — the model can query [Tavily](https://tavily.com) and cite URLs
  instead of guessing. It needs a free Tavily API key saved in
  `data/tavily-key.txt` (gitignored — the key never leaves your machine). New
  conversations get web search automatically when the key exists; existing
  ones pick it up with 🌐 or 🧰.
- Note: a conversation's tool list is frozen when it is created — after changing MCP
  settings, **start a new conversation**, or click **🧰** to add the new tools to
  the open one without losing its history.
- Tool servers are managed in the main process with connection health reporting, and
  a headless fixture server is included for testing: `npm run mcp:test`.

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
- **Themes**: pick from seven color palettes (Dark Aurora, Crystal, Champagne,
  Sea Glass, Rose Quartz, Sunset, Borealis) — your choice persists across restarts.
- MCP servers and the auto-titling toggle also live here.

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

### Building a Windows installer
```sh
npm run pack   # unpacked build in release/ (fast sanity check)
npm run dist   # NSIS installer + portable .exe in release/
```
Both are powered by [electron-builder](https://www.electron.build/) and produce
`Pingly-<version>-setup-x64.exe` and `Pingly-<version>-portable-x64.exe`.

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
