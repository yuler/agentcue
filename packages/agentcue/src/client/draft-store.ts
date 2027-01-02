import type { ActivePin } from "./dom.ts";
import type {
  DraftStorageAdapter,
  PageDraftRecord,
  PersistedDraftPin,
} from "./transport.ts";

export const LOCAL_DRAFTS_STORAGE_KEY = "agentcue:page-drafts:v1";
export const MAX_DRAFT_PAGES = 50;
export const MAX_DRAFT_AGE_MS = 14 * 24 * 60 * 60 * 1000;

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

export function isValidPersistedPin(raw: unknown): raw is PersistedDraftPin {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    p.id.length > 0 &&
    typeof p.note === "string" &&
    typeof p.relX === "number" &&
    typeof p.relY === "number" &&
    Boolean(p.context) &&
    typeof p.context === "object"
  );
}

export function isValidPageDraftRecord(raw: unknown): raw is PageDraftRecord {
  if (!raw || typeof raw !== "object") return false;
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.pageKey === "string" &&
    rec.pageKey.length > 0 &&
    typeof rec.pageUrl === "string" &&
    typeof rec.updatedAt === "number" &&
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

export function createLocalStorageDraftAdapter(): DraftStorageAdapter | null {
  if (typeof localStorage === "undefined") return null;

  const readMap = (): Record<string, PageDraftRecord> => {
    try {
      const raw = localStorage.getItem(LOCAL_DRAFTS_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Record<string, PageDraftRecord>;
      if (!parsed || typeof parsed !== "object") return {};
      return pruneDraftMap(parsed);
    } catch {
      return {};
    }
  };

  const writeMap = (map: Record<string, PageDraftRecord>) => {
    try {
      const pruned = pruneDraftMap(map);
      if (Object.keys(pruned).length === 0) {
        localStorage.removeItem(LOCAL_DRAFTS_STORAGE_KEY);
      } else {
        localStorage.setItem(LOCAL_DRAFTS_STORAGE_KEY, JSON.stringify(pruned));
      }
    } catch {
      // Ignore storage quota or private-mode errors
    }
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
  };
}

/**
 * Observes SPA route changes (`popstate`, `history.pushState/replaceState`,
 * and Chromium Navigation API `currententrychange`). Returns a cleanup hook
 * plus an imperative `checkNow()` method for extension `tabs.onUpdated` relays.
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

  const nav = (window as unknown as {
    navigation?: {
      addEventListener?: (type: string, fn: () => void) => void;
      removeEventListener?: (type: string, fn: () => void) => void;
    };
  }).navigation;
  if (nav?.addEventListener && nav?.removeEventListener) {
    nav.addEventListener("currententrychange", checkNow);
    cleanups.push(() => nav.removeEventListener?.("currententrychange", checkNow));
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
  checkUrlChange: () => void;
  dispose: () => void;
}

export function createDraftSyncController(opts: {
  adapter: DraftStorageAdapter | null;
  debounceMs?: number;
  onBeforeRouteLeave: () => {
    pins: ActivePin[];
    liveDraft: { pinId: string; note: string } | null;
  };
  onRouteLoaded: (nextPageKey: string, loadedPins: ActivePin[]) => void;
}): DraftSyncController {
  const { adapter } = opts;
  const debounceMs = opts.debounceMs ?? 280;
  let currentPageKey = normalizePageKey(window.location.href);
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let loadSeq = 0;

  const persistForKey = async (
    pageKey: string,
    pageUrl: string,
    pageTitle: string,
    pins: ActivePin[],
    liveDraft?: { pinId: string; note: string } | null
  ) => {
    if (!adapter) return;
    const serialized = serializeActivePins(pins, liveDraft);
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
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const prevSnapshot = opts.onBeforeRouteLeave();
    void persistForKey(
      prevKey,
      prevKey,
      document.title,
      prevSnapshot.pins,
      prevSnapshot.liveDraft
    );
    currentPageKey = nextKey;
    const seq = ++loadSeq;
    void loadForKey(nextKey).then((loaded) => {
      if (seq !== loadSeq || currentPageKey !== nextKey) return;
      opts.onRouteLoaded(nextKey, loaded);
    });
  });

  return {
    getPageKey: () => currentPageKey,
    async loadCurrentPage() {
      const targetKey = currentPageKey;
      const seq = ++loadSeq;
      const loaded = await loadForKey(targetKey);
      if (seq !== loadSeq) return [];
      return loaded;
    },
    scheduleSave(pins, liveDraft) {
      if (!adapter) return;
      if (saveTimer) clearTimeout(saveTimer);
      const key = currentPageKey;
      const url = window.location.href;
      const title = document.title;
      const snapPins = pins.slice();
      const snapDraft = liveDraft ? { ...liveDraft } : null;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void persistForKey(key, url, title, snapPins, snapDraft);
      }, debounceMs);
    },
    async saveNow(pins, liveDraft) {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      await persistForKey(
        currentPageKey,
        window.location.href,
        document.title,
        pins,
        liveDraft
      );
    },
    checkUrlChange: () => routeObserver.checkNow(),
    dispose() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      routeObserver.dispose();
    },
  };
}
