import { basename, dirname, resolve } from "node:path";
import type { ActiveWatcher, StoredCue } from "../shared/types.ts";

export interface WatcherRegistration {
  id: string;
  channel: string;
  origin?: string;
  projectRoot?: string;
  explicitChannel?: boolean;
}

interface InternalWatcher extends WatcherRegistration {
  connectedAt: number;
  graceTimer?: ReturnType<typeof setTimeout>;
}

export function normalizeChannel(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function deriveDefaultChannel(cwd = process.cwd()): string {
  const resolved = resolve(cwd);
  const name = basename(resolved);
  return name && name !== "/" ? name : "default";
}

export function formatDisambiguatedLabel(
  channel: string,
  projectRoot?: string
): string {
  if (!projectRoot) return channel;
  const resolved = resolve(projectRoot);
  const base = basename(resolved);
  const parent = basename(dirname(resolved));
  if (parent && parent !== "/" && parent !== ".") {
    return `${parent}/${base || channel}`;
  }
  return channel;
}

export interface WatcherRegistry {
  register: (entry: WatcherRegistration) => ActiveWatcher;
  unregister: (id: string, opts?: { graceMs?: number }) => void;
  list: () => ActiveWatcher[];
  getWatcherLabel: (id: string) => string | undefined;
  getDistinctTargetCount: () => number;
  dispose: () => void;
}

export function createWatcherRegistry(
  onChange: (watchers: ActiveWatcher[]) => void
): WatcherRegistry {
  const entries = new Map<string, InternalWatcher>();
  let lastSnapshotKey = "";

  function computeList(): ActiveWatcher[] {
    const rootsByChannel = new Map<string, Set<string>>();
    for (const w of entries.values()) {
      if (!w.projectRoot) continue;
      let set = rootsByChannel.get(w.channel);
      if (!set) {
        set = new Set<string>();
        rootsByChannel.set(w.channel, set);
      }
      set.add(w.projectRoot);
    }

    const result: ActiveWatcher[] = [];
    for (const w of entries.values()) {
      const roots = rootsByChannel.get(w.channel);
      const hasCollision = Boolean(roots && roots.size > 1);
      const label = hasCollision
        ? formatDisambiguatedLabel(w.channel, w.projectRoot)
        : w.channel;
      result.push({
        id: w.id,
        channel: w.channel,
        label,
        ...(w.origin ? { origin: w.origin } : {}),
        ...(w.projectRoot ? { projectRoot: w.projectRoot } : {}),
        connectedAt: w.connectedAt,
      });
    }

    return result.sort((a, b) => a.connectedAt - b.connectedAt);
  }

  function snapshotKey(list: ActiveWatcher[]): string {
    return list
      .map(
        (w) =>
          `${w.channel}|${w.label}|${w.origin ?? ""}|${w.projectRoot ?? ""}`
      )
      .join(";;");
  }

  function notifyIfChanged() {
    const current = computeList();
    const key = snapshotKey(current);
    if (key !== lastSnapshotKey) {
      lastSnapshotKey = key;
      onChange(current);
    }
  }

  function register(entry: WatcherRegistration): ActiveWatcher {
    const existing = entries.get(entry.id);
    if (existing?.graceTimer) {
      clearTimeout(existing.graceTimer);
      existing.graceTimer = undefined;
    }
    const next: InternalWatcher = {
      ...entry,
      connectedAt: existing?.connectedAt ?? Date.now(),
    };
    entries.set(entry.id, next);
    notifyIfChanged();
    const list = computeList();
    return list.find((w) => w.id === entry.id) ?? {
      id: entry.id,
      channel: entry.channel,
      label: entry.channel,
      ...(entry.origin ? { origin: entry.origin } : {}),
      ...(entry.projectRoot ? { projectRoot: entry.projectRoot } : {}),
      connectedAt: next.connectedAt,
    };
  }

  function unregister(id: string, opts?: { graceMs?: number }) {
    const existing = entries.get(id);
    if (!existing) return;
    if (existing.graceTimer) {
      clearTimeout(existing.graceTimer);
      existing.graceTimer = undefined;
    }
    const graceMs = opts?.graceMs ?? 0;
    if (graceMs > 0) {
      existing.graceTimer = setTimeout(() => {
        entries.delete(id);
        notifyIfChanged();
      }, graceMs);
      existing.graceTimer.unref?.();
      return;
    }
    entries.delete(id);
    notifyIfChanged();
  }

  function list(): ActiveWatcher[] {
    return computeList();
  }

  function getWatcherLabel(id: string): string | undefined {
    return computeList().find((w) => w.id === id)?.label;
  }

  function getDistinctTargetCount(): number {
    const keys = new Set<string>();
    for (const w of computeList()) {
      keys.add(`${w.channel}::${w.label}::${w.projectRoot ?? ""}`);
    }
    return keys.size;
  }

  function dispose() {
    for (const w of entries.values()) {
      if (w.graceTimer) clearTimeout(w.graceTimer);
    }
    entries.clear();
    lastSnapshotKey = "";
  }

  return {
    register,
    unregister,
    list,
    getWatcherLabel,
    getDistinctTargetCount,
    dispose,
  };
}

export function matchesChannelTarget(
  cue: StoredCue,
  opts: {
    channel?: string;
    watcherLabel?: string;
    watcherProjectRoot?: string;
    explicitChannel?: boolean;
    hasOriginFilter?: boolean;
    distinctActiveTargets: number;
  }
): boolean {
  const filterChannel = normalizeChannel(opts.channel);
  if (!filterChannel) return true;

  const cueChannel = normalizeChannel(cue.channel);
  if (cueChannel) {
    const channelMatch =
      cueChannel === filterChannel ||
      (Boolean(opts.watcherLabel) && cueChannel === opts.watcherLabel);
    if (!channelMatch) return false;
    if (
      cue.projectRoot &&
      opts.watcherProjectRoot &&
      !opts.explicitChannel &&
      cue.projectRoot !== opts.watcherProjectRoot
    ) {
      return false;
    }
    return true;
  }

  // Untargeted Cue: match if origin filter already matched, or single-agent fallback
  if (opts.hasOriginFilter) return true;
  return opts.distinctActiveTargets <= 1;
}
