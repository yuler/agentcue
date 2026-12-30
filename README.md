# <picture><source media="(prefers-color-scheme: dark)" srcset="./logo-dark.svg" /><img src="./logo.svg" alt="" width="28" height="28" align="absmiddle" /></picture> agentcue

**Cue the Agent.** Pick one or more DOM elements in the browser, jot down quick UI edits, and stream structured **Cue**s through a shared local daemon to any coding agent via **MCP** (`stdio` or Streamable HTTP) or **Agent Skill / CLI**.

## Why

Terminal and IDE coding agents cannot see your rendered page. Explaining visual tweaks in prose ("move the second button on the left 8px right and match the header font size") is slow and imprecise.

Instead of spawning fragile, platform-specific CLI subprocesses from the browser toolbar, **agentcue** runs a single shared local daemon (`:4318`) that any coding agent (Claude Code, Cursor, Codex, Antigravity, Pi, etc.) consumes natively via **MCP** or **Agent Skill**, streaming live Pin/Cue status updates right back to your browser.

## How It Works

```text
Browser (Vite plugin / Extension / Bookmarklet)
   │  HTTP + SSE (or offline solo queue in Extension)
   ▼
Shared Local Daemon (http://127.0.0.1:4318 · ~/.agentcue/state.json)
   ├──► MCP Server (npx agentcue mcp · or http://127.0.0.1:4318/mcp)
   └──► Agent Skill & CLI (agentcue list / watch / ack / resolve / dismiss)
```

1. **Activate & pick in browser** — Press `Cmd/Ctrl + Shift + F` (or click the collapsed `✦` launcher) to enter **Pick Mode**, click elements on your page, and attach brief change notes (**Pin**s).
2. **Capture sharp DOM & source context** — Each **Pin** extracts a stable CSS selector, DOM breadcrumb, trimmed `outerHTML`, visible text, key computed styles, bounding box, and opportunistic framework source/component hints (React Fiber, Vue, Svelte, Astro, `data-*` attributes).
3. **Consume & resolve in your Agent** — Press `S` (or `Cmd/Ctrl + Enter`) to submit the **Cue** to the shared local daemon. Your agent pulls (`list_cues`) or watches (`watch_cues`) in real time, edits your code, and calls `ack_cue` / `resolve_cue` / `dismiss_cue` so the browser pins and extension notifications update live.

## Quick Setup

### 1. Connect your Agent (MCP or Skill)

Run `npx agentcue init` to print ready-to-paste MCP configs, or add the stdio MCP server directly:

```json
{
  "mcpServers": {
    "agentcue": {
      "command": "npx",
      "args": ["-y", "agentcue", "mcp"]
    }
  }
}
```

- **Claude Code**: `claude mcp add agentcue -- npx -y agentcue mcp`
- **Streamable HTTP MCP**: `http://127.0.0.1:4318/mcp` (when the daemon is running)
- **Agent Skill**: `npx agentcue skill --install` writes `~/.agents/skills/agentcue/SKILL.md` globally (pass `--local` for the current repo) for agents that prefer CLI/Skill workflows.

`agentcue mcp` automatically starts or reuses the shared background daemon on `:4318`.

### 2. Connect your Browser (Zero-Plugin Extension, Vite Plugin, or Script)

#### Browser Extension (Zero Project Setup)

Use the Manifest V3 browser extension (`packages/extension`) on any page without installing any Vite or project plugin:

1. Download and unzip [`agentcue-extension.zip`](https://github.com/yuler/agentcue/releases/latest/download/agentcue-extension.zip) (or install via `mise run extension:install:prod` to `~/.local/share/agentcue/extension`; for local development, `mise run extension:install` installs a side-by-side `agentcue (Dev)` build to `~/.local/share/agentcue/extension-dev`).
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the unzipped folder.
3. The extension auto-connects to `http://localhost:4318` for live bidirectional status and background completion notifications. When the daemon is offline, it seamlessly works in **Solo mode** — queue Cues locally in `chrome.storage.local` (or Copy Markdown) and sync once the daemon starts.

#### Vite Plugin (`agentcue/vite`)

Install `agentcue` to automatically inject the overlay in `vite` dev mode, auto-start the shared `:4318` daemon, and tag Cues with your project's `projectRoot`:

```bash
npm add -D agentcue
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import agentcue from "agentcue/vite";

export default defineConfig({
  plugins: [agentcue()],
});
```

#### Standalone Daemon / Script Tag

```bash
# Start local daemon in foreground (default port: 4318)
npx agentcue serve

# Inspect status or stop background daemon
npx agentcue status
npx agentcue stop
```

Attach `<script src="http://127.0.0.1:4318/client.js"></script>` or use the Bookmarklet printed at `http://127.0.0.1:4318/`.

## MCP Tools & CLI Commands

| MCP Tool        | CLI Equivalent                        | Purpose                                                               |
| --------------- | ------------------------------------- | --------------------------------------------------------------------- |
| `list_sessions` | `agentcue status`                     | List active browser origins / project roots                           |
| `list_cues`     | `agentcue list [--status open\|all]`  | List Cues filtered by status, origin, or projectRoot                  |
| `get_cue`       | `agentcue get <cueId>`                | Read full structured DOM & source context for a Cue                   |
| `watch_cues`    | `agentcue watch [--timeout 30000\|0]` | Block (long-poll) until a new pending Cue arrives (`0` = indefinite)  |
| `ack_cue`       | `agentcue ack <cueId>`                | Mark a Cue or specific `pinIds` as `acknowledged`                     |
| `resolve_cue`   | `agentcue resolve <cueId>`            | Mark a Cue or `pinIds` as `resolved` with optional summary            |
| `dismiss_cue`   | `agentcue dismiss <cueId>`            | Mark a Cue or `pinIds` as `dismissed` with optional reason            |

## Browser Shortcuts

| Shortcut                   | Action                                                            |
| -------------------------- | ----------------------------------------------------------------- |
| `Cmd / Ctrl + Shift + F`   | Activate / collapse toolbar and toggle **Pick Mode**              |
| `Enter` (in popover)       | Save current **Pin** and stay in **Pick Mode** to pick the next   |
| `Shift + Enter`            | Insert newline inside a **Pin** note                              |
| `S` / `Cmd / Ctrl + Enter` | Save active note and submit pending **Pin**s as a **Cue**         |
| `P` (when active)          | Pause / resume **Pick Mode**                                      |
| `C` (when active)          | Copy pending **Cue** as structured Markdown                       |
| `X` (when active)          | Clear draft **Pin**s                                              |
| `H` (when active)          | Hide / show **Pin**s on the page                                  |
| `Esc`                      | Close active popover (discarding empty draft) or collapse toolbar |

## Development

Requires Node.js `>= 22` and [`mise`](https://mise.jdx.dev/) (provisions `bun` via [`mise.toml`](./mise.toml)).

```bash
# Install workspace dependencies and build all targets
mise run setup

# Start core dev environment (cli, extension, web, example)
mise run dev

# Build all packages/apps/examples and run the test suite
mise run check

# Switch global ~/.local/bin/agentcue between local dev build and npm production build
mise run cli:install
mise run cli:install:prod
```

### Workspace Targets

| Workspace            | Description                                              | Dev Command              | Port    |
| -------------------- | -------------------------------------------------------- | ------------------------ | ------- |
| `packages/agentcue`  | Shared daemon, MCP server, Skill/CLI, Vite plugin, UI    | `mise run cli:dev`       | `:4318` |
| `packages/extension` | Manifest V3 browser extension (unpacked + `.zip` bundle) | `mise run extension:dev` | —       |
| `apps/web`           | Official showcase and interactive documentation          | `mise run web:dev`       | `:4319` |
| `examples/`          | Unified playground server (`/html`, `/vite-react/`)      | `mise run example:dev`   | `:4320` |

## License

MIT
