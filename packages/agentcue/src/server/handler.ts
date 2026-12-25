import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CueStatus, ServerEvent } from "../shared/types.ts";
import { getAgentcueVersion } from "../shared/version.ts";
import { createAgentcueMcpServer } from "./mcp.ts";
import {
  buildCorsHeaders,
  extractRequestToken,
  isAllowedHost,
  isAllowedOrigin,
  parseRequestUrl,
  readJsonBody,
  sendJson,
  validateCuePayload,
  verifyToken,
} from "./security.ts";
import {
  CueNotFoundError,
  StoreLimitError,
  type CueStore,
} from "./store.ts";

export {
  buildCorsHeaders,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackHost,
  MAX_PINS,
  parseRequestUrl,
  sendJson,
  validateCuePayload,
} from "./security.ts";

export function resolveClientBundlePath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "client.js"),
    join(here, "..", "dist", "client.js"),
    join(here, "..", "..", "dist", "client.js"),
  ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

export type NextFunction = (err?: unknown) => void;

export interface BridgeHandlerOptions {
  store: CueStore;
  basePath?: string;
  clientOrigin: string | (() => string);
  projectRoot?: string;
  clientScript?: string;
  clientBundlePath?: string;
  token?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  port?: number;
}

export interface BridgeHandler {
  middleware: (
    req: IncomingMessage,
    res: ServerResponse,
    next?: NextFunction
  ) => void;
  dispose: () => void;
}

function parsePinIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return ids.length > 0 ? ids : undefined;
}

export function createBridgeHandler(
  options: BridgeHandlerOptions
): BridgeHandler {
  const prefix = (options.basePath || "").replace(/\/+$/, "");
  const bundlePath = options.clientBundlePath ?? resolveClientBundlePath();
  const activeCleanups = new Set<() => void>();
  const resolveExpectedToken = () => {
    if (options.token !== undefined) {
      return options.token.trim() || undefined;
    }
    return process.env.AGENTCUE_TOKEN?.trim() || undefined;
  };

  async function handleCuePost(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>
  ) {
    try {
      const rawBody = await readJsonBody(req);
      const payload = validateCuePayload(rawBody);
      if (!payload.projectRoot && options.projectRoot) {
        payload.projectRoot = options.projectRoot;
      }
      const cue = options.store.createCue(payload);
      sendJson(
        res,
        201,
        {
          ok: true,
          cueId: cue.id,
          cue,
        },
        corsHeaders
      );
    } catch (err) {
      const status = err instanceof StoreLimitError ? 429 : 400;
      sendJson(
        res,
        status,
        {
          ok: false,
          error: err instanceof Error ? err.message : "Bad request",
        },
        corsHeaders
      );
    }
  }

  async function handleCueAction(
    cueId: string,
    action: "ack" | "resolve" | "dismiss",
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>
  ) {
    try {
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const pinIds = parsePinIds(body?.pinIds);
      let cue;
      if (action === "ack") {
        cue = options.store.ackCue(cueId, pinIds);
      } else if (action === "resolve") {
        const summary =
          typeof body?.summary === "string" ? body.summary : undefined;
        cue = options.store.resolveCue(cueId, { pinIds, summary });
      } else {
        const reason =
          typeof body?.reason === "string" ? body.reason : undefined;
        cue = options.store.dismissCue(cueId, { pinIds, reason });
      }
      sendJson(res, 200, { ok: true, cue }, corsHeaders);
    } catch (err) {
      const status = err instanceof CueNotFoundError ? 404 : 400;
      sendJson(
        res,
        status,
        {
          ok: false,
          error: err instanceof Error ? err.message : "Bad request",
        },
        corsHeaders
      );
    }
  }

  async function handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>
  ) {
    for (const [k, v] of Object.entries(corsHeaders)) {
      res.setHeader(k, v);
    }
    const mcpServer = createAgentcueMcpServer(options.store);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const cleanup = () => {
      void transport.close();
      void mcpServer.close();
    };
    res.on("close", cleanup);
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          {
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : "Internal MCP error",
            },
            id: null,
          },
          corsHeaders
        );
      }
    }
  }

  function middleware(
    req: IncomingMessage,
    res: ServerResponse,
    next?: NextFunction
  ) {
    const method = req.method || "GET";
    const urlObj = parseRequestUrl(req);
    if (!urlObj) {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }
    const pathname = urlObj.pathname;

    let subPath = pathname;
    if (prefix) {
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
        next?.();
        return;
      }
      subPath = pathname.slice(prefix.length) || "/";
    }

    if (!isAllowedHost(req.headers.host, options.allowedHosts)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }

    const rawOrigin = req.headers.origin;
    const originHeader = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (
      originHeader !== undefined &&
      !isAllowedOrigin(
        originHeader,
        options.allowedOrigins,
        options.allowedHosts
      )
    ) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }

    const corsHeaders = buildCorsHeaders(originHeader);

    if (method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const expectedToken = resolveExpectedToken();

    if (method === "GET" && subPath === "/client.js") {
      const origin =
        typeof options.clientOrigin === "function"
          ? options.clientOrigin()
          : options.clientOrigin;
      const scriptBody =
        options.clientScript ??
        (existsSync(bundlePath)
          ? readFileSync(bundlePath, "utf-8")
          : "console.error('[agentcue] dist/client.js not built yet.');");
      const rootLine = options.projectRoot
        ? `window.__AGENTCUE_PROJECT_ROOT__=${JSON.stringify(options.projectRoot)};\n`
        : "";
      const injected = `window.__AGENTCUE_ORIGIN__=${JSON.stringify(origin)};\n${rootLine}${scriptBody}`;
      res.writeHead(200, {
        ...corsHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(injected);
      return;
    }

    if (method === "GET" && subPath === "/api/health") {
      const state = options.store.getState();
      sendJson(
        res,
        200,
        {
          ok: true,
          service: "agentcue",
          version: state.version || getAgentcueVersion(),
          port: options.port ?? state.port,
          pid: process.pid,
        },
        corsHeaders
      );
      return;
    }

    const isProtectedRoute =
      subPath.startsWith("/api/") || subPath === "/mcp";

    if (isProtectedRoute && expectedToken) {
      const providedToken = extractRequestToken(req, urlObj);
      if (!verifyToken(providedToken, expectedToken)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" }, corsHeaders);
        return;
      }
    }

    if (subPath === "/mcp") {
      void handleMcpRequest(req, res, corsHeaders);
      return;
    }

    if (method === "GET" && subPath === "/api/state") {
      const origin = urlObj.searchParams.get("origin") || undefined;
      const projectRoot = urlObj.searchParams.get("projectRoot") || undefined;
      const channel = urlObj.searchParams.get("channel") || undefined;
      sendJson(
        res,
        200,
        options.store.getState({ origin, projectRoot, channel }),
        corsHeaders
      );
      return;
    }

    if (method === "GET" && subPath === "/api/sessions") {
      sendJson(
        res,
        200,
        { sessions: options.store.listSessions() },
        corsHeaders
      );
      return;
    }

    if (method === "GET" && subPath === "/api/watchers") {
      sendJson(
        res,
        200,
        { watchers: options.store.listWatchers() },
        corsHeaders
      );
      return;
    }

    if (method === "GET" && subPath === "/api/events") {
      res.writeHead(200, {
        ...corsHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        ...(req.httpVersionMajor >= 2 ? {} : { Connection: "keep-alive" }),
      });
      res.flushHeaders?.();

      const writeEvent = (evt: ServerEvent) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(evt)}\n\n`);
        }
      };
      writeEvent({ type: "state", state: options.store.getState() });
      const unsubscribe = options.store.subscribe(writeEvent);
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(": ping\n\n");
        }
      }, 15_000);
      heartbeat.unref?.();

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        activeCleanups.delete(forceClose);
      };
      const forceClose = () => {
        cleanup();
        if (!res.writableEnded) {
          res.end();
        }
      };

      activeCleanups.add(forceClose);
      req.on("close", cleanup);
      return;
    }

    if (method === "GET" && subPath === "/api/cues") {
      const rawStatus = urlObj.searchParams.get("status") || "all";
      const validStatuses = new Set([
        "all",
        "open",
        "pending",
        "acknowledged",
        "resolved",
        "dismissed",
      ]);
      const status = (
        validStatuses.has(rawStatus) ? rawStatus : "all"
      ) as CueStatus | "open" | "all";
      const cues = options.store.listCues({
        status,
        origin: urlObj.searchParams.get("origin") || undefined,
        projectRoot: urlObj.searchParams.get("projectRoot") || undefined,
        sessionId: urlObj.searchParams.get("sessionId") || undefined,
        channel: urlObj.searchParams.get("channel") || undefined,
      });
      sendJson(res, 200, { cues }, corsHeaders);
      return;
    }

    if (method === "GET" && subPath === "/api/cues/watch") {
      const controller = new AbortController();
      const onClose = () => controller.abort();
      req.on("close", onClose);
      const timeoutParam = Number(urlObj.searchParams.get("timeout") || "30000");
      const includeExisting =
        urlObj.searchParams.get("includeExisting") !== "false";

      const explicitChannelParam = urlObj.searchParams.get("explicitChannel");
      const claimParam = urlObj.searchParams.get("claim");

      void options.store
        .watchCues({
          origin: urlObj.searchParams.get("origin") || undefined,
          projectRoot: urlObj.searchParams.get("projectRoot") || undefined,
          sessionId: urlObj.searchParams.get("sessionId") || undefined,
          channel: urlObj.searchParams.get("channel") || undefined,
          watcherId: urlObj.searchParams.get("watcherId") || undefined,
          watcherProjectRoot:
            urlObj.searchParams.get("watcherProjectRoot") || undefined,
          explicitChannel:
            explicitChannelParam === "true"
              ? true
              : explicitChannelParam === "false"
                ? false
                : undefined,
          claim: claimParam === "false" ? false : undefined,
          timeoutMs: Number.isFinite(timeoutParam) ? timeoutParam : 30_000,
          includeExisting,
          signal: controller.signal,
        })
        .then((cues) => {
          req.off("close", onClose);
          if (!res.writableEnded) {
            sendJson(res, 200, { cues, timedOut: cues.length === 0 }, corsHeaders);
          }
        });
      return;
    }

    if (method === "POST" && (subPath === "/api/cues" || subPath === "/api/cue")) {
      void handleCuePost(req, res, corsHeaders);
      return;
    }

    if (method === "POST" && subPath === "/api/cues/clear") {
      void readJsonBody(req)
        .then((raw) => {
          const body = (raw || {}) as Record<string, unknown>;
          const removed = options.store.clearCues({
            origin: typeof body.origin === "string" ? body.origin : undefined,
            projectRoot:
              typeof body.projectRoot === "string"
                ? body.projectRoot
                : undefined,
            channel:
              typeof body.channel === "string" ? body.channel : undefined,
            onlyCompleted: body.onlyCompleted !== false,
          });
          sendJson(res, 200, { ok: true, removed }, corsHeaders);
        })
        .catch((err) => {
          sendJson(
            res,
            400,
            {
              ok: false,
              error: err instanceof Error ? err.message : "Bad request",
            },
            corsHeaders
          );
        });
      return;
    }

    const cueActionMatch = subPath.match(
      /^\/api\/cues\/([^/]+)\/(ack|resolve|dismiss)$/
    );
    if (method === "POST" && cueActionMatch) {
      const cueId = decodeURIComponent(cueActionMatch[1]);
      const action = cueActionMatch[2] as "ack" | "resolve" | "dismiss";
      void handleCueAction(cueId, action, req, res, corsHeaders);
      return;
    }

    const cueIdMatch = subPath.match(/^\/api\/cues\/([^/]+)$/);
    if (cueIdMatch) {
      const cueId = decodeURIComponent(cueIdMatch[1]);
      if (method === "GET") {
        const cue = options.store.getCue(cueId);
        if (!cue) {
          sendJson(res, 404, { ok: false, error: "Cue not found" }, corsHeaders);
          return;
        }
        sendJson(res, 200, { cue }, corsHeaders);
        return;
      }
      if (method === "DELETE") {
        const deleted = options.store.deleteCue(cueId);
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: "Cue not found" }, corsHeaders);
          return;
        }
        sendJson(res, 200, { ok: true, cueId }, corsHeaders);
        return;
      }
    }

    if (prefix) {
      sendJson(res, 404, { error: "Not found" }, corsHeaders);
      return;
    }

    if (next) {
      next();
    } else {
      sendJson(res, 404, { error: "Not found" }, corsHeaders);
    }
  }

  function dispose() {
    for (const closeStream of activeCleanups) {
      closeStream();
    }
    activeCleanups.clear();
  }

  return { middleware, dispose };
}
