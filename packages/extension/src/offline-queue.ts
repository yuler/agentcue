import type { CuePayload } from "../../agentcue/src/shared/types.ts";
import {
  sendCueToBridge,
  STORAGE_OFFLINE_QUEUE_KEY,
  type OfflineQueuedCue,
} from "./protocol.ts";

const MAX_OFFLINE_QUEUE = 50;

export async function loadOfflineQueue(): Promise<OfflineQueuedCue[]> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_OFFLINE_QUEUE_KEY);
    const raw = stored[STORAGE_OFFLINE_QUEUE_KEY];
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is OfflineQueuedCue =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as OfflineQueuedCue).id === "string" &&
        Boolean((item as OfflineQueuedCue).payload)
    );
  } catch {
    return [];
  }
}

export async function saveOfflineQueue(
  queue: OfflineQueuedCue[]
): Promise<void> {
  try {
    await chrome.storage.local.set({ [STORAGE_OFFLINE_QUEUE_KEY]: queue });
  } catch {
    // ignore storage quota errors
  }
}

export async function enqueueOfflineCue(
  payload: CuePayload
): Promise<{ ok: boolean; queuedCount: number }> {
  const queue = await loadOfflineQueue();
  if (queue.length >= MAX_OFFLINE_QUEUE) {
    queue.shift();
  }
  queue.push({
    id: `offline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    payload,
    queuedAt: Date.now(),
  });
  await saveOfflineQueue(queue);
  return { ok: true, queuedCount: queue.length };
}

export async function syncOfflineQueue(
  bridgeOrigin: string,
  bridgeToken?: string
): Promise<{ synced: number; remaining: number }> {
  const queue = await loadOfflineQueue();
  if (queue.length === 0) return { synced: 0, remaining: 0 };

  const remaining: OfflineQueuedCue[] = [];
  let synced = 0;
  for (const item of queue) {
    const res = await sendCueToBridge(bridgeOrigin, item.payload, bridgeToken);
    if (res.ok) {
      synced += 1;
    } else {
      remaining.push(item);
    }
  }
  await saveOfflineQueue(remaining);
  return { synced, remaining: remaining.length };
}
