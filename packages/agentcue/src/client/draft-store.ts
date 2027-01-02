import type { ActivePin } from "./dom.ts";
import type {
  DraftStorageAdapter,
  PageDraftRecord,
  PersistedDraftPin,
} from "./transport.ts";

export const LOCAL_DRAFTS_STORAGE_KEY = "agentcue:page-drafts:v1";
export const LEGACY_DRAFT_PINS_STORAGE_KEY = "agentcue:draft-pins:v1";
export const MAX_DRAFT_PAGES = 50;
export const MAX_DRAFT_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export type SimpleStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function normalizePageKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin && parsed.origin !== "null") {
      return `${parsed.origin}${parsed.pathname}`;
    }
  } catch {
    // Fallback for relative or file URLs
  }
  return rawUrl.split(/[?#]/)[0] || rawUrl;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function isValidPersistedPin(raw: unknown): raw is PersistedDraftPin {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  if (
    typeof p.id !== "string" ||
    p.id.trim().length === 0 ||
    typeof p.note !== "string" ||
    !isFiniteNum(p.relX) ||
    !isFiniteNum(p.relY) ||
    !p.context ||
    typeof p.context !== "object"
  ) {
    return false;
  }
  const ctx = p.context as Record<string, unknown>;
  if (typeof ctx.selector !== "string" || typeof ctx.tagName !== "string") {
    return false;
  }
  const bb = ctx.boundingBox as Record<string, unknown> | undefined;
  if (!bb || typeof bb !== "object") return false;
  return (
    isFiniteNum(bb.x) &&
    isFiniteNum(bb.y) &&
    isFiniteNum(bb.width) &&
    isFiniteNum(bb.height)
  );
}

export function isValidPageDraftRecord(raw: unknown): raw is PageDraftRecord {
  if (!raw || typeof raw !== "object") return false;
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.pageKey === "string" &&
    rec.pageKey.length > 0 &&
    typeof rec.pageUrl === "string" &&
    isFiniteNum(rec.updatedAt) &&
    Array.isArray(rec.pins) &&
    rec.pins.some(isValidPersistedPin)
  );
}

export function pruneDraftMap(
  rawMap: Record<string, PageDraftRecord>,
  opts?: { maxPages?: number; maxAgeMs?: number; now?: number }
): Record<string, PageDraftRecord> {
  const maxPages = opts?.maxPages ?? MAX_DRAFT_PAGES;
  const maxAgeMs = opts?.maxAgeMs ?? MAX_DRAFT_AGE_MS;
  const now = opts?.now ?? Date.now();

  const valid: PageDraftRecord[] = [];
  for (const record of Object.values(rawMap)) {
    if (!isValidPageDraftRecord(record)) continue;
    if (now - record.updatedAt > maxAgeMs) continue;
    const cleanPins = record.pins.filter(
      (p) => isValidPersistedPin(p) && p.note.trim().length > 0
    );
    if (cleanPins.length === 0) continue;
    valid.push({
      pageKey: record.pageKey,
      pageUrl: record.pageUrl,
      pageTitle: typeof record.pageTitle === "string" ? record.pageTitle : "",
      pins: cleanPins,
      updatedAt: record.updatedAt,
    });
  }

  valid.sort((a, b) => b.updatedAt - a.updatedAt);
  const kept = valid.slice(0, maxPages);
  const out: Record<string, PageDraftRecord> = {};
  for (const rec of kept) {
    out[rec.pageKey] = rec;
  }
  return out;
}

export function serializeActivePins(
  pins: ActivePin[],
  liveDraft?: { pinId: string; note: string } | null
): PersistedDraftPin[] {
  const out: PersistedDraftPin[] = [];
  for (const pin of pins) {
    const note =
      liveDraft && liveDraft.pinId === pin.id ? liveDraft.note : pin.note;
    if (!note.trim()) continue;
    out.push({
      id: pin.id,
      relX: pin.relX,
      relY: pin.relY,
      note,
      context: pin.context,
    });
  }
  return out;
}

export function mergeActivePins(
  primary: ActivePin[],
  secondary: ActivePin[]
): ActivePin[] {
  if (secondary.length === 0) return primary.slice();
  if (primary.length === 0) return secondary.slice();
  const seen = new Set(primary.map((p) => p.id));
  const merged = primary.slice();
  for (const pin of secondary) {
    if (!seen.has(pin.id)) {
      seen.add(pin.id);
      merged.push(pin);
    }
  }
  return merged;
}

export function tryResolvePinElement(selector: string): Element | null {
  if (!selector || typeof document === "undefined") return null;
  try {
    return document.querySelector(selector);
  } catch {
    return null;
  }
}

export function rehydrateDraftPins(persisted: PersistedDraftPin[]): ActivePin[] {
  return persisted
    .filter((p) => isValidPersistedPin(p) && p.note.trim().length > 0)
    .map((p) => {
      const el = tryResolvePinElement(p.context.selector);
      return {
        id: p.id,
        el,
        detached: !el,
        relX: p.relX,
        relY: p.relY,
        note: p.note,
        context: p.context,
      };
    });
}

function migrateLegacyLocalDrafts(
  storage: SimpleStorage,
  existingMap: Record<string, PageDraftRecord>,
  origin: string,
  now: number
): { map: Record<string, PageDraftRecord>; migrated: boolean } {
  try {
    const rawLegacy = storage.getItem(LEGACY_DRAFT_PINS_STORAGE_KEY);
    if (!rawLegacy) return { map: existingMap, migrated: false };
    const parsed = JSON.parse(rawLegacy) as unknown;
    const nextMap: Record<string, PageDraftRecord> = { ...existingMap };
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [pathname, entry] of Object.entries(
        parsed as Record<string, unknown>
      )) {
        if (!entry || typeof entry !== "object") continue;
        const typed = entry as { updatedAt?: unknown; pins?: unknown };
        if (!isFiniteNum(typed.updatedAt) || !Array.isArray(typed.pins)) {
          continue;
        }
        const cleanPins = typed.pins.filter(
          (p): p is PersistedDraftPin =>
            isValidPersistedPin(p) && p.note.trim().length > 0
        );
        if (cleanPins.length === 0) continue;
        const normalizedPath = pathname.startsWith("/")
          ? pathname
          : `/${pathname}`;
        const pageKey =
          origin && origin !== "null"
            ? `${origin}${normalizedPath}`
            : normalizedPath;
        if (!nextMap[pageKey]) {
          nextMap[pageKey] = {
            pageKey,
            pageUrl: pageKey,
            pageTitle: "",
            pins: cleanPins,
            updatedAt: typed.updatedAt,
          };
        }
      }
    }
    const pruned = pruneDraftMap(nextMap, { now });
    storage.removeItem(LEGACY_DRAFT_PINS_STORAGE_KEY);
    return { map: pruned, migrated: true };
  } catch {
    try {
      storage.removeItem(LEGACY_DRAFT_PINS_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    return { map: existingMap, migrated: false };
  }
}

export function createLocalStorageDraftAdapter(options?: {
  storage?: SimpleStorage;
  origin?: string;
  now?: () => number;
}): DraftStorageAdapter | null {
  const storage =
    options?.storage ??
    (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!storage) return null;
  const getOrigin = () =>
    options?.origin ??
    (typeof window !== "undefined" ? window.location.origin : "");
  const getNow = options?.now ?? (() => Date.now());

  const writeMap = (map: Record<string, PageDraftRecord>) => {
    try {
      const pruned = pruneDraftMap(map, { now: getNow() });
      if (Object.keys(pruned).length === 0) {
        storage.removeItem(LOCAL_DRAFTS_STORAGE_KEY);
      } else {
        storage.setItem(LOCAL_DRAFTS_STORAGE_KEY, JSON.stringify(pruned));
      }
    } catch {
      // Ignore storage quota or private-mode errors
    }
  };

  const readMap = (): Record<string, PageDraftRecord> => {
    const now = getNow();
    let current: Record<string, PageDraftRecord> = {};
    try {
      const raw = storage.getItem(LOCAL_DRAFTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, PageDraftRecord>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          current = pruneDraftMap(parsed, { now });
        }
      }
    } catch {
      current = {};
    }
    const { map, migrated } = migrateLegacyLocalDrafts(
      storage,
      current,
      getOrigin(),
      now
    );
    if (migrated) writeMap(map);
    return map;
  };

  return {
    async loadPageDraft(pageKey) {
      return readMap()[pageKey] ?? null;
    },
    async savePageDraft(record) {
      const map = readMap();
      if (record.pins.length === 0) {
        delete map[record.pageKey];
      } else {
        map[record.pageKey] = record;
      }
      writeMap(map);
    },
    async deletePageDraft(pageKey) {
      const map = readMap();
      if (pageKey in map) {
        delete map[pageKey];
        writeMap(map);
      }
    },
    subscribeExternalChange(listener) {
      if (typeof window === "undefined") return () => {};
      const onStorage = (evt: StorageEvent) => {
        if (evt.key !== LOCAL_DRAFTS_STORAGE_KEY && evt.key !== null) return;
        const map = readMap();
        const key = normalizePageKey(window.location.href);
        listener(key, map[key] ?? null);
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    },
  };
}

/**
 * Observes SPA route changes (popstate, history.pushState/replaceState,
 * and Chromium Navigation API currententrychange). Returns a cleanup hook
 * plus an imperative checkNow() method for extension tabs.onUpdated relays.
 */
export function createSpaRouteObserver(
  onPathChange: (nextPageKey: string, prevPageKey: string) => void
): { checkNow: () => void; dispose: () => void } {
  let currentKey = normalizePageKey(window.location.href);

  const checkNow = () => {
    const nextKey = normalizePageKey(window.location.href);
    if (nextKey !== currentKey) {
      const prev = currentKey;
      currentKey = nextKey;
      onPathChange(nextKey, prev);
    }
  };

  const onPopState = () => checkNow();
  window.addEventListener("popstate", onPopState);

  const cleanups: Array<() => void> = [
    () => window.removeEventListener("popstate", onPopState),
  ];

  const nav = (
    window as unknown as {
      navigation?: {
        addEventListener?: (type: string, fn: () => void) => void;
        removeEventListener?: (type: string, fn: () => void) => void;
      };
    }
  ).navigation;
  if (nav?.addEventListener && nav?.removeEventListener) {
    nav.addEventListener("currententrychange", checkNow);
    cleanups.push(() =>
      nav.removeEventListener?.("currententrychange", checkNow)
    );
  }

  if (typeof history !== "undefined") {
    const origPush = history.pushState?.bind(history);
    const origReplace = history.replaceState?.bind(history);
    if (origPush) {
      const wrappedPush: History["pushState"] = function (data, unused, url) {
        origPush(data, unused, url);
        checkNow();
      };
      try {
        history.pushState = wrappedPush;
        cleanups.push(() => {
          if (history.pushState === wrappedPush) history.pushState = origPush;
        });
      } catch {
        // Ignore read-only history mocks
      }
    }
    if (origReplace) {
      const wrappedReplace: History["replaceState"] = function (
        data,
        unused,
        url
      ) {
        origReplace(data, unused, url);
        checkNow();
      };
      try {
        history.replaceState = wrappedReplace;
        cleanups.push(() => {
          if (history.replaceState === wrappedReplace) {
            history.replaceState = origReplace;
          }
        });
      } catch {
        // Ignore read-only history mocks
      }
    }
  }

  return {
    checkNow,
    dispose() {
      for (const fn of cleanups) fn();
      cleanups.length = 0;
    },
  };
}

export interface DraftSyncController {
  getPageKey: () => string;
  loadCurrentPage: () => Promise<ActivePin[]>;
  scheduleSave: (
    pins: ActivePin[],
    liveDraft?: { pinId: string; note: string } | null
  ) => void;
  saveNow: (
    pins: ActivePin[],
    liveDraft?: { pinId: string; note: string } | null
  ) => Promise<void>;
  restorePinsToPage: (
    pageKey: string,
    pageUrl: string,
    pageTitle: string,
    restoredPins: ActivePin[]
  ) => Promise<void>;
  checkUrlChange: () => void;
  dispose: () => void;
}

function fingerprintSerialized(pins: PersistedDraftPin[]): string {
  return JSON.stringify(pins);
}

export function createDraftSyncController(opts: {
  adapter: DraftStorageAdapter | null;
  debounceMs?: number;
  onBeforeRouteLeave: () => {
    pins: ActivePin[];
    liveDraft: { pinId: string; note: string } | null;
  };
  onRouteChangeStart?: (nextPageKey: string, prevPageKey: string) => void;
  onRouteLoaded: (nextPageKey: string, loadedPins: ActivePin[]) => void;
  onExternalSync?: (pageKey: string, loadedPins: ActivePin[]) => void;
}): DraftSyncController {
  const { adapter } = opts;
  const debounceMs = opts.debounceMs ?? 280;
  let currentPageKey = normalizePageKey(window.location.href);
  let currentPageUrl = window.location.href;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSave: {
    key: string;
    url: string;
    title: string;
    pins: ActivePin[];
    liveDraft: { pinId: string; note: string } | null;
  } | null = null;
  let loadSeq = 0;
  let syncedKey: string | null = null;
  let syncedFingerprint: string | null = null;

  const clearPendingTimer = () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    pendingSave = null;
  };

  const persistForKey = async (
    pageKey: string,
    pageUrl: string,
    pageTitle: string,
    pins: ActivePin[],
    liveDraft?: { pinId: string; note: string } | null
  ) => {
    if (!adapter) return;
    const serialized = serializeActivePins(pins, liveDraft);
    const fp = fingerprintSerialized(serialized);
    if (
      syncedKey === pageKey &&
      syncedFingerprint !== null &&
      fp === syncedFingerprint
    ) {
      return;
    }
    if (pageKey === currentPageKey) {
      syncedKey = pageKey;
      syncedFingerprint = fp;
    }
    if (serialized.length === 0) {
      await adapter.deletePageDraft(pageKey);
    } else {
      await adapter.savePageDraft({
        pageKey,
        pageUrl,
        pageTitle,
        pins: serialized,
        updatedAt: Date.now(),
      });
    }
  };

  const loadForKey = async (pageKey: string): Promise<ActivePin[]> => {
    if (!adapter) return [];
    const rec = await adapter.loadPageDraft(pageKey);
    return rec ? rehydrateDraftPins(rec.pins) : [];
  };

  const routeObserver = createSpaRouteObserver((nextKey, prevKey) => {
    const prevUrl = currentPageUrl;
    const prevTitle = document.title;
    clearPendingTimer();
    const prevSnapshot = opts.onBeforeRouteLeave();
    void persistForKey(
      prevKey,
      prevUrl,
      prevTitle,
      prevSnapshot.pins,
      prevSnapshot.liveDraft
    );
    currentPageKey = nextKey;
    currentPageUrl = window.location.href;
    syncedKey = null;
    syncedFingerprint = null;
    opts.onRouteChangeStart?.(nextKey, prevKey);
    const seq = ++loadSeq;
    void loadForKey(nextKey).then((loaded) => {
      if (seq !== loadSeq || currentPageKey !== nextKey) return;
      syncedKey = nextKey;
      syncedFingerprint = fingerprintSerialized(serializeActivePins(loaded));
      opts.onRouteLoaded(nextKey, loaded);
    });
  });

  const unsubscribeExternal = adapter?.subscribeExternalChange?.(
    (changedKey, record) => {
      if (changedKey !== currentPageKey) return;
      const incomingPins = record ? rehydrateDraftPins(record.pins) : [];
      const incomingFp = fingerprintSerialized(
        serializeActivePins(incomingPins)
      );
      if (syncedKey === currentPageKey && incomingFp === syncedFingerprint) {
        return;
      }
      if (incomingPins.length === 0) clearPendingTimer();
      syncedKey = currentPageKey;
      syncedFingerprint = incomingFp;
      opts.onExternalSync?.(currentPageKey, incomingPins);
    }
  );

  return {
    getPageKey: () => currentPageKey,
    async loadCurrentPage() {
      const targetKey = currentPageKey;
      const seq = ++loadSeq;
      const loaded = await loadForKey(targetKey);
      if (seq !== loadSeq || currentPageKey !== targetKey) return [];
      syncedKey = targetKey;
      syncedFingerprint = fingerprintSerialized(serializeActivePins(loaded));
      return loaded;
    },
    scheduleSave(pins, liveDraft) {
      if (!adapter) return;
      clearPendingTimer();
      const snap = {
        key: currentPageKey,
        url: window.location.href,
        title: document.title,
        pins: pins.slice(),
        liveDraft: liveDraft ? { ...liveDraft } : null,
      };
      pendingSave = snap;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        pendingSave = null;
        void persistForKey(
          snap.key,
          snap.url,
          snap.title,
          snap.pins,
          snap.liveDraft
        );
      }, debounceMs);
    },
    async saveNow(pins, liveDraft) {
      clearPendingTimer();
      currentPageUrl = window.location.href;
      await persistForKey(
        currentPageKey,
        currentPageUrl,
        document.title,
        pins,
        liveDraft
      );
    },
    async restorePinsToPage(pageKey, pageUrl, pageTitle, restoredPins) {
      if (!adapter) return;
      const incoming = serializeActivePins(restoredPins);
      if (incoming.length === 0) return;
      const existing = await adapter.loadPageDraft(pageKey);
      const basePins = existing?.pins ?? [];
      const seen = new Set(basePins.map((p) => p.id));
      const merged = [
        ...basePins,
        ...incoming.filter((p) => !seen.has(p.id)),
      ];
      await adapter.savePageDraft({
        pageKey,
        pageUrl: existing?.pageUrl || pageUrl,
        pageTitle: existing?.pageTitle || pageTitle,
        pins: merged,
        updatedAt: Date.now(),
      });
    },
    checkUrlChange: () => routeObserver.checkNow(),
    dispose() {
      const pending = pendingSave;
      clearPendingTimer();
      if (pending) {
        void persistForKey(
          pending.key,
          pending.url,
          pending.title,
          pending.pins,
          pending.liveDraft
        );
      }
      unsubscribeExternal?.();
      routeObserver.dispose();
    },
  };
}
