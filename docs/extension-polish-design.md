# Extension Polish Design

Status: implemented.

## Problems

1. The overlay shows green `Ready` as soon as it connects to the daemon on `:4318`. It never checks for active watchers. `agentcue mcp/watch/list` auto-start a long-lived daemon, so the daemon can outlive the agent. A Cue submitted then sits `pending` forever and the user may not notice.
   - Code: `packages/agentcue/src/client/feedback.ts` (`computeStatusView`).
2. The SSE stream has no client-side heartbeat watchdog. The server sends `: ping` every 15s, but `consumeSseResponse` ignores it. A stalled connection can go undetected. The popup fetches state once and never updates.
   - Code: `packages/extension/src/protocol.ts`, `sse-hub.ts`, `popup.ts`.
3. Draft pins live only in memory, so a refresh or HMR loses them. Submitted pin badges are not clickable, and there is no Notes list.
   - Code: `packages/agentcue/src/client/overlay.ts`, `dom.ts`.
4. Other rough edges:
   - `Copy Markdown` clears the drafts.
   - `Clear All (X)` cannot be undone.
   - The status pill button has no click handler.
   - The offline queue (`offline-queue.ts`, the popup auto-sync toggle) has no entry point in the overlay.
   - The floating bar is injected on every http/https site.

## Decisions

### 1. Three-state status

- `Solo/Offline`: no daemon.
- `No Agent`: daemon online, 0 watchers. Amber warning. Also amber if pending Cues are not consumed.
- `Ready`: at least one active watcher. Green. Shows `Working` while Cues are acknowledged.
- In `No Agent`, the Send button turns amber. Clicking it opens a confirmation with three actions:
  - Submit and queue anyway.
  - Copy Markdown.
  - Copy `npx agentcue watch`.
- In `Ready`, Send stays one-click.
- Files: `feedback.ts`, `overlay.ts`.

### 2. SSE hardening

Keep the shared SSE connection in the background worker. Do not switch to WebSocket or polling.

- Detect `: ping` in the stream parser. Add a 25s client heartbeat watchdog that aborts and reconnects a stalled stream.
- On tab `visibilitychange` / `focus`, verify the connection or reconnect.
- The popup subscribes to live state through a Port instead of a one-shot fetch.
- Files: `protocol.ts`, `sse-hub.ts`, `content.ts`, `popup.ts`.

### 3. Draft persistence and SPA routes

- Store in `chrome.storage.local`. The standalone SDK uses a storage adapter with a `localStorage` fallback.
- Key by `origin + pathname`.
- Debounce autosave while typing.
- After a refresh, re-anchor each pin by `selector`. Pins whose DOM cannot be found stay in the Notes panel, marked `Detached`.
- Listen for SPA route changes (`pushState` / `popstate`). Save the old path's drafts and load the new path's.
- Limits: keep the latest 50 pages, and purge drafts older than 14 days.
- Files: `content.ts`, `background.ts`, `overlay.ts`.

### 4. Unified Notes and Status panel

One panel, opened from the status pill or a Notes button, anchored above the floating bar.

- Top: connection and agent status, one-click diagnostics, and a site-enable toggle.
- Tabs: `Draft` and `Submitted`.
- `Submitted` shows Pending, Working, and recent Resolved/Dismissed Cues.
- Actions:
  - Locate and scroll to a pin, and edit drafts.
  - View Agent replies (summary / reason).
  - Copy Markdown.
  - Cancel or delete a pending Cue (reuse `DELETE /api/cues/:id`).
  - Turn a submitted or dismissed item back into a draft.
- Clicking a submitted pin badge on the page opens the same detail.
- Files: `dom.ts`, `overlay.ts`, `transport.ts`.

### 5. Extension popup

- Top: brand plus the live three-state pill.
- Main view:
  - Pick button.
  - Per-site enable toggle.
  - Cross-site drafts and pending Notes overview. Click to jump to the tab, copy, or delete.
- Low-frequency settings go in a collapsible Settings area: Daemon URL, Token, Show floating bar, Auto-sync.
- Files: `popup.html`, `popup.ts`, `background.ts`.

### 6. Site scope and safety

- By default the floating bar and SSE are active only on `localhost`, `127.0.0.1`, `[::1]` and `*.localhost`.
- On other sites, `⌘⇧F` activates the current page temporarily. A refresh returns to the site setting.
- "Always enable on this site" is available in the popup or the panel.
- `Copy Markdown` no longer clears drafts.
- `Clear All (X)` gets a short Undo window.
- Files: `content.ts`, `background.ts`, `overlay.ts`.

## Open item

The offline queue (`offline-queue.ts`, auto-sync) was not decided. Either wire it into the overlay or remove it as dead code. Resolve this during implementation.

## Workflow

Per `AGENTS.md`: implement in a worktree under `.worktree/` on a feature branch, open a PR, then remove the worktree.
