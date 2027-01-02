import {
  pruneDraftMap,
} from "../../agentcue/src/client/draft-store.ts";
import type {
  DraftStorageAdapter,
  PageDraftRecord,
} from "../../agentcue/src/client/transport.ts";
import { STORAGE_DRAFTS_KEY } from "./protocol.ts";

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

export async function saveDraftMap(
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

export async function loadAllPageDrafts(): Promise<PageDraftRecord[]> {
  const map = await loadDraftMap();
  return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function loadPageDraft(
  pageKey: string
): Promise<PageDraftRecord | null> {
  const map = await loadDraftMap();
  return map[pageKey] ?? null;
}

export async function savePageDraft(record: PageDraftRecord): Promise<void> {
  const map = await loadDraftMap();
  if (record.pins.length === 0) {
    delete map[record.pageKey];
  } else {
    map[record.pageKey] = record;
  }
  await saveDraftMap(map);
}

export async function deletePageDraft(pageKey: string): Promise<void> {
  const map = await loadDraftMap();
  if (pageKey in map) {
    delete map[pageKey];
    await saveDraftMap(map);
  }
}

export function createExtensionDraftStorageAdapter(): DraftStorageAdapter {
  return {
    loadPageDraft,
    savePageDraft,
    deletePageDraft,
  };
}
