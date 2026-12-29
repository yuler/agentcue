import type { PinContext } from "../shared/types.ts";
import type { ActivePin } from "./dom.ts";

export const STORAGE_DRAFT_PINS_KEY = "agentcue:draft-pins:v1";
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DRAFT_DEBOUNCE_MS = 250;

export interface SerializedDraftPin {
  id: string;
  relX: number;
  relY: number;
  note: string;
  context: PinContext;
}

export interface DraftPageEntry {
  updatedAt: number;
  pins: SerializedDraftPin[];
  activePinId?: string;
}

export type DraftStoreMap = Record<string, DraftPageEntry>;

export interface RestoredDraft {
  pins: ActivePin[];
  activePinId: string | null;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface DraftPersistenceOptions {
  storage?: DraftStorage;
  now?: number;
  doc?: Pick<Document, "querySelector"> | null;
}

export interface DraftSnapshot {
  pins: ActivePin[];
  activePinId: string | null;
  liveDraftText?: string;
}

export interface DraftPinsController {
  restore: () => RestoredDraft;
  scheduleSave: () => void;
  saveNow: () => void;
  clear: () => void;
  dispose: () => void;
}

export function normalizeDraftPathname(pathname: string): string {
  return pathname && pathname.startsWith("/") ? pathname : `/${pathname || ""}`;
}

function getDefaultStorage(): DraftStorage | undefined {
  return typeof localStorage !== "undefined" ? localStorage : undefined;
}

function getDefaultDocument(): Pick<Document, "querySelector"> | null {
  return typeof document !== "undefined" ? document : null;
}

function tryQuerySelector(
  selector: string,
  doc: Pick<Document, "querySelector"> | null
): Element | null {
  if (!selector || !doc) return null;
  try {
    return doc.querySelector(selector);
  } catch {
    return null;
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isValidPinContext(value: unknown): value is PinContext {
  if (!value || typeof value !== "object") return false;
  const ctx = value as Partial<PinContext>;
  if (typeof ctx.selector !== "string" || typeof ctx.tagName !== "string") {
    return false;
  }
  const bb = ctx.boundingBox;
  if (!bb || typeof bb !== "object") return false;
  return (
    isFiniteNumber(bb.x) &&
    isFiniteNumber(bb.y) &&
    isFiniteNumber(bb.width) &&
    isFiniteNumber(bb.height)
  );
}

function normalizeSerializedPin(raw: unknown): SerializedDraftPin | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<SerializedDraftPin>;
  if (
    typeof item.id !== "string" ||
    !item.id.trim() ||
    !isFiniteNumber(item.relX) ||
    !isFiniteNumber(item.relY) ||
    typeof item.note !== "string" ||
    !item.note.trim() ||
    !isValidPinContext(item.context)
  ) {
    return null;
  }
  return {
    id: item.id,
    relX: item.relX,
    relY: item.relY,
    note: item.note,
    context: item.context,
  };
}

export function serializeDraftPins(
  pins: ActivePin[],
  activePinId: string | null,
  liveDraftText?: string
): { pins: SerializedDraftPin[]; activePinId?: string } {
  const serialized: SerializedDraftPin[] = [];
  for (const pin of pins) {
    const note =
      pin.id === activePinId && liveDraftText !== undefined
        ? liveDraftText
        : pin.note;
    if (!note.trim()) continue;
    serialized.push({
      id: pin.id,
      relX: pin.relX,
      relY: pin.relY,
      note,
      context: pin.context,
    });
  }
  const hasActive =
    activePinId !== null && serialized.some((p) => p.id === activePinId);
  return hasActive
    ? { pins: serialized, activePinId }
    : { pins: serialized };
}

function readAndPruneStore(
  storage: DraftStorage | undefined,
  now: number
): { store: DraftStoreMap; pruned: boolean } {
  if (!storage) return { store: {}, pruned: false };
  try {
    const raw = storage.getItem(STORAGE_DRAFT_PINS_KEY);
    if (!raw) return { store: {}, pruned: false };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { store: {}, pruned: true };
    }
    const store: DraftStoreMap = {};
    let pruned = false;
    for (const [key, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== "object") {
        pruned = true;
        continue;
      }
      const typed = entry as Partial<DraftPageEntry>;
      if (
        !isFiniteNumber(typed.updatedAt) ||
        now - typed.updatedAt > DRAFT_TTL_MS ||
        !Array.isArray(typed.pins)
      ) {
        pruned = true;
        continue;
      }
      const pins: SerializedDraftPin[] = [];
      for (const item of typed.pins) {
        const normalized = normalizeSerializedPin(item);
        if (normalized) {
          pins.push(normalized);
        } else {
          pruned = true;
        }
      }
      if (pins.length === 0) {
        pruned = true;
        continue;
      }
      const activePinId =
        typeof typed.activePinId === "string" &&
        pins.some((p) => p.id === typed.activePinId)
          ? typed.activePinId
          : undefined;
      if (typed.activePinId && !activePinId) pruned = true;
      store[key] = activePinId
        ? { updatedAt: typed.updatedAt, pins, activePinId }
        : { updatedAt: typed.updatedAt, pins };
    }
    return { store, pruned };
  } catch {
    return { store: {}, pruned: true };
  }
}

function persistStore(
  storage: DraftStorage | undefined,
  store: DraftStoreMap
): void {
  if (!storage) return;
  try {
    if (Object.keys(store).length === 0) {
      storage.removeItem(STORAGE_DRAFT_PINS_KEY);
    } else {
      storage.setItem(STORAGE_DRAFT_PINS_KEY, JSON.stringify(store));
    }
  } catch {
    // ignore storage errors (e.g. sandboxed iframe, private mode, quota exceeded)
  }
}

export function readDraftPins(
  pathname: string,
  options?: DraftPersistenceOptions
): RestoredDraft {
  const storage = options?.storage ?? getDefaultStorage();
  const now = options?.now ?? Date.now();
  const doc = options?.doc !== undefined ? options.doc : getDefaultDocument();
  const key = normalizeDraftPathname(pathname);

  const { store, pruned } = readAndPruneStore(storage, now);
  if (pruned) {
    persistStore(storage, store);
  }

  const entry = store[key];
  if (!entry || entry.pins.length === 0) {
    return { pins: [], activePinId: null };
  }

  const pins: ActivePin[] = entry.pins.map((item) => ({
    id: item.id,
    el: tryQuerySelector(item.context.selector, doc),
    relX: item.relX,
    relY: item.relY,
    note: item.note,
    context: item.context,
  }));
  const activePinId =
    entry.activePinId && pins.some((p) => p.id === entry.activePinId)
      ? entry.activePinId
      : null;
  return { pins, activePinId };
}

export function writeDraftPins(
  pathname: string,
  snapshot: DraftSnapshot,
  options?: DraftPersistenceOptions
): void {
  const storage = options?.storage ?? getDefaultStorage();
  if (!storage) return;
  const now = options?.now ?? Date.now();
  const key = normalizeDraftPathname(pathname);

  const { store } = readAndPruneStore(storage, now);
  const serialized = serializeDraftPins(
    snapshot.pins,
    snapshot.activePinId,
    snapshot.liveDraftText
  );

  if (serialized.pins.length === 0) {
    delete store[key];
  } else {
    store[key] = serialized.activePinId
      ? {
          updatedAt: now,
          pins: serialized.pins,
          activePinId: serialized.activePinId,
        }
      : { updatedAt: now, pins: serialized.pins };
  }
  persistStore(storage, store);
}

export function clearDraftPins(
  pathname: string,
  options?: DraftPersistenceOptions
): void {
  writeDraftPins(pathname, { pins: [], activePinId: null }, options);
}

function draftFingerprint(serialized: {
  pins: SerializedDraftPin[];
  activePinId?: string;
}): string {
  return JSON.stringify({
    pins: serialized.pins,
    activePinId: serialized.activePinId ?? null,
  });
}

const EMPTY_DRAFT_FINGERPRINT = draftFingerprint({ pins: [] });

export function createDraftPinsController(opts: {
  getPathname: () => string;
  getSnapshot: () => DraftSnapshot;
  storage?: DraftStorage;
  doc?: Pick<Document, "querySelector"> | null;
  debounceMs?: number;
  now?: () => number;
}): DraftPinsController {
  const debounceMs = opts.debounceMs ?? DEFAULT_DRAFT_DEBOUNCE_MS;
  const getNow = opts.now ?? (() => Date.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Last draft content this instance restored or wrote, per pathname. Used to
  // skip redundant writes so an idle tab's unload cannot clobber or resurrect
  // drafts that another tab on the same path changed in the meantime.
  let syncedPath: string | null = null;
  let syncedFingerprint: string | null = null;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const persistenceOpts = (): DraftPersistenceOptions => ({
    storage: opts.storage,
    doc: opts.doc,
    now: getNow(),
  });

  const writeSnapshot = () => {
    const pathname = opts.getPathname();
    const snapshot = opts.getSnapshot();
    const path = normalizeDraftPathname(pathname);
    const fingerprint = draftFingerprint(
      serializeDraftPins(
        snapshot.pins,
        snapshot.activePinId,
        snapshot.liveDraftText
      )
    );
    if (
      syncedPath === path &&
      syncedFingerprint !== null &&
      fingerprint === syncedFingerprint
    ) {
      return;
    }
    writeDraftPins(pathname, snapshot, persistenceOpts());
    syncedPath = path;
    syncedFingerprint = fingerprint;
  };

  const saveNow = () => {
    cancelTimer();
    writeSnapshot();
  };

  const scheduleSave = () => {
    cancelTimer();
    timer = setTimeout(() => {
      timer = null;
      writeSnapshot();
    }, debounceMs);
  };

  const clear = () => {
    cancelTimer();
    const pathname = opts.getPathname();
    clearDraftPins(pathname, persistenceOpts());
    syncedPath = normalizeDraftPathname(pathname);
    syncedFingerprint = EMPTY_DRAFT_FINGERPRINT;
  };

  const restore = () => {
    const pathname = opts.getPathname();
    const restored = readDraftPins(pathname, persistenceOpts());
    syncedPath = normalizeDraftPathname(pathname);
    syncedFingerprint = draftFingerprint(
      serializeDraftPins(restored.pins, restored.activePinId)
    );
    return restored;
  };

  return {
    restore,
    scheduleSave,
    saveNow,
    clear,
    dispose: () => {
      // Flush a pending debounced write instead of dropping the latest edits.
      if (timer !== null) {
        cancelTimer();
        writeSnapshot();
      }
    },
  };
}
