# Project Brief: Local PolyStrata Electron Desktop Chat Client

Read `guidelines-v2.md` before writing or modifying code.

## Goal
Build a fast, polished **Electron** desktop chat client for my local **PolyStrata** server running **Gemma 4 26B-A4B (`UD-Q4_K_M`)** with vision enabled and a **65,536-token** context window. It should give me the convenience of a standalone desktop chat app (like Ollama or Strata) without Cline's ~8K system/tool prompt overhead.

## Locked Stack & Architecture
- **Runtime:** Electron with a clean split between:
  - **Main process (`src/main/`):** PolyStrata HTTP/SSE streaming, `AbortController` cancellation, atomic per-thread JSON persistence, disk-backed attachment storage, config management, and optional `run-gemma4-ud-q4_k_m.bat` lifecycle control.
  - **Preload bridge (`src/preload/`):** Minimal, explicit IPC API with `contextIsolation: true` and `nodeIntegration: false`.
  - **Renderer (`src/renderer/`):** HTML/CSS/JS UI with dedicated views for **Chat** and **Settings**.
- **Storage:** Atomic per-thread JSON files (`data/threads/<thread-id>.json`) plus a lightweight `data/index.json` using built-in Node `fs`—do **not** install native SQLite packages such as `better-sqlite3`.
- Do **not** build a standalone single-file HTML app opened directly in a browser.

## Core Features (MVP)
1. **Streaming chat:** Send conversation history to PolyStrata's OpenAI-compatible API with `stream: true` and render tokens smoothly as they arrive, with a Stop button during generation.
2. **First-class input & attachments:**
   - Clipboard paste (`Ctrl+V`) for images (including Windows Snipping Tool screenshots) and text.
   - `+` button file picker for images (PNG, JPEG, WebP) and plain-text/code files.
   - Window-wide drag-and-drop with clear drop highlight and removable attachment thumbnails/chips before sending.
   - One-click copy buttons on replies and fenced code blocks.
3. **Live `tok/sec` readout & context fill bar:**
   - Display live/last-turn generation speed (`tok/sec`) in the chat status bar (preferring server-reported usage/timings when returned, with a client-side chunk timing fallback).
   - Display a visual **context fill bar** showing estimated/reported tokens used against the configured context limit (default `65,536`), with clear warning colors as the thread fills up.
4. **Dedicated Settings page:**
   - Accessible from a sidebar/header navigation button (switching cleanly between the **Chat** view and a full **Settings** page, not a cramped popup modal).
   - Easy controls for base URL (`http://127.0.0.1:8080/v1`), model label (`gemma-4-26b-a4b-ud-q4_k_m`), context window size (`65536`), temperature, default system prompt, path to `run-gemma4-ud-q4_k_m.bat` (with a file browse button), auto-start server toggle, and attachment retention behavior, persisted to `data/config.json`.
5. **Multi-day conversation persistence:** Save, rename, search, switch between, and delete threads locally so multi-day brainstorming chats survive restarts.
6. **Thread-safe prefix caching:** Preserve exact message history order across turns so PolyStrata's prompt cache and 8 GB RAM conversation cache stay warm.
7. **Server status & optional launcher:** Poll PolyStrata on startup, show offline / loading (with elapsed seconds) / ready states, and optionally start/stop `run-gemma4-ud-q4_k_m.bat` as a managed child process (never killing an externally started server unless this app launched it).

## First Milestone
1. Scaffold the Electron project (`src/main/`, `src/preload/`, `src/renderer/`, and `package.json`).
2. Implement atomic JSON storage, `data/config.json`, server health polling, and SSE streaming with live `tok/sec` and context fill metrics.
3. Build the Chat view (with `Ctrl+V` paste, `+` file picker, drag-and-drop, and copy buttons) and the dedicated Settings page.
4. Add optional `.bat` lifecycle control and verify with a multi-turn text chat, an image attachment turn, switching between two saved threads, and saving settings across a restart.
