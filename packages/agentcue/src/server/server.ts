import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { getAgentcueVersion } from "../shared/version.ts";
import {
  createBridgeHandler,
  isAllowedHost,
  parseRequestUrl,
  resolveClientBundlePath,
  sendJson,
} from "./handler.ts";
import { createCueStore, type CueStore } from "./store.ts";

export interface StartServerOptions {
  port?: number;
  host?: string;
  stateFile?: string | null;
  store?: CueStore;
  clientScript?: string;
  token?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
}

export interface RunningServer {
  server: Server;
  store: CueStore;
  port: number;
  host: string;
  origin: string;
  close: () => Promise<void>;
}

function renderDaemonIndexPage(origin: string, store: CueStore): string {
  const state = store.getState();
  const scriptTag = `<script src="${origin}/client.js"></script>`;
  const bookmarklet = `javascript:(()=>{if(window.__agentcue?.toggle){window.__agentcue.toggle();return;}const s=document.createElement('script');s.src='${origin}/client.js';document.head.appendChild(s);})();`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>agentcue daemon</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0c0d10; color: #eef0f4; margin: 0; padding: 40px 24px; line-height: 1.55; }
    main { max-width: 720px; margin: 0 auto; }
    h1 { font-size: 22px; margin: 0 0 8px; display: flex; align-items: center; gap: 10px; }
    .pill { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #1e293b; color: #7dd3fc; font-weight: 600; }
    .card { background: #14161c; border: 1px solid #262a34; border-radius: 12px; padding: 18px 20px; margin-top: 16px; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    pre { background: #0a0b0e; border: 1px solid #222630; padding: 12px; border-radius: 8px; overflow-x: auto; margin: 8px 0 0; }
    .meta { color: #94a3b8; font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <h1>✦ agentcue <span class="pill">v${state.version}</span></h1>
    <p class="meta">Local Cue daemon running at <code>${origin}</code> · Pending: <strong>${state.pendingCount}</strong> · Acknowledged: <strong>${state.acknowledgedCount}</strong> · Sessions: <strong>${state.sessions.length}</strong></p>

    <div class="card">
      <strong>MCP Endpoints</strong>
      <pre>stdio:           npx agentcue mcp
Streamable HTTP: ${origin}/mcp</pre>
    </div>

    <div class="card">
      <strong>Option 1 — Script tag</strong>
      <pre>${scriptTag.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
    </div>

    <div class="card">
      <strong>Option 2 — Bookmarklet</strong>
      <pre>${bookmarklet}</pre>
    </div>
  </main>
</body>
</html>`;
}

export async function startServer(
  options: StartServerOptions = {}
): Promise<RunningServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4318;
  const store =
    options.store ??
    createCueStore({
      stateFile: options.stateFile,
      version: getAgentcueVersion(),
      port: requestedPort,
    });

  let actualPort = requestedPort;
  const getOrigin = () => `http://${host}:${actualPort}`;

  const bridge = createBridgeHandler({
    store,
    clientOrigin: getOrigin,
    clientScript: options.clientScript,
    clientBundlePath: resolveClientBundlePath(),
    token: options.token,
    allowedOrigins: options.allowedOrigins,
    allowedHosts: options.allowedHosts,
    port: requestedPort,
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method || "GET";
    const urlObj = parseRequestUrl(req);
    if (!urlObj) {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }
    if (method === "GET" && urlObj.pathname === "/") {
      if (!isAllowedHost(req.headers.host, options.allowedHosts)) {
        sendJson(res, 403, { ok: false, error: "Forbidden host" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(renderDaemonIndexPage(getOrigin(), store));
      return;
    }
    bridge.middleware(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  actualPort = addr.port;
  store.setPort(actualPort);

  return {
    server,
    store,
    port: actualPort,
    host,
    origin: getOrigin(),
    close: async () => {
      bridge.dispose();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}
