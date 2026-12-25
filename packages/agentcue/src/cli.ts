import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  clearDaemonMeta,
  createDaemonClient,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  ensureDaemon,
  probeDaemon,
  stopDaemon,
  watchUntilCues,
  writeDaemonMeta,
} from "./server/daemon.ts";
import { createAgentcueMcpServer } from "./server/mcp.ts";
import { startServer } from "./server/server.ts";
import {
  AGENTCUE_SKILL_MD,
  installSkillFile,
  renderMcpSetupGuide,
} from "./server/skill.ts";
import { deriveDefaultChannel, normalizeChannel } from "./server/store.ts";
import { formatCuePrompt } from "./shared/prompt.ts";
import type { CueStatus } from "./shared/types.ts";
import { getAgentcueVersion } from "./shared/version.ts";

interface ParsedFlags {
  command: string;
  positional: string[];
  port: number;
  host: string;
  token?: string;
  stateFile?: string;
  daemon: boolean;
  noAutoStart: boolean;
  status?: CueStatus | "open" | "all";
  origin?: string;
  projectRoot?: string;
  sessionId?: string;
  channel?: string;
  timeoutMs?: number;
  pins?: string[];
  summary?: string;
  reason?: string;
  json: boolean;
  all: boolean;
  install?: string | boolean;
  local: boolean;
  help: boolean;
  version: boolean;
}

const KNOWN_COMMANDS = new Set([
  "serve",
  "mcp",
  "status",
  "stop",
  "list",
  "get",
  "watch",
  "ack",
  "resolve",
  "dismiss",
  "clear",
  "skill",
  "init",
  "setup",
]);

function parseArgs(argv: string[]): ParsedFlags {
  const result: ParsedFlags = {
    command: "serve",
    positional: [],
    port: DEFAULT_DAEMON_PORT,
    host: DEFAULT_DAEMON_HOST,
    daemon: false,
    noAutoStart: false,
    json: false,
    all: false,
    local: false,
    help: false,
    version: false,
  };

  let i = 0;
  if (argv[0] && !argv[0].startsWith("-") && KNOWN_COMMANDS.has(argv[0])) {
    result.command = argv[0];
    i = 1;
  }

  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-v" || arg === "--version") {
      result.version = true;
    } else if (arg === "-p" || arg === "--port") {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next < 0 || next > 65535) {
        throw new Error(`Invalid port: ${argv[i]}`);
      }
      result.port = next;
    } else if (arg === "--host") {
      result.host = argv[++i] || DEFAULT_DAEMON_HOST;
    } else if (arg === "--token") {
      result.token = argv[++i] || "";
    } else if (arg === "--state-file") {
      result.stateFile = argv[++i] || "";
    } else if (arg === "--daemon") {
      result.daemon = true;
    } else if (arg === "--no-auto-start") {
      result.noAutoStart = true;
    } else if (arg === "--status") {
      result.status = argv[++i] as CueStatus | "open" | "all";
    } else if (arg === "--origin") {
      result.origin = argv[++i];
    } else if (arg === "--project" || arg === "--project-root") {
      result.projectRoot = argv[++i];
    } else if (arg === "--session") {
      result.sessionId = argv[++i];
    } else if (arg === "-c" || arg === "--channel") {
      result.channel = argv[++i];
    } else if (arg === "--timeout") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`Invalid timeout: ${argv[i]}`);
      }
      result.timeoutMs = n;
    } else if (arg === "--pins") {
      const raw = argv[++i] || "";
      result.pins = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--summary") {
      result.summary = argv[++i] || "";
    } else if (arg === "--reason") {
      result.reason = argv[++i] || "";
    } else if (arg === "--json") {
      result.json = true;
    } else if (arg === "--all") {
      result.all = true;
    } else if (arg === "--install") {
      const peek = argv[i + 1];
      if (peek && !peek.startsWith("-")) {
        result.install = argv[++i];
      } else {
        result.install = true;
      }
    } else if (arg === "--local") {
      result.local = true;
    } else if (!arg.startsWith("-")) {
      result.positional.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return result;
}

function printHelp() {
  console.log(`
  agentcue — Local Cue daemon, MCP server, and Agent Skill for browser UI edits

  Usage:
    agentcue [serve] [options]           Start the local Cue daemon (default :4318)
    agentcue mcp [options]               Run stdio MCP server (auto-starts daemon)
    agentcue status                      Show daemon status & active sessions
    agentcue stop                        Stop the background daemon
    agentcue list [--status open|all]    List Cues from the daemon
    agentcue get <cueId>                 Print full DOM & source context for a Cue
    agentcue watch [--timeout 30000|0]   Wait for new pending Cues (0 = indefinite)
    agentcue ack <cueId> [--pins ...]    Mark Cue / Pins as acknowledged
    agentcue resolve <cueId> [--summary] Mark Cue / Pins as resolved
    agentcue dismiss <cueId> [--reason]  Mark Cue / Pins as dismissed
    agentcue clear [--all]               Clear completed (or all) Cues
    agentcue skill [--install [dir]] [--local]
                                         Print or install SKILL.md (default: ~/.agents/skills/agentcue)
    agentcue init [--install] [--local]  Print MCP config & install Agent Skill

  Options:
    -p, --port <number>   Daemon port (default: 4318)
        --host <addr>     Bind host (default: 127.0.0.1)
        --token <secret>  Require token auth for API & MCP (or AGENTCUE_TOKEN)
    -c, --channel <name>  Route/filter Cues by channel (watch defaults to cwd name)
        --origin <url>    Filter Cues by page origin
        --project <path>  Filter Cues by projectRoot
        --local           Install Agent Skill into current repo (.agents/skills/agentcue)
        --json            Machine-readable JSON output
    -v, --version         Show version
    -h, --help            Show help
`);
}

async function runServe(flags: ParsedFlags) {
  const token = flags.token ?? process.env.AGENTCUE_TOKEN;
  const running = await startServer({
    host: flags.host,
    port: flags.port,
    token,
    stateFile: flags.stateFile || undefined,
  });

  writeDaemonMeta({
    pid: process.pid,
    host: running.host,
    port: running.port,
    origin: running.origin,
    version: getAgentcueVersion(),
    startedAt: Date.now(),
  });

  if (!flags.daemon) {
    const scriptTag = `<script src="${running.origin}/client.js"></script>`;
    console.log("");
    console.log(
      `  \x1b[36m✦\x1b[0m  \x1b[1magentcue daemon\x1b[0m \x1b[90mv${getAgentcueVersion()}\x1b[0m`
    );
    console.log(`  \x1b[90mHTTP / SSE:\x1b[0m ${running.origin}`);
    console.log(`  \x1b[90mMCP HTTP:  \x1b[0m ${running.origin}/mcp`);
    console.log(`  \x1b[90mMCP stdio: \x1b[0m npx agentcue mcp`);
    console.log(`  \x1b[90mScript tag:\x1b[0m ${scriptTag}`);
    console.log("");
  }

  const shutdown = () => {
    clearDaemonMeta(process.pid);
    void running.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function runMcp(flags: ParsedFlags) {
  const token = flags.token ?? process.env.AGENTCUE_TOKEN;
  const origin = `http://${flags.host}:${flags.port}`;

  if (!flags.noAutoStart) {
    await ensureDaemon({
      host: flags.host,
      port: flags.port,
      token,
      stateFile: flags.stateFile,
    });
  }

  const client = createDaemonClient(origin, token);
  const mcpServer = createAgentcueMcpServer(client);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

async function getReadyClient(flags: ParsedFlags) {
  const token = flags.token ?? process.env.AGENTCUE_TOKEN;
  const origin = `http://${flags.host}:${flags.port}`;
  if (!flags.noAutoStart) {
    await ensureDaemon({
      host: flags.host,
      port: flags.port,
      token,
      stateFile: flags.stateFile,
    });
  }
  return createDaemonClient(origin, token);
}

async function main() {
  let flags: ParsedFlags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(
      `[agentcue] ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }

  if (flags.version) {
    console.log(getAgentcueVersion());
    return;
  }
  if (flags.help) {
    printHelp();
    return;
  }

  const token = flags.token ?? process.env.AGENTCUE_TOKEN;
  const origin = `http://${flags.host}:${flags.port}`;

  switch (flags.command) {
    case "serve":
      await runServe(flags);
      return;

    case "mcp":
      await runMcp(flags);
      return;

    case "status": {
      const health = await probeDaemon(origin, token);
      if (!health) {
        if (flags.json) {
          console.log(JSON.stringify({ running: false, origin }));
        } else {
          console.log(`agentcue daemon is not running at ${origin}`);
        }
        process.exitCode = 1;
        return;
      }
      const client = createDaemonClient(origin, token);
      const state = await client.getState();
      if (flags.json) {
        console.log(JSON.stringify({ running: true, origin, health, state }, null, 2));
      } else {
        console.log(
          `agentcue daemon v${health.version} running at ${origin} (pid ${health.pid})`
        );
        console.log(
          `Sessions: ${state.sessions.length} · Watchers: ${state.watchers?.length ?? 0} · Pending: ${state.pendingCount} · Acknowledged: ${state.acknowledgedCount}`
        );
        for (const w of state.watchers ?? []) {
          console.log(
            `  [watcher] ${w.label}${w.origin ? ` (${w.origin})` : ""}${w.projectRoot ? ` · ${w.projectRoot}` : ""}`
          );
        }
        for (const s of state.sessions) {
          console.log(
            `  - ${s.pageOrigin}${s.channel ? ` [${s.channel}]` : ""}${s.projectRoot ? ` (${s.projectRoot})` : ""}: pending=${s.pendingCount}, ack=${s.acknowledgedCount}`
          );
        }
      }
      return;
    }

    case "stop": {
      const res = await stopDaemon({
        host: flags.host,
        port: flags.port,
        token,
      });
      if (flags.json) {
        console.log(JSON.stringify(res));
      } else if (res.stopped) {
        console.log(`Stopped agentcue daemon (pid ${res.pid})`);
      } else {
        console.log("No running agentcue daemon found.");
      }
      return;
    }

    case "list": {
      const client = await getReadyClient(flags);
      const cues = await client.listCues({
        status: flags.status ?? "open",
        origin: flags.origin,
        projectRoot: flags.projectRoot,
        sessionId: flags.sessionId,
        channel: flags.channel,
      });
      if (flags.json) {
        console.log(JSON.stringify({ cues }, null, 2));
      } else if (cues.length === 0) {
        console.log("No matching Cues.");
      } else {
        for (const cue of cues) {
          const notes = cue.pins.map((p) => `#${p.index}[${p.status}] ${p.note}`).join(" | ");
          const ch = cue.channel ? ` [${cue.channel}]` : "";
          console.log(`${cue.id} [${cue.status}]${ch} ${cue.pageOrigin} (${cue.pins.length} pins): ${notes}`);
        }
      }
      return;
    }

    case "get": {
      const cueId = flags.positional[0];
      if (!cueId) throw new Error("Usage: agentcue get <cueId>");
      const client = await getReadyClient(flags);
      const cue = await client.getCue(cueId);
      if (!cue) {
        console.error(`Cue "${cueId}" not found.`);
        process.exit(1);
      }
      if (flags.json) {
        console.log(JSON.stringify({ cue }, null, 2));
      } else {
        console.log(formatCuePrompt(cue));
      }
      return;
    }

    case "watch": {
      const client = await getReadyClient(flags);
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      const explicitChannel = normalizeChannel(
        flags.channel ?? process.env.AGENTCUE_CHANNEL
      );
      const resolvedChannel =
        explicitChannel ?? deriveDefaultChannel(flags.projectRoot ?? process.cwd());
      const watcherProjectRoot = flags.projectRoot ?? process.cwd();
      try {
        const cues = await watchUntilCues(client, {
          origin: flags.origin,
          projectRoot: flags.projectRoot,
          sessionId: flags.sessionId,
          channel: resolvedChannel,
          watcherProjectRoot,
          explicitChannel: Boolean(explicitChannel),
          timeoutMs: flags.timeoutMs ?? 30_000,
          signal: controller.signal,
          onReconnect: flags.noAutoStart
            ? undefined
            : async () => {
                await ensureDaemon({
                  host: flags.host,
                  port: flags.port,
                  token,
                  stateFile: flags.stateFile,
                });
              },
        });
        if (controller.signal.aborted && cues.length === 0) {
          return;
        }
        if (flags.json) {
          console.log(JSON.stringify({ cues, timedOut: cues.length === 0 }, null, 2));
        } else if (cues.length === 0) {
          console.log("No new Cues arrived before timeout.");
        } else {
          console.log(cues.map((c) => formatCuePrompt(c)).join("\n---\n\n"));
        }
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      return;
    }

    case "ack": {
      const cueId = flags.positional[0];
      if (!cueId) throw new Error("Usage: agentcue ack <cueId> [--pins id1,id2]");
      const client = await getReadyClient(flags);
      const cue = await client.ackCue(cueId, flags.pins);
      console.log(flags.json ? JSON.stringify({ cue }, null, 2) : `Acknowledged ${cue.id} (${cue.status})`);
      return;
    }

    case "resolve": {
      const cueId = flags.positional[0];
      if (!cueId) throw new Error("Usage: agentcue resolve <cueId> [--summary ...]");
      const client = await getReadyClient(flags);
      const cue = await client.resolveCue(cueId, {
        pinIds: flags.pins,
        summary: flags.summary,
      });
      console.log(flags.json ? JSON.stringify({ cue }, null, 2) : `Resolved ${cue.id} (${cue.status})`);
      return;
    }

    case "dismiss": {
      const cueId = flags.positional[0];
      if (!cueId) throw new Error("Usage: agentcue dismiss <cueId> [--reason ...]");
      const client = await getReadyClient(flags);
      const cue = await client.dismissCue(cueId, {
        pinIds: flags.pins,
        reason: flags.reason,
      });
      console.log(flags.json ? JSON.stringify({ cue }, null, 2) : `Dismissed ${cue.id} (${cue.status})`);
      return;
    }

    case "clear": {
      const client = await getReadyClient(flags);
      const removed = await client.clearCues({
        origin: flags.origin,
        projectRoot: flags.projectRoot,
        channel: flags.channel,
        onlyCompleted: !flags.all,
      });
      console.log(flags.json ? JSON.stringify({ removed }) : `Cleared ${removed} Cue(s).`);
      return;
    }

    case "skill": {
      if (flags.install) {
        const path = installSkillFile(flags.install, { local: flags.local });
        console.log(`Installed agentcue SKILL.md to ${path}`);
      } else {
        process.stdout.write(AGENTCUE_SKILL_MD);
      }
      return;
    }

    case "init":
    case "setup": {
      console.log(renderMcpSetupGuide(flags.port));
      if (flags.install) {
        const path = installSkillFile(flags.install, { local: flags.local });
        console.log(`Installed agentcue SKILL.md to ${path}`);
      }
      return;
    }
  }
}

main().catch((err) => {
  console.error(
    `[agentcue] ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
});
