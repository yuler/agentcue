import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  ActiveWatcher,
  CuePayload,
  CueSession,
  CueStatus,
  DaemonState,
  PinStatus,
  ServerEvent,
  StoredCue,
  StoredPin,
} from "../shared/types.ts";
import { getAgentcueVersion } from "../shared/version.ts";
import {
  createWatcherRegistry,
  matchesChannelTarget,
  normalizeChannel,
} from "./watchers.ts";

export { deriveDefaultChannel, normalizeChannel } from "./watchers.ts";

export const DEFAULT_AGENTCUE_DIR = join(homedir(), ".agentcue");
export const DEFAULT_STATE_FILE = join(DEFAULT_AGENTCUE_DIR, "state.json");
export const DEFAULT_MAX_CUES = 200;

export class StoreLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreLimitError";
  }
}

export class CueNotFoundError extends Error {
  constructor(cueId: string) {
    super(`Cue "${cueId}" not found`);
    this.name = "CueNotFoundError";
  }
}

export interface CueFilter {
  status?: CueStatus | "open" | "all";
  origin?: string;
  projectRoot?: string;
  sessionId?: string;
  channel?: string;
}

export interface WatchCuesOptions {
  origin?: string;
  projectRoot?: string;
  sessionId?: string;
  channel?: string;
  watcherId?: string;
  watcherProjectRoot?: string;
  explicitChannel?: boolean;
  claim?: boolean;
  timeoutMs?: number;
  includeExisting?: boolean;
  signal?: AbortSignal;
}

export interface CueStoreOptions {
  /** Path to JSON persistence file. Pass `null` for in-memory only. */
  stateFile?: string | null;
  version?: string;
  port?: number;
  maxCues?: number;
}

export interface CueBackend {
  listSessions(): Promise<CueSession[]> | CueSession[];
  listWatchers(): Promise<ActiveWatcher[]> | ActiveWatcher[];
  listCues(filter?: CueFilter): Promise<StoredCue[]> | StoredCue[];
  getCue(cueId: string): Promise<StoredCue | undefined> | StoredCue | undefined;
  watchCues(opts?: WatchCuesOptions): Promise<StoredCue[]>;
  ackCue(cueId: string, pinIds?: string[]): Promise<StoredCue> | StoredCue;
  resolveCue(
    cueId: string,
    opts?: { pinIds?: string[]; summary?: string }
  ): Promise<StoredCue> | StoredCue;
  dismissCue(
    cueId: string,
    opts?: { pinIds?: string[]; reason?: string }
  ): Promise<StoredCue> | StoredCue;
}

export interface CueStore extends CueBackend {
  getState(filter?: {
    origin?: string;
    projectRoot?: string;
    channel?: string;
  }): DaemonState;
  listSessions(): CueSession[];
  listWatchers(): ActiveWatcher[];
  listCues(filter?: CueFilter): StoredCue[];
  getCue(cueId: string): StoredCue | undefined;
  createCue(payload: CuePayload): StoredCue;
  ackCue(cueId: string, pinIds?: string[]): StoredCue;
  resolveCue(
    cueId: string,
    opts?: { pinIds?: string[]; summary?: string }
  ): StoredCue;
  dismissCue(
    cueId: string,
    opts?: { pinIds?: string[]; reason?: string }
  ): StoredCue;
  deleteCue(cueId: string): boolean;
  clearCues(filter?: {
    origin?: string;
    projectRoot?: string;
    channel?: string;
    onlyCompleted?: boolean;
  }): number;
  subscribe(listener: (event: ServerEvent) => void): () => void;
  setPort(port: number): void;
}

export function extractPageOrigin(pageUrl: string): string {
  try {
    const parsed = new URL(pageUrl);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
  } catch {
    // Fallback for relative or non-standard URLs
  }
  return "local://page";
}

export function normalizeProjectRoot(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  return resolve(raw.trim());
}

export function computeSessionId(
  pageOrigin: string,
  projectRoot?: string,
  channel?: string
): string {
  const parts = [pageOrigin];
  if (projectRoot) parts.push(projectRoot);
  if (channel) parts.push(`ch:${channel}`);
  const key = parts.join("::");
  return `ses_${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

function rollupCueStatus(pins: StoredPin[]): CueStatus {
  if (pins.length === 0) return "resolved";
  const allResolved = pins.every((p) => p.status === "resolved");
  if (allResolved) return "resolved";
  const allDismissed = pins.every((p) => p.status === "dismissed");
  if (allDismissed) return "dismissed";
  const allClosed = pins.every(
    (p) => p.status === "resolved" || p.status === "dismissed"
  );
  if (allClosed) return "resolved";
  const anyStarted = pins.some((p) => p.status !== "pending");
  if (anyStarted) return "acknowledged";
  return "pending";
}

function matchesFilter(
  cue: StoredCue,
  filter?: {
    status?: CueStatus | "open" | "all";
    origin?: string;
    projectRoot?: string;
    sessionId?: string;
    channel?: string;
  }
): boolean {
  if (!filter) return true;
  if (filter.sessionId && cue.sessionId !== filter.sessionId) return false;
  if (filter.origin) {
    const targetOrigin = extractPageOrigin(filter.origin);
    if (cue.pageOrigin !== targetOrigin && cue.pageOrigin !== filter.origin) {
      return false;
    }
  }
  if (filter.projectRoot) {
    const normalized = normalizeProjectRoot(filter.projectRoot);
    if (normalized && cue.projectRoot !== normalized) return false;
  }
  if (filter.channel) {
    const targetChannel = normalizeChannel(filter.channel);
    if (targetChannel && cue.channel !== targetChannel) return false;
  }
  if (filter.status && filter.status !== "all") {
    if (filter.status === "open") {
      if (cue.status !== "pending" && cue.status !== "acknowledged") {
        return false;
      }
    } else if (cue.status !== filter.status) {
      return false;
    }
  }
  return true;
}

interface PersistedFileShape {
  version: 1;
  cues: StoredCue[];
}

export function createCueStore(options: CueStoreOptions = {}): CueStore {
  const stateFile =
    options.stateFile === undefined ? DEFAULT_STATE_FILE : options.stateFile;
  const version = options.version ?? getAgentcueVersion();
  const maxCues = options.maxCues ?? DEFAULT_MAX_CUES;
  let port = options.port ?? 4318;

  const listeners = new Set<(event: ServerEvent) => void>();
  let cues: StoredCue[] = loadInitialCues(stateFile);
  const claimedCues = new Map<string, { watcherId: string; claimedAt: number }>();
  const CLAIM_TTL_MS = 300_000;

  const watchers = createWatcherRegistry((nextWatchers) => {
    emit({ type: "watchers:updated", watchers: nextWatchers });
    emit({ type: "state", state: getState() });
  });

  function isCueClaimed(cueId: string): boolean {
    const claim = claimedCues.get(cueId);
    if (!claim) return false;
    if (Date.now() - claim.claimedAt > CLAIM_TTL_MS) {
      claimedCues.delete(cueId);
      return false;
    }
    return true;
  }

  function tryClaimCue(cueId: string, watcherId: string): boolean {
    if (isCueClaimed(cueId)) return false;
    claimedCues.set(cueId, { watcherId, claimedAt: Date.now() });
    return true;
  }

  function loadInitialCues(filePath: string | null): StoredCue[] {
    if (!filePath || !existsSync(filePath)) return [];
    try {
      const raw = readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<PersistedFileShape>;
      if (Array.isArray(parsed.cues)) {
        return parsed.cues.filter(
          (c): c is StoredCue =>
            Boolean(c) &&
            typeof c.id === "string" &&
            Array.isArray(c.pins)
        );
      }
    } catch {
      // Ignore corrupt state file and start clean
    }
    return [];
  }

  function persist() {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
      const payload: PersistedFileShape = { version: 1, cues };
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8");
      renameSync(tmp, stateFile);
    } catch {
      // Best-effort persistence; do not crash live server on disk error
    }
  }

  function buildSessions(sourceCues: StoredCue[]): CueSession[] {
    const map = new Map<string, CueSession>();
    for (const cue of sourceCues) {
      const existing = map.get(cue.sessionId);
      if (!existing) {
        map.set(cue.sessionId, {
          id: cue.sessionId,
          pageOrigin: cue.pageOrigin,
          projectRoot: cue.projectRoot,
          ...(cue.channel ? { channel: cue.channel } : {}),
          lastPageUrl: cue.pageUrl,
          lastPageTitle: cue.pageTitle,
          pendingCount: cue.status === "pending" ? 1 : 0,
          acknowledgedCount: cue.status === "acknowledged" ? 1 : 0,
          totalCues: 1,
          updatedAt: cue.updatedAt,
        });
      } else {
        existing.totalCues += 1;
        if (cue.status === "pending") existing.pendingCount += 1;
        if (cue.status === "acknowledged") existing.acknowledgedCount += 1;
        if (cue.updatedAt >= existing.updatedAt) {
          existing.updatedAt = cue.updatedAt;
          existing.lastPageUrl = cue.pageUrl;
          existing.lastPageTitle = cue.pageTitle;
          if (cue.projectRoot) existing.projectRoot = cue.projectRoot;
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function emit(event: ServerEvent) {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Never allow one broken subscriber to block others
      }
    }
  }

  function getState(filter?: {
    origin?: string;
    projectRoot?: string;
    channel?: string;
  }): DaemonState {
    const filtered = cues.filter((c) => matchesFilter(c, filter));
    const sessions = buildSessions(filtered);
    let pendingCount = 0;
    let acknowledgedCount = 0;
    for (const c of filtered) {
      if (c.status === "pending") pendingCount += 1;
      else if (c.status === "acknowledged") acknowledgedCount += 1;
    }
    return {
      version,
      port,
      sessions,
      watchers: watchers.list(),
      cues: filtered.map((c) => structuredClone(c)),
      pendingCount,
      acknowledgedCount,
    };
  }

  function listSessions(): CueSession[] {
    return buildSessions(cues);
  }

  function listWatchers(): ActiveWatcher[] {
    return watchers.list();
  }

  function listCues(filter?: CueFilter): StoredCue[] {
    return cues
      .filter((c) => matchesFilter(c, filter))
      .map((c) => structuredClone(c));
  }

  function getCue(cueId: string): StoredCue | undefined {
    const found = cues.find((c) => c.id === cueId);
    return found ? structuredClone(found) : undefined;
  }

  function createCue(payload: CuePayload): StoredCue {
    // Evict oldest resolved/dismissed cues if at capacity
    if (cues.length >= maxCues) {
      const idx = cues.findIndex(
        (c) => c.status === "resolved" || c.status === "dismissed"
      );
      if (idx !== -1) {
        cues.splice(idx, 1);
      } else {
        throw new StoreLimitError(
          `Cue store is full (max ${maxCues} open cues)`
        );
      }
    }

    const now = Date.now();
    const pageOrigin = extractPageOrigin(payload.pageUrl);
    const projectRoot = normalizeProjectRoot(payload.projectRoot);
    const channel = normalizeChannel(payload.channel);
    const sessionId = computeSessionId(pageOrigin, projectRoot, channel);
    const cueId = `cue_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const storedPins: StoredPin[] = payload.pins.map((pin, idx) => ({
      ...structuredClone(pin),
      index: idx + 1,
      id: `pin_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      status: "pending",
      updatedAt: now,
    }));

    const cue: StoredCue = {
      id: cueId,
      sessionId,
      pageOrigin,
      pageUrl: payload.pageUrl || "/",
      pageTitle: payload.pageTitle || "",
      ...(projectRoot ? { projectRoot } : {}),
      ...(channel ? { channel } : {}),
      status: "pending",
      pins: storedPins,
      createdAt: now,
      updatedAt: now,
    };

    cues.push(cue);
    persist();

    const snapshot = structuredClone(cue);
    emit({ type: "cue:created", cue: snapshot });
    emit({ type: "state", state: getState() });
    return snapshot;
  }

  function updateCueStatus(
    cueId: string,
    nextPinStatus: PinStatus,
    opts?: { pinIds?: string[]; summary?: string; reason?: string }
  ): StoredCue {
    const cue = cues.find((c) => c.id === cueId);
    if (!cue) throw new CueNotFoundError(cueId);

    const now = Date.now();
    const targetPinIds =
      opts?.pinIds && opts.pinIds.length > 0 ? new Set(opts.pinIds) : null;

    for (const pin of cue.pins) {
      if (!targetPinIds || targetPinIds.has(pin.id)) {
        pin.status = nextPinStatus;
        if (opts?.summary !== undefined) pin.summary = opts.summary;
        if (opts?.reason !== undefined) pin.reason = opts.reason;
        pin.updatedAt = now;
      }
    }

    cue.status = rollupCueStatus(cue.pins);
    if (!targetPinIds || cue.status === nextPinStatus) {
      if (opts?.summary !== undefined) cue.summary = opts.summary;
      if (opts?.reason !== undefined) cue.reason = opts.reason;
    }
    cue.updatedAt = now;
    if (cue.status === "resolved" || cue.status === "dismissed") {
      claimedCues.delete(cue.id);
    }
    persist();

    const snapshot = structuredClone(cue);
    emit({ type: "cue:updated", cue: snapshot });
    emit({ type: "state", state: getState() });
    return snapshot;
  }

  function ackCue(cueId: string, pinIds?: string[]): StoredCue {
    return updateCueStatus(cueId, "acknowledged", { pinIds });
  }

  function resolveCue(
    cueId: string,
    opts?: { pinIds?: string[]; summary?: string }
  ): StoredCue {
    return updateCueStatus(cueId, "resolved", opts);
  }

  function dismissCue(
    cueId: string,
    opts?: { pinIds?: string[]; reason?: string }
  ): StoredCue {
    return updateCueStatus(cueId, "dismissed", opts);
  }

  function deleteCue(cueId: string): boolean {
    const idx = cues.findIndex((c) => c.id === cueId);
    if (idx === -1) return false;
    cues.splice(idx, 1);
    claimedCues.delete(cueId);
    persist();
    emit({ type: "cue:deleted", cueId });
    emit({ type: "state", state: getState() });
    return true;
  }

  function clearCues(filter?: {
    origin?: string;
    projectRoot?: string;
    channel?: string;
    onlyCompleted?: boolean;
  }): number {
    const before = cues.length;
    cues = cues.filter((cue) => {
      if (!matchesFilter(cue, filter)) return true;
      if (filter?.onlyCompleted) {
        return cue.status !== "resolved" && cue.status !== "dismissed";
      }
      claimedCues.delete(cue.id);
      return false;
    });
    const removed = before - cues.length;
    if (removed > 0) {
      persist();
      emit({ type: "state", state: getState() });
    }
    return removed;
  }

  function watchCues(opts: WatchCuesOptions = {}): Promise<StoredCue[]> {
    const includeExisting = opts.includeExisting !== false;
    const shouldClaim = opts.claim !== false;
    const channel = normalizeChannel(opts.channel);
    const watcherProjectRoot = normalizeProjectRoot(
      opts.watcherProjectRoot ?? opts.projectRoot
    );
    const hasPersistentWatcherId = Boolean(opts.watcherId);
    const watcherId =
      opts.watcherId || `w_${randomUUID().replace(/-/g, "").slice(0, 10)}`;

    const baseFilter: CueFilter = {
      status: "pending",
      origin: opts.origin,
      projectRoot: opts.projectRoot,
      sessionId: opts.sessionId,
    };

    const registered = Boolean(channel || hasPersistentWatcherId);
    if (registered) {
      watchers.register({
        id: watcherId,
        channel: channel || "default",
        origin: opts.origin ? extractPageOrigin(opts.origin) : undefined,
        projectRoot: watcherProjectRoot,
        explicitChannel: opts.explicitChannel,
      });
    }

    const matchesForWatcher = (cue: StoredCue): boolean => {
      if (!matchesFilter(cue, baseFilter)) return false;
      if (shouldClaim && isCueClaimed(cue.id)) return false;
      return matchesChannelTarget(cue, {
        channel,
        watcherLabel: registered ? watchers.getWatcherLabel(watcherId) : undefined,
        watcherProjectRoot,
        explicitChannel: opts.explicitChannel,
        hasOriginFilter: Boolean(opts.origin),
        distinctActiveTargets: watchers.getDistinctTargetCount(),
      });
    };

    if (includeExisting) {
      const existing = cues.filter(matchesForWatcher);
      if (existing.length > 0) {
        const claimed = shouldClaim
          ? existing.filter((c) => tryClaimCue(c.id, watcherId))
          : existing;
        if (claimed.length > 0) {
          if (registered) {
            watchers.unregister(watcherId, {
              graceMs: hasPersistentWatcherId ? 2_000 : 0,
            });
          }
          return Promise.resolve(claimed.map((c) => structuredClone(c)));
        }
      }
    }

    const timeoutMs = Math.max(
      100,
      Math.min(opts.timeoutMs ?? 30_000, 300_000)
    );

    return new Promise<StoredCue[]>((resolvePromise) => {
      let settled = false;
      const finish = (result: StoredCue[], reason: "cue" | "timeout" | "abort") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        opts.signal?.removeEventListener("abort", onAbort);
        if (registered) {
          watchers.unregister(watcherId, {
            graceMs:
              hasPersistentWatcherId && reason !== "abort" ? 2_000 : 0,
          });
        }
        resolvePromise(result);
      };

      const onAbort = () => finish([], "abort");
      if (opts.signal?.aborted) {
        if (registered) watchers.unregister(watcherId);
        resolvePromise([]);
        return;
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const unsubscribe = subscribe((evt) => {
        if (evt.type === "cue:created" && matchesForWatcher(evt.cue)) {
          if (!shouldClaim || tryClaimCue(evt.cue.id, watcherId)) {
            finish([structuredClone(evt.cue)], "cue");
          }
        }
      });

      const timer = setTimeout(() => finish([], "timeout"), timeoutMs);
      timer.unref?.();
    });
  }

  function subscribe(listener: (event: ServerEvent) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function setPort(nextPort: number) {
    port = nextPort;
  }

  return {
    getState,
    listSessions,
    listWatchers,
    listCues,
    getCue,
    createCue,
    ackCue,
    resolveCue,
    dismissCue,
    deleteCue,
    clearCues,
    watchCues,
    subscribe,
    setPort,
  };
}
