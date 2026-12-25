import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatCuePrompt } from "../shared/prompt.ts";
import type { ActiveWatcher, CueSession, StoredCue } from "../shared/types.ts";
import { getAgentcueVersion } from "../shared/version.ts";
import type { CueBackend } from "./store.ts";

function formatCueSummaryLine(cue: StoredCue): string {
  const notes = cue.pins
    .map((p) => `#${p.index}[${p.status}] ${p.note}`)
    .join(" | ");
  const channel = cue.channel ? ` · channel=${cue.channel}` : "";
  const project = cue.projectRoot ? ` · project=${cue.projectRoot}` : "";
  return `- ${cue.id} [${cue.status}] ${cue.pageOrigin}${channel}${project} (${cue.pins.length} pins): ${notes}`;
}

function formatSessionLine(s: CueSession): string {
  const channel = s.channel ? ` · channel=${s.channel}` : "";
  const project = s.projectRoot ? ` · project=${s.projectRoot}` : "";
  return `- ${s.id}: ${s.pageOrigin}${channel}${project} (pending=${s.pendingCount}, acknowledged=${s.acknowledgedCount}, total=${s.totalCues})`;
}

function formatWatcherLine(w: ActiveWatcher): string {
  const origin = w.origin ? ` · origin=${w.origin}` : "";
  const project = w.projectRoot ? ` · project=${w.projectRoot}` : "";
  return `- ${w.label} (channel=${w.channel}${origin}${project})`;
}

export function createAgentcueMcpServer(backend: CueBackend): McpServer {
  const server = new McpServer(
    {
      name: "agentcue",
      version: getAgentcueVersion(),
    },
    {
      instructions: [
        "agentcue receives visual UI edit Cues (batches of DOM Pins with notes) from the user's browser.",
        "Typical workflow:",
        "1. Call list_cues (or watch_cues to wait for new browser submissions).",
        "2. Call get_cue to inspect full DOM selectors, styles, and source hints, and call ack_cue when you start working on a Cue.",
        "3. Apply the requested edits to the workspace source files.",
        "4. Call resolve_cue (with a short summary) or dismiss_cue (with a reason) for the Cue or specific pinIds so the browser updates live.",
      ].join("\n"),
    }
  );

  server.registerTool(
    "list_sessions",
    {
      description:
        "List active browser page origins / project sessions currently tracked by the local agentcue daemon.",
      inputSchema: {},
    },
    async () => {
      const sessions = await backend.listSessions();
      const text =
        sessions.length === 0
          ? "No active agentcue sessions."
          : sessions.map(formatSessionLine).join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { sessions },
      };
    }
  );

  server.registerTool(
    "list_watchers",
    {
      description:
        "List currently online agent watchers and their channels registered with the local agentcue daemon.",
      inputSchema: {},
    },
    async () => {
      const watchers = await backend.listWatchers();
      const text =
        watchers.length === 0
          ? "No active agentcue watchers."
          : watchers.map(formatWatcherLine).join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { watchers },
      };
    }
  );

  server.registerTool(
    "list_cues",
    {
      description:
        "List Cues submitted from the browser. Defaults to open (pending + acknowledged) Cues. Filter by status, channel, origin, projectRoot, or sessionId.",
      inputSchema: {
        status: z
          .enum(["open", "pending", "acknowledged", "resolved", "dismissed", "all"])
          .optional()
          .describe("Filter by Cue status (default: 'open')."),
        channel: z
          .string()
          .optional()
          .describe("Filter by target channel name (e.g. 'shop-web')."),
        origin: z
          .string()
          .optional()
          .describe("Filter by browser page origin (e.g. http://localhost:5173)."),
        projectRoot: z
          .string()
          .optional()
          .describe("Filter by project root path reported by the Vite plugin."),
        sessionId: z
          .string()
          .optional()
          .describe("Filter by session ID returned by list_sessions."),
      },
    },
    async ({ status, channel, origin, projectRoot, sessionId }) => {
      const cues = await backend.listCues({
        status: status ?? "open",
        channel,
        origin,
        projectRoot,
        sessionId,
      });
      const sessions = await backend.listSessions();
      const activeSessions = sessions.filter(
        (s) => s.pendingCount > 0 || s.acknowledgedCount > 0
      );
      let text: string;
      if (cues.length === 0) {
        text = "No matching Cues found.";
      } else {
        const header =
          !channel && !origin && !projectRoot && !sessionId && activeSessions.length > 1
            ? `Multiple active projects/origins detected (${activeSessions.length}). Filter by channel, origin, projectRoot, or sessionId if needed:\n${activeSessions.map(formatSessionLine).join("\n")}\n\nCues:\n`
            : "";
        text = header + cues.map(formatCueSummaryLine).join("\n");
      }
      return {
        content: [{ type: "text", text }],
        structuredContent: { cues, activeSessions },
      };
    }
  );

  server.registerTool(
    "get_cue",
    {
      description:
        "Get full details and structured DOM/source context for a single Cue by ID.",
      inputSchema: {
        cueId: z.string().describe("The Cue ID to inspect."),
      },
    },
    async ({ cueId }) => {
      const cue = await backend.getCue(cueId);
      if (!cue) {
        return {
          isError: true,
          content: [{ type: "text", text: `Cue "${cueId}" not found.` }],
        };
      }
      return {
        content: [{ type: "text", text: formatCuePrompt(cue) }],
        structuredContent: { cue },
      };
    }
  );

  server.registerTool(
    "watch_cues",
    {
      description:
        "Wait (long-poll) for new pending Cues submitted from the browser. Returns immediately if matching pending Cues already exist (unless includeExisting is false).",
      inputSchema: {
        channel: z
          .string()
          .optional()
          .describe("Optional target channel name to isolate this watcher."),
        origin: z.string().optional().describe("Optional page origin filter."),
        projectRoot: z
          .string()
          .optional()
          .describe("Optional project root path filter."),
        sessionId: z.string().optional().describe("Optional session ID filter."),
        timeoutMs: z
          .number()
          .int()
          .min(100)
          .max(300_000)
          .optional()
          .describe("Max wait duration in milliseconds (default: 30000)."),
        includeExisting: z
          .boolean()
          .optional()
          .describe("Return already-pending Cues immediately (default: true)."),
      },
    },
    async ({ channel, origin, projectRoot, sessionId, timeoutMs, includeExisting }) => {
      const cues = await backend.watchCues({
        channel,
        origin,
        projectRoot,
        sessionId,
        explicitChannel: Boolean(channel),
        timeoutMs,
        includeExisting,
      });
      if (cues.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No new pending Cues arrived before timeout.",
            },
          ],
          structuredContent: { cues: [], timedOut: true },
        };
      }
      const text = cues.map((c) => formatCuePrompt(c)).join("\n---\n\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { cues, timedOut: false },
      };
    }
  );

  server.registerTool(
    "ack_cue",
    {
      description:
        "Acknowledge a Cue (or specific pinIds) to notify the browser that you are working on it.",
      inputSchema: {
        cueId: z.string().describe("The Cue ID to acknowledge."),
        pinIds: z
          .array(z.string())
          .optional()
          .describe("Optional subset of Pin IDs to acknowledge (defaults to all)."),
      },
    },
    async ({ cueId, pinIds }) => {
      try {
        const cue = await backend.ackCue(cueId, pinIds);
        return {
          content: [
            {
              type: "text",
              text: `Acknowledged Cue ${cue.id} (status: ${cue.status}).`,
            },
          ],
          structuredContent: { cue },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "resolve_cue",
    {
      description:
        "Mark a Cue (or specific pinIds) as resolved after applying the code edits, updating the browser overlay live.",
      inputSchema: {
        cueId: z.string().describe("The Cue ID to resolve."),
        pinIds: z
          .array(z.string())
          .optional()
          .describe("Optional subset of Pin IDs to resolve (defaults to all)."),
        summary: z
          .string()
          .optional()
          .describe("Short summary of what was changed."),
      },
    },
    async ({ cueId, pinIds, summary }) => {
      try {
        const cue = await backend.resolveCue(cueId, { pinIds, summary });
        return {
          content: [
            {
              type: "text",
              text: `Resolved Cue ${cue.id} (status: ${cue.status})${summary ? `: ${summary}` : ""}.`,
            },
          ],
          structuredContent: { cue },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "dismiss_cue",
    {
      description:
        "Dismiss a Cue (or specific pinIds) with an explanation if it cannot or should not be applied.",
      inputSchema: {
        cueId: z.string().describe("The Cue ID to dismiss."),
        pinIds: z
          .array(z.string())
          .optional()
          .describe("Optional subset of Pin IDs to dismiss (defaults to all)."),
        reason: z
          .string()
          .optional()
          .describe("Explanation shown to the user in the browser."),
      },
    },
    async ({ cueId, pinIds, reason }) => {
      try {
        const cue = await backend.dismissCue(cueId, { pinIds, reason });
        return {
          content: [
            {
              type: "text",
              text: `Dismissed Cue ${cue.id} (status: ${cue.status})${reason ? `: ${reason}` : ""}.`,
            },
          ],
          structuredContent: { cue },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    }
  );

  return server;
}
