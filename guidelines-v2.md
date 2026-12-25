# Engineering Guidelines: PolyStrata Electron Desktop Client

## Local PolyStrata Server Contract
- **OpenAI-compatible base URL:** `http://127.0.0.1:8080/v1`
- **Chat completions endpoint:** `POST http://127.0.0.1:8080/v1/chat/completions`
- **Status monitor URL:** `http://127.0.0.1:8080`
- **Auth & model fields:** Send `Authorization: Bearer local` and the configured model string (default `gemma-4-26b-a4b-ud-q4_k_m`). PolyStrata accepts any non-empty key and model name.
- **Context limit:** Default `65536` tokens total (prompt + images + output), editable on the Settings page. Do not inject large hidden agent prompts or tool schemas.
- **Launch script:** `run-gemma4-ud-q4_k_m.bat` inside the user's PolyStrata folder (configured via the Settings page browse picker; never hardcode a user-specific path). First load can take 1–3 minutes while reading ~17 GB of weights across dual GPUs (RTX 3080 12 GB + RTX 3060 12 GB).

## Electron Architecture & Security
- Keep `contextIsolation: true` and `nodeIntegration: false` on all `BrowserWindow` instances.
- Run all HTTP requests, SSE parsing, file I/O, image encoding, and child process management inside `src/main/`.
- Expose only narrow, validated IPC methods through `src/preload/` (chat send/cancel, stream events, thread CRUD, attachment save/pick, settings get/set, server status/start/stop).
- Do not add native C++ Node addons (such as `better-sqlite3`) so `npm start` works cleanly on Windows without Electron ABI rebuild issues.

## Streaming, `tok/sec` & Context Fill Tracking
- Send `"stream": true` (and `"stream_options": { "include_usage": true }` when supported; tolerate servers that omit usage fields) and parse Server-Sent Events line by line:
  - Ignore empty lines and comment lines starting with `:`.
  - Strip the leading `data:` prefix, trim whitespace, and stop cleanly on `[DONE]`.
  - Parse JSON chunks and append `choices[0].delta.content` when present (handle empty `delta` or `finish_reason` chunks without crashing).
- Support request cancellation via `AbortController` in `src/main/`, saving whatever partial text already streamed into the thread.
- **`tok/sec` calculation:**
  - If the final chunk includes server timing or completion token counts, compute exact decode `tok/sec` from those values.
  - Otherwise, measure elapsed time from the first non-empty content delta to stream end and divide estimated/reported output tokens by that decode duration (updating smoothly during streaming and settling on the final rate when done).
- **Context fill bar:**
  - Use server-reported `usage.prompt_tokens` + `usage.completion_tokens` when present; otherwise estimate conservatively from character count (~4 chars/token) plus a fixed per-image allowance for active image attachments.
  - Render fill percentage against the configured `contextLimit` (`65536` default): neutral under 70%, amber from 70% to 89%, and warning red at 90%+. Show exact numbers (`used / limit`) on hover or beside the bar.

## Dedicated Settings Page Rules
- Render Settings as a dedicated full view inside the app shell (toggled via navigation from the sidebar/top bar) with a clear **Back to Chat** action, grouped sections (**Server & Model**, **Prompt & Generation**, **Launcher & Storage**), Save/Reset controls, and inline validation (valid HTTP URL, positive integer context window, temperature range `0`–`2`).
- Changing the default system prompt applies to **new threads** by default (with an explicit per-thread option if the user chooses to change an existing thread) so editing Settings never silently invalidates cached prefixes on open multi-day chats.

## Prompt & RAM Cache Rules (Critical for Speed)
PolyStrata caches matching prefixes from token 0 (and parks up to 4 conversations / 8 GB in RAM). Breaking the prefix forces a cold re-read:
- **Snapshot the system prompt per thread** at thread creation and keep it byte-for-byte identical across every turn. Never insert current date/time, message counts, or dynamic status text into the system prompt.
- **Append-only history:** Never mutate, trim whitespace on, or reformat earlier user/assistant messages when sending the next turn. The single sanctioned exception is **context compaction** (`thread-store.applyCompaction`), triggered only by the pre-send context guard or the explicit 🧹 action: the oldest whole turns may be dropped and replaced by a summary note in the system prompt. Turn boundaries are never split (tool calls/results stay paired), the rewrite is user-visible and configurable (Settings → "When the context window fills"), and the system prompt's compaction note is rebuilt — not appended — each time so repeated compactions can't grow the prompt. Size estimation is wire-level (the serialized request, including tool schemas) and self-calibrates per thread against the server's own token count (`thread.tokenRatio`, learned from an overflow rejection — a metadata patch, not a history rewrite); the 🧹 action includes a force-bypass targeting 75% of the budget for when the estimator reports "fits" but the server keeps rejecting.
- If a user edits or regenerates an older message, treat that point as a branch/fork rather than mutating unrelated threads.
- Keep thread auto-titles local/rule-based (e.g., first line of message 1) so side requests do not evict parked conversation slots. The optional checkpoint polish must stay anchored to the thread's origin (current title + compaction summary in the prompt) and count **lifetime** user turns (`thread.userTurns`), so compaction can neither drift the name to the recent tail nor rewind the checkpoint schedule.

## Vision, File Attachments & Input UX
- Support three attachment paths feeding the same pending-attachment tray:
  1. `paste` listener handling image blobs from the clipboard (such as Windows Snipping Tool).
  2. `+` button opening Electron's native file dialog (`dialog.showOpenDialog`) for images and text/code files.
  3. Drag-and-drop over the window (`dragover` / `drop`) with `preventDefault()` so Electron never navigates to a dropped file.
- Save attached files under `data/attachments/<thread-id>/` and store only relative paths/metadata in `data/threads/<thread-id>.json`—never bloat thread JSON files with raw base64 blobs.
- Serialize image attachments deterministically as data URLs when building the outgoing `messages` payload:
  ```json
  {
    "type": "image_url",
    "image_url": { "url": "data:image/png;base64,<BASE64_DATA>" }
  }
  ```
- Keep full base64 payloads on active/recent image turns by default and allow toggling older attachments off if a multi-day thread nears the context limit.

## Persistence & Process Safety
- Use atomic writes (write to `<file>.tmp`, flush, then `fs.renameSync`) for `data/config.json`, `data/index.json`, and each `data/threads/<thread-id>.json` so a crash mid-stream never corrupts saved chats.
- Track whether this app spawned `run-gemma4-ud-q4_k_m.bat`:
  - If `http://127.0.0.1:8080` already responds on launch, attach to it and leave it running when the app closes.
  - If this app spawned the `.bat`, terminate the process tree cleanly on exit (`taskkill /PID <pid> /T /F` on Windows) so `strata-poly.exe` and `strata-vision.exe` do not stay orphaned holding 22+ GB of VRAM.
- Show clear inline UI states for server offline, model loading (with elapsed seconds), streaming, and network errors—never fail silently.

## Code Quality
- Keep modules focused (API/SSE client, metrics tracker, atomic JSON store, attachment store, process manager, Chat view, Settings view).
- Render assistant markdown safely (sanitize HTML before inserting into the DOM) and include one-click copy buttons on replies and fenced code blocks.
