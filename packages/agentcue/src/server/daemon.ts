import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActiveWatcher,
  CueSession,
  DaemonHealth,
  DaemonState,
  StoredCue,
} from "../shared/types.ts";
import {
  DEFAULT_AGENTCUE_DIR,
  type CueBackend,
  type CueFilter,
  type WatchCuesOptions,
} from "./store.ts";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 4318;
export const DEFAULT_DAEMON_META_FILE = join(
  DEFAULT_AGENTCUE_DIR,
  "server.json"
);

export interface DaemonMeta {
  pid: number;
  host: string;
  port: number;
  origin: string;
  version: string;
  startedAt: number;
}

export function readDaemonMeta(
  metaFile = DEFAULT_DAEMON_META_FILE
): DaemonMeta | null {
  if (!existsSync(metaFile)) return null;
  try {
    const raw = readFileSync(metaFile, "utf-8");
    const parsed = JSON.parse(raw) as Partial<DaemonMeta>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.port === "number" &&
      typeof parsed.origin === "string"
    ) {
      return parsed as DaemonMeta;
    }
  } catch {
    // Ignore malformed metadata
  }
  return null;
}

export function writeDaemonMeta(
  meta: DaemonMeta,
  metaFile = DEFAULT_DAEMON_META_FILE
): void {
  try {
    mkdirSync(dirname(metaFile), { recursive: true });
    writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
  } catch {
    // Best-effort metadata write
  }
}

export function clearDaemonMeta(
  expectedPid?: number,
  metaFile = DEFAULT_DAEMON_META_FILE
): void {
  if (!existsSync(metaFile)) return;
  if (expectedPid !== undefined) {
    const existing = readDaemonMeta(metaFile);
    if (existing && existing.pid !== expectedPid) return;
  }
  try {
    unlinkSync(metaFile);
  } catch {
    // Ignore unlink races
  }
}

function buildAuthHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token?.trim()) {
    headers["X-Agentcue-Token"] = token.trim();
  }
  return headers;
}

export async function probeDaemon(
  origin: string,
  token?: string,
  timeoutMs = 800
): Promise<DaemonHealth | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${origin.replace(/\/+$/, "")}/api/health`, {
      headers: buildAuthHeaders(token),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<DaemonHealth>;
    if (data && data.ok === true && data.service === "agentcue") {
      return data as DaemonHealth;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveCliEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "cli.js"),
    join(here, "..", "dist", "cli.js"),
    join(here, "..", "..", "dist", "cli.js"),
    join(here, "..", "cli.ts"),
  ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

export interface EnsureDaemonOptions {
  host?: string;
  port?: number;
  token?: string;
  stateFile?: string;
  cliEntryPath?: string;
  waitMs?: number;
}

export interface EnsureDaemonResult {
  origin: string;
  host: string;
  port: number;
  health: DaemonHealth;
  started: boolean;
}

export async function ensureDaemon(
  options: EnsureDaemonOptions = {}
): Promise<EnsureDaemonResult> {
  const host = options.host ?? DEFAULT_DAEMON_HOST;
  const port = options.port ?? DEFAULT_DAEMON_PORT;
  const origin = `http://${host}:${port}`;

  const existing = await probeDaemon(origin, options.token);
  if (existing) {
    return { origin, host, port, health: existing, started: false };
  }

  const entry = options.cliEntryPath ?? resolveCliEntryPath();
  const args = [entry, "serve", "--daemon", "--host", host, "--port", String(port)];
  if (options.stateFile) {
    args.push("--state-file", options.stateFile);
  }
  const env = { ...process.env };
  if (options.token) {
    env.AGENTCUE_TOKEN = options.token;
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();

  const deadline = Date.now() + (options.waitMs ?? 4_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const health = await probeDaemon(origin, options.token, 500);
    if (health) {
      return { origin, host, port, health, started: true };
    }
  }

  throw new Error(
    `Timed out waiting for agentcue daemon at ${origin}. Run "agentcue serve" to inspect logs.`
  );
}

export async function stopDaemon(options?: {
  host?: string;
  port?: number;
  token?: string;
  metaFile?: string;
}): Promise<{ stopped: boolean; pid?: number }> {
  const host = options?.host ?? DEFAULT_DAEMON_HOST;
  const port = options?.port ?? DEFAULT_DAEMON_PORT;
  const origin = `http://${host}:${port}`;
  const health = await probeDaemon(origin, options?.token, 800);
  const meta = readDaemonMeta(options?.metaFile);
  const pid = health?.pid ?? meta?.pid;

  if (!pid) {
    clearDaemonMeta(undefined, options?.metaFile);
    return { stopped: false };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    clearDaemonMeta(pid, options?.metaFile);
    return { stopped: false, pid };
  }

  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const stillUp = await probeDaemon(origin, options?.token, 400);
    if (!stillUp) {
      clearDaemonMeta(pid, options?.metaFile);
      return { stopped: true, pid };
    }
  }

  clearDaemonMeta(pid, options?.metaFile);
  return { stopped: true, pid };
}

export interface DaemonClient extends CueBackend {
  origin: string;
  health(): Promise<DaemonHealth | null>;
  getState(filter?: {
    origin?: string;
    projectRoot?: string;
    channel?: string;
  }): Promise<DaemonState>;
  clearCues(opts?: {
    origin?: string;
    projectRoot?: string;
    channel?: string;
    onlyCompleted?: boolean;
  }): Promise<number>;
}

export function createDaemonClient(
  origin: string,
  token?: string
): DaemonClient {
  const base = origin.replace(/\/+$/, "");

  async function requestJson<T>(
    path: string,
    init?: RequestInit
  ): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...buildAuthHeaders(token),
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        typeof data.error === "string"
          ? data.error
          : `Daemon HTTP ${res.status}`
      );
    }
    return data as T;
  }

  return {
    origin: base,
    health: () => probeDaemon(base, token),
    getState: (filter) => {
      const params = new URLSearchParams();
      if (filter?.origin) params.set("origin", filter.origin);
      if (filter?.projectRoot) params.set("projectRoot", filter.projectRoot);
      if (filter?.channel) params.set("channel", filter.channel);
      const qs = params.toString();
      return requestJson<DaemonState>(`/api/state${qs ? `?${qs}` : ""}`);
    },
    listSessions: async (): Promise<CueSession[]> => {
      const data = await requestJson<{ sessions: CueSession[] }>("/api/sessions");
      return data.sessions;
    },
    listWatchers: async (): Promise<ActiveWatcher[]> => {
      const data = await requestJson<{ watchers: ActiveWatcher[] }>("/api/watchers");
      return data.watchers ?? [];
    },
    listCues: async (filter?: CueFilter): Promise<StoredCue[]> => {
      const params = new URLSearchParams();
      if (filter?.status) params.set("status", filter.status);
      if (filter?.origin) params.set("origin", filter.origin);
      if (filter?.projectRoot) params.set("projectRoot", filter.projectRoot);
      if (filter?.sessionId) params.set("sessionId", filter.sessionId);
      if (filter?.channel) params.set("channel", filter.channel);
      const qs = params.toString();
      const data = await requestJson<{ cues: StoredCue[] }>(
        `/api/cues${qs ? `?${qs}` : ""}`
      );
      return data.cues;
    },
    getCue: async (cueId: string): Promise<StoredCue | undefined> => {
      try {
        const data = await requestJson<{ cue: StoredCue }>(
          `/api/cues/${encodeURIComponent(cueId)}`
        );
        return data.cue;
      } catch (err) {
        if (err instanceof Error && /not found/i.test(err.message)) {
          return undefined;
        }
        throw err;
      }
    },
    watchCues: async (opts?: WatchCuesOptions): Promise<StoredCue[]> => {
      const params = new URLSearchParams();
      if (opts?.origin) params.set("origin", opts.origin);
      if (opts?.projectRoot) params.set("projectRoot", opts.projectRoot);
      if (opts?.sessionId) params.set("sessionId", opts.sessionId);
      if (opts?.channel) params.set("channel", opts.channel);
      if (opts?.watcherId) params.set("watcherId", opts.watcherId);
      if (opts?.watcherProjectRoot) {
        params.set("watcherProjectRoot", opts.watcherProjectRoot);
      }
      if (opts?.explicitChannel !== undefined) {
        params.set("explicitChannel", String(opts.explicitChannel));
      }
      if (opts?.claim === false) {
        params.set("claim", "false");
      }
      if (opts?.timeoutMs !== undefined) {
        params.set("timeout", String(opts.timeoutMs));
      }
      if (opts?.includeExisting === false) {
        params.set("includeExisting", "false");
      }
      const qs = params.toString();
      const data = await requestJson<{ cues: StoredCue[] }>(
        `/api/cues/watch${qs ? `?${qs}` : ""}`,
        { signal: opts?.signal }
      );
      return data.cues;
    },
    ackCue: async (cueId: string, pinIds?: string[]): Promise<StoredCue> => {
      const data = await requestJson<{ cue: StoredCue }>(
        `/api/cues/${encodeURIComponent(cueId)}/ack`,
        {
          method: "POST",
          body: JSON.stringify({ pinIds }),
        }
      );
      return data.cue;
    },
    resolveCue: async (
      cueId: string,
      opts?: { pinIds?: string[]; summary?: string }
    ): Promise<StoredCue> => {
      const data = await requestJson<{ cue: StoredCue }>(
        `/api/cues/${encodeURIComponent(cueId)}/resolve`,
        {
          method: "POST",
          body: JSON.stringify({
            pinIds: opts?.pinIds,
            summary: opts?.summary,
          }),
        }
      );
      return data.cue;
    },
    dismissCue: async (
      cueId: string,
      opts?: { pinIds?: string[]; reason?: string }
    ): Promise<StoredCue> => {
      const data = await requestJson<{ cue: StoredCue }>(
        `/api/cues/${encodeURIComponent(cueId)}/dismiss`,
        {
          method: "POST",
          body: JSON.stringify({
            pinIds: opts?.pinIds,
            reason: opts?.reason,
          }),
        }
      );
      return data.cue;
    },
    clearCues: async (opts): Promise<number> => {
      const data = await requestJson<{ removed: number }>("/api/cues/clear", {
        method: "POST",
        body: JSON.stringify(opts ?? { onlyCompleted: true }),
      });
      return data.removed;
    },
  };
}

export interface WatchUntilCuesOptions extends WatchCuesOptions {
  /** Max duration per long-poll request when waiting indefinitely (default 25_000ms). */
  chunkTimeoutMs?: number;
  /** Retry delay after transient network errors while waiting indefinitely (default 1_000ms). */
  retryDelayMs?: number;
  /** Optional hook to revive the daemon on transient connection errors. */
  onReconnect?: () => Promise<void>;
}

/**
 * Wait for new pending Cues from a CueBackend.
 * When `timeoutMs` is `0`, loops bounded long-poll requests until at least one
 * Cue arrives or `signal` is aborted (avoiding HTTP client header timeouts).
 */
export async function watchUntilCues(
  client: Pick<CueBackend, "watchCues">,
  opts: WatchUntilCuesOptions = {}
): Promise<StoredCue[]> {
  const watcherId =
    opts.watcherId ??
    (opts.channel
      ? `w_${randomUUID().replace(/-/g, "").slice(0, 10)}`
      : undefined);

  const timeoutMs = opts.timeoutMs ?? 30_000;
  if (timeoutMs > 0) {
    return client.watchCues({ ...opts, watcherId });
  }

  const chunkTimeoutMs = opts.chunkTimeoutMs ?? 25_000;
  const retryDelayMs = opts.retryDelayMs ?? 1_000;

  while (!opts.signal?.aborted) {
    try {
      const cues = await client.watchCues({
        origin: opts.origin,
        projectRoot: opts.projectRoot,
        sessionId: opts.sessionId,
        channel: opts.channel,
        watcherId,
        watcherProjectRoot: opts.watcherProjectRoot,
        explicitChannel: opts.explicitChannel,
        claim: opts.claim,
        includeExisting: opts.includeExisting,
        timeoutMs: chunkTimeoutMs,
        signal: opts.signal,
      });
      if (cues.length > 0) {
        return cues;
      }
    } catch (err) {
      if (opts.signal?.aborted) {
        return [];
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/unauthorized|forbidden|daemon http 4\d\d/i.test(message)) {
        throw err;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryDelayMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (opts.signal?.aborted) {
        return [];
      }
      if (opts.onReconnect) {
        try {
          await opts.onReconnect();
        } catch {
          // Retry on next iteration
        }
      }
    }
  }

  return [];
}
