import {
  normalizePageKey,
  pruneDraftMap,
} from "../../agentcue/src/client/draft-store.ts";
import type {
  DraftStorageAdapter,
  PageDraftRecord,
} from "../../agentcue/src/client/transport.ts";
import { STORAGE_DRAFTS_KEY } from "./protocol.ts";

let mutationChain: Promise<unknown> = Promise.resolve();

function enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
  const next = mutationChain.then(task, task);
  mutationChain = next.catch(() => {});
  return next;
}

export async function loadDraftMap(): Promise<Record<string, PageDraftRecord>> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_DRAFTS_KEY);
    const raw = stored?.[STORAGE_DRAFTS_KEY];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return pruneDraftMap(raw as Record<string, PageDraftRecord>);
  } catch {
    return {};
  }
}

async function writeDraftMapUnsafe(
  map: Record<string, PageDraftRecord>
): Promise<Record<string, PageDraftRecord>> {
  const pruned = pruneDraftMap(map);
  try {
    await chrome.storage.local.set({ [STORAGE_DRAFTS_KEY]: pruned });
  } catch {
    // Ignore storage quota errors
  }
  return pruned;
}

export function saveDraftMap(
  map: Record<string, PageDraftRecord>
): Promise<Record<string, PageDraftRecord>> {
  return enqueueMutation(() => writeDraftMapUnsafe(map));
}

export async function loadAllPageDrafts(): Promise<PageDraftRecord[]> {
  await mutationChain;
  const map = await loadDraftMap();
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function loadPageDraft(
  pageKey: string
): Promise<PageDraftRecord | null> {
  await mutationChain;
  const map = await loadDraftMap();
  return map[pageKey] ?? null;
}

export function savePageDraft(record: PageDraftRecord): Promise<void> {
  return enqueueMutation(async () => {
    const map = await loadDraftMap();
    if (record.pins.length === 0) {
      delete map[record.pageKey];
    } else {
      map[record.pageKey] = record;
    }
    await writeDraftMapUnsafe(map);
  });
}

export function deletePageDraft(pageKey: string): Promise<void> {
  return enqueueMutation(async () => {
    const map = await loadDraftMap();
    if (pageKey in map) {
      delete map[pageKey];
      await writeDraftMapUnsafe(map);
    }
  });
}

export function createExtensionDraftStorageAdapter(): DraftStorageAdapter {
  const canSendRuntime = () =>
    typeof chrome !== "undefined" &&
    typeof chrome.runtime?.sendMessage === "function";

  return {
    loadPageDraft,
    async savePageDraft(record) {
      if (canSendRuntime()) {
        try {
          const res = await chrome.runtime.sendMessage<{ ok?: boolean }>({
            type: "ext:save-page-draft",
            record,
          });
          if (res?.ok) return;
        } catch {
          // Fall back to local serialized write if background is unreachable
        }
      }
      await savePageDraft(record);
    },
    async deletePageDraft(pageKey) {
      if (canSendRuntime()) {
        try {
          const res = await chrome.runtime.sendMessage<{ ok?: boolean }>({
            type: "ext:delete-page-draft",
            pageKey,
          });
          if (res?.ok) return;
        } catch {
          // Fall back to local serialized write if background is unreachable
        }
      }
      await deletePageDraft(pageKey);
    },
    subscribeExternalChange(listener) {
      if (
        typeof chrome === "undefined" ||
        !chrome.storage?.onChanged?.addListener
      ) {
        return () => {};
      }
      const onChange = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string
      ) => {
        if (areaName !== "local" || !changes[STORAGE_DRAFTS_KEY]) return;
        if (typeof window === "undefined") return;
        const raw = changes[STORAGE_DRAFTS_KEY].newValue;
        const nextMap =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? pruneDraftMap(raw as Record<string, PageDraftRecord>)
            : {};
        const key = normalizePageKey(window.location.href);
        listener(key, nextMap[key] ?? null);
      };
      chrome.storage.onChanged.addListener(onChange);
      return () => chrome.storage.onChanged.removeListener(onChange);
    },
  };
}
