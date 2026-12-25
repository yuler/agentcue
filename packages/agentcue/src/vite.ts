import {
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  ensureDaemon,
} from "./server/daemon.ts";
import {
  buildCorsHeaders,
  createBridgeHandler,
  isAllowedHost,
  isAllowedOrigin,
  parseRequestUrl,
  resolveClientBundlePath,
  sendJson,
  type BridgeHandler,
} from "./server/handler.ts";
import { extractRequestToken, verifyToken } from "./server/security.ts";
import type { CueStore } from "./server/store.ts";

export type { CueStore };

export interface AgentcueViteOptions {
  /** Enable or disable the plugin in Vite dev server (default: true). */
  enabled?: boolean;
  /**
   * Workspace directory reported as `projectRoot` for Cues from this Vite app.
   * Relative paths resolve from Vite's `root` (default: Vite's `root`).
   */
  cwd?: string;
  /** Mount path prefix on the Vite dev server (default: "/__agentcue"). */
  basePath?: string;
  /** Shared local daemon host (default: "127.0.0.1"). */
  daemonHost?: string;
  /** Shared local daemon port (default: 4318). */
  daemonPort?: number;
  /** Auto-start the shared local daemon if not running (default: true). */
  autoStartDaemon?: boolean;
  /** Optional in-process CueStore (bypasses daemon proxy; useful for tests). */
  store?: CueStore;
  /** Override bundled client overlay script (useful for testing). */
  clientScript?: string;
  /** Suppress the startup line printed beneath Vite's server URLs. */
  quiet?: boolean;
  /** Optional authentication token required for API requests. */
  token?: string;
  /** Additional allowed CORS origins beyond loopback and browser extensions. */
  allowedOrigins?: string[];
  /** Additional allowed Host header values beyond loopback. */
  allowedHosts?: string[];
}

export interface AgentcueHtmlTagDescriptor {
  tag: string;
  attrs?: Record<string, string | boolean | undefined>;
  children?: string;
  injectTo?: "head" | "body" | "head-prepend" | "body-prepend";
}

export interface ViteResolvedConfigLike {
  readonly root: string;
  readonly base: string;
}

export interface ViteDevServerLike {
  readonly config: {
    readonly root: string;
    readonly base: string;
    readonly logger: {
      info(msg: string): void;
    };
  };
  readonly middlewares: {
    use(
      fn: (
        req: IncomingMessage,
        res: ServerResponse,
        next: () => void
      ) => void
    ): unknown;
  };
  readonly httpServer: {
    once(event: "close", listener: () => void): unknown;
  } | null;
  printUrls?: () => void;
}

export interface AgentcueVitePlugin {
  name: string;
  apply: "serve";
  configResolved(config: ViteResolvedConfigLike): void;
  configureServer(server: ViteDevServerLike): void;
  transformIndexHtml(): AgentcueHtmlTagDescriptor[];
  closeBundle(): void;
}

function normalizeMountPath(viteBase: string, rawBasePath: string): string {
  const cleanMount = `/${rawBasePath.replace(/^\/+|\/+$/g, "")}`;
  const trimmedViteBase = viteBase.trim();
  if (
    !trimmedViteBase ||
    trimmedViteBase === "/" ||
    trimmedViteBase.startsWith(".")
  ) {
    return cleanMount;
  }
  const cleanViteBase = `/${trimmedViteBase.replace(/^\/+|\/+$/g, "")}`;
  if (
    cleanMount === cleanViteBase ||
    cleanMount.startsWith(`${cleanViteBase}/`)
  ) {
    return cleanMount;
  }
  return `${cleanViteBase}${cleanMount}`;
}

function isSameOriginRequest(
  req: IncomingMessage,
  allowedHosts?: string[]
): boolean {
  const host = req.headers.host;
  if (!isAllowedHost(host, allowedHosts)) {
    return false;
  }
  const rawOrigin = req.headers.origin;
  const originHeader = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (originHeader !== undefined) {
    const trimmed = originHeader.trim().replace(/\/+$/, "");
    if (!trimmed || trimmed === "null") return false;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      if (parsed.host.toLowerCase() !== host!.trim().toLowerCase()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const secFetchSite = req.headers["sec-fetch-site"];
  const site = Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite;
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    return false;
  }
  return true;
}

function createDaemonProxyHandler(options: {
  basePath: string;
  daemonHost: string;
  daemonPort: number;
  projectRoot: string;
  clientScript?: string;
  clientBundlePath: string;
  token?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
}): BridgeHandler {
  const prefix = options.basePath.replace(/\/+$/, "");
  const activeProxies = new Set<() => void>();

  const resolveExpectedToken = () =>
    options.token !== undefined
      ? options.token.trim() || undefined
      : process.env.AGENTCUE_TOKEN?.trim() || undefined;

  function middleware(
    req: IncomingMessage,
    res: ServerResponse,
    next?: (err?: unknown) => void
  ) {
    const method = req.method || "GET";
    const urlObj = parseRequestUrl(req);
    if (!urlObj) {
      sendJson(res, 400, { ok: false, error: "Invalid request URL" });
      return;
    }
    const pathname = urlObj.pathname;
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      next?.();
      return;
    }
    const subPath = pathname.slice(prefix.length) || "/";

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

    if (method === "GET" && subPath === "/client.js") {
      const scriptBody =
        options.clientScript ??
        (existsSync(options.clientBundlePath)
          ? readFileSync(options.clientBundlePath, "utf-8")
          : "console.error('[agentcue] dist/client.js not built yet.');");
      const injected = [
        `window.__AGENTCUE_ORIGIN__=${JSON.stringify(prefix)};`,
        `window.__AGENTCUE_PROJECT_ROOT__=${JSON.stringify(options.projectRoot)};`,
        scriptBody,
      ].join("\n");
      res.writeHead(200, {
        ...corsHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(injected);
      return;
    }

    const expectedToken = resolveExpectedToken();
    const isProtected = subPath.startsWith("/api/") || subPath === "/mcp";
    if (isProtected && expectedToken && subPath !== "/api/health") {
      const provided = extractRequestToken(req, urlObj);
      if (!verifyToken(provided, expectedToken)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" }, corsHeaders);
        return;
      }
    }

    const proxyHeaders: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: `${options.daemonHost}:${options.daemonPort}`,
    };
    delete proxyHeaders.origin;
    if (expectedToken && !proxyHeaders["x-agentcue-token"]) {
      proxyHeaders["x-agentcue-token"] = expectedToken;
    }

    const upstream = httpRequest(
      {
        hostname: options.daemonHost,
        port: options.daemonPort,
        method,
        path: `${subPath}${urlObj.search}`,
        headers: proxyHeaders,
      },
      (upstreamRes) => {
        const responseHeaders: Record<string, string | string[] | undefined> = {
          ...upstreamRes.headers,
          ...corsHeaders,
        };
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
        upstreamRes.pipe(res);
      }
    );

    const abortUpstream = () => {
      upstream.destroy();
      activeProxies.delete(abortUpstream);
    };
    activeProxies.add(abortUpstream);

    upstream.on("error", () => {
      activeProxies.delete(abortUpstream);
      if (!res.headersSent) {
        sendJson(
          res,
          503,
          {
            ok: false,
            error: `agentcue daemon unavailable at http://${options.daemonHost}:${options.daemonPort}`,
          },
          corsHeaders
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    res.on("close", () => {
      activeProxies.delete(abortUpstream);
      upstream.destroy();
    });

    req.pipe(upstream);
  }

  function dispose() {
    for (const abort of activeProxies) {
      abort();
    }
    activeProxies.clear();
  }

  return { middleware, dispose };
}

export function agentcue(
  options: AgentcueViteOptions = {}
): AgentcueVitePlugin {
  const enabled = options.enabled ?? true;
  const rawBasePath = options.basePath ?? "/__agentcue";
  const daemonHost = options.daemonHost ?? DEFAULT_DAEMON_HOST;
  const daemonPort = options.daemonPort ?? DEFAULT_DAEMON_PORT;
  let resolvedRoot = process.cwd();
  let mountPath = normalizeMountPath("/", rawBasePath);
  let activeBridge: BridgeHandler | null = null;
  const resolveExpectedToken = () =>
    options.token !== undefined
      ? options.token.trim() || undefined
      : process.env.AGENTCUE_TOKEN?.trim() || undefined;

  return {
    name: "vite-plugin-agentcue",
    apply: "serve",

    configResolved(config) {
      resolvedRoot = config.root;
      mountPath = normalizeMountPath(config.base || "/", rawBasePath);
    },

    configureServer(server) {
      if (!enabled) return;

      const root = server.config?.root || resolvedRoot;
      const base = server.config?.base || "/";
      mountPath = normalizeMountPath(base, rawBasePath);
      const cwd = options.cwd ? resolve(root, options.cwd) : resolve(root);

      activeBridge?.dispose();

      let bridge: BridgeHandler;
      if (options.store) {
        bridge = createBridgeHandler({
          store: options.store,
          basePath: mountPath,
          clientOrigin: mountPath,
          projectRoot: cwd,
          clientScript: options.clientScript,
          clientBundlePath: resolveClientBundlePath(),
          token: options.token,
          allowedOrigins: options.allowedOrigins,
          allowedHosts: options.allowedHosts,
          port: daemonPort,
        });
      } else {
        if (options.autoStartDaemon !== false) {
          void ensureDaemon({
            host: daemonHost,
            port: daemonPort,
            token: resolveExpectedToken(),
          }).catch(() => {
            // Daemon may be started manually later; proxy returns 503 until available
          });
        }
        bridge = createDaemonProxyHandler({
          basePath: mountPath,
          daemonHost,
          daemonPort,
          projectRoot: cwd,
          clientScript: options.clientScript,
          clientBundlePath: resolveClientBundlePath(),
          token: options.token,
          allowedOrigins: options.allowedOrigins,
          allowedHosts: options.allowedHosts,
        });
      }
      activeBridge = bridge;

      server.middlewares.use((req, res, next) => {
        const expectedToken = resolveExpectedToken();
        if (expectedToken) {
          const rawOrigin = req.headers.origin;
          const originHeader = Array.isArray(rawOrigin)
            ? rawOrigin[0]
            : rawOrigin;
          if (!isSameOriginRequest(req, options.allowedHosts)) {
            const rawUrl = req.url || "/";
            const isBridgeSubPath =
              rawUrl === mountPath ||
              rawUrl.startsWith(`${mountPath}/`) ||
              rawUrl.startsWith(`${mountPath}?`);
            if (!isBridgeSubPath && originHeader !== undefined) {
              res.removeHeader?.("Access-Control-Allow-Origin");
              res.removeHeader?.("Access-Control-Allow-Credentials");
              sendJson(res, 403, {
                ok: false,
                error: "Forbidden cross-origin request in token mode",
              });
              return;
            }
          }
        }
        bridge.middleware(req, res, next);
      });

      server.httpServer?.once("close", () => {
        bridge.dispose();
        if (activeBridge === bridge) activeBridge = null;
      });

      if (!options.quiet && typeof server.printUrls === "function") {
        const originalPrintUrls = server.printUrls.bind(server);
        server.printUrls = () => {
          originalPrintUrls();
          const expectedToken = resolveExpectedToken();
          const tokenNote = expectedToken
            ? ` · token: \x1b[33m?agentcue_token=${expectedToken}\x1b[0m`
            : "";
          server.config.logger.info(
            `  \x1b[36m➜\x1b[0m  \x1b[1magentcue\x1b[0m: press \x1b[1mCmd/Ctrl + Shift + F\x1b[0m · daemon \x1b[36mhttp://${daemonHost}:${daemonPort}\x1b[0m · MCP \x1b[36m/mcp\x1b[0m${tokenNote}`
          );
        };
      }
    },

    transformIndexHtml() {
      if (!enabled) return [];
      return [
        {
          tag: "script",
          attrs: {
            src: `${mountPath}/client.js`,
            defer: true,
          },
          injectTo: "body",
        },
      ];
    },

    closeBundle() {
      activeBridge?.dispose();
      activeBridge = null;
    },
  };
}

export default agentcue;
