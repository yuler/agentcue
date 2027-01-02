import type {
  DaemonState,
  ServerEvent,
  StoredCue,
} from "../../agentcue/src/shared/types.ts";
import { loadOfflineQueue, syncOfflineQueue } from "./offline-queue.ts";
import {
  buildBridgeAuthHeaders,
  consumeSseResponse,
  DEFAULT_EXTENSION_SETTINGS,
  DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS,
  fetchBridgeState,
  normalizeSettings,
  STORAGE_SETTINGS_KEY,
  type ExtensionSettings,
  type SsePortMessage,
} from "./protocol.ts";

export async function updateGlobalBadge(
  openCount: number,
  offlineCount = 0
): Promise<void> {
  try {
    if (openCount > 0) {
      await chrome.action.setBadgeText?.({ text: String(openCount) });
      await chrome.action.setBadgeBackgroundColor?.({ color: "#2563eb" });
    } else if (offlineCount > 0) {
      await chrome.action.setBadgeText?.({ text: String(offlineCount) });
      await chrome.action.setBadgeBackgroundColor?.({ color: "#f59e0b" });
    } else {
      await chrome.action.setBadgeText?.({ text: "" });
    }
  } catch {
    // ignore action badge errors
  }
}

export async function maybeNotifyCueFinished(cue: StoredCue): Promise<void> {
  if (cue.status !== "resolved" && cue.status !== "dismissed") return;
  if (!chrome.notifications?.create) return;
  try {
    const activeTabs = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const activeUrl = activeTabs[0]?.url;
    if (activeUrl) {
      try {
        if (new URL(activeUrl).origin === cue.pageOrigin) {
          return;
        }
      } catch {
        // continue to notify
      }
    }
    const title =
      cue.status === "resolved"
        ? "agentcue · Cue resolved"
        : "agentcue · Cue dismissed";
    const detail =
      cue.status === "resolved"
        ? cue.summary || `${cue.pins.length} Pin(s) updated by agent.`
        : cue.reason || `${cue.pins.length} Pin(s) dismissed by agent.`;
    await chrome.notifications.create(`agentcue-${cue.id}-${cue.updatedAt}`, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title,
      message: `${cue.pageOrigin} — ${detail}`,
    });
  } catch {
    // ignore notification errors
  }
}

export interface SharedSseHubOptions {
  heartbeatTimeoutMs?: number;
  retryDelayMs?: number;
  verifyStaleAfterMs?: number;
}

export function createSharedSseHub(
  loadSettings: () => Promise<ExtensionSettings>,
  options?: SharedSseHubOptions
) {
  const heartbeatTimeoutMs =
    options?.heartbeatTimeoutMs ?? DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS;
  const retryDelayMs = options?.retryDelayMs ?? 2500;
  const verifyStaleAfterMs = options?.verifyStaleAfterMs ?? 10_000;

  const ports = new Set<chrome.runtime.Port>();
  let abortController: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let streamOpen = false;
  let lastActivityAt = 0;
  let openOrigin = DEFAULT_EXTENSION_SETTINGS.bridgeOrigin;
  let lastStateEvent: ServerEvent | null = null;
  let connectGeneration = 0;
  let verifying = false;

  const postToPort = (port: chrome.runtime.Port, msg: SsePortMessage) => {
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(port);
    }
  };

  const broadcast = (msg: SsePortMessage) => {
    for (const port of [...ports]) postToPort(port, msg);
  };

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const stopUpstream = () => {
    clearHeartbeatTimer();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    streamOpen = false;
  };

  const isCurrentAttempt = (g: number) => g === connectGeneration;

  const invalidateConnectAttempts = () => {
    connectGeneration += 1;
    stopUpstream();
  };

  const scheduleRetry = (g: number) => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (isCurrentAttempt(g) && ports.size > 0) void connectLoop();
    }, retryDelayMs);
  };

  const resetHeartbeatWatchdog = (
    generation: number,
    controller: AbortController
  ) => {
    lastActivityAt = Date.now();
    clearHeartbeatTimer();
    if (heartbeatTimeoutMs <= 0) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (!isCurrentAttempt(generation) || ports.size === 0) return;
      streamOpen = false;
      try {
        controller.abort();
      } catch {
        // ignore abort errors
      }
      broadcast({ type: "sse:error" });
      if (ports.size > 0) void connectLoop();
    }, heartbeatTimeoutMs);
  };

  const handleServerEvent = (event: ServerEvent) => {
    if (event.type === "state") {
      lastStateEvent = event;
      const state = event.state as DaemonState;
      void loadOfflineQueue().then((q) =>
        updateGlobalBadge(
          (state.pendingCount ?? 0) + (state.acknowledgedCount ?? 0),
          q.length
        )
      );
    } else if (event.type === "cue:updated") {
      void maybeNotifyCueFinished(event.cue);
    }
  };

  const connectLoop = async () => {
    const generation = ++connectGeneration;
    stopUpstream();
    if (ports.size === 0) return;

    const settings = await loadSettings();
    const { bridgeOrigin, bridgeToken } = settings;
    if (!isCurrentAttempt(generation) || ports.size === 0) return;

    const controller = new AbortController();
    abortController = controller;

    try {
      const res = await fetch(`${bridgeOrigin}/api/events`, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          ...buildBridgeAuthHeaders(bridgeToken),
        },
        cache: "no-store",
        signal: controller.signal,
      });

      if (!isCurrentAttempt(generation) || ports.size === 0) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        return;
      }

      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      streamOpen = true;
      openOrigin = bridgeOrigin;
      resetHeartbeatWatchdog(generation, controller);
      broadcast({ type: "sse:open", bridgeOrigin });

      if (settings.autoSyncOffline) {
        void syncOfflineQueue(bridgeOrigin, bridgeToken);
      }

      await consumeSseResponse(
        res.body,
        (event) => {
          if (!isCurrentAttempt(generation)) return;
          handleServerEvent(event);
          broadcast({ type: "sse:event", event });
        },
        {
          onActivity: () => {
            if (isCurrentAttempt(generation)) {
              resetHeartbeatWatchdog(generation, controller);
            }
          },
        }
      );

      clearHeartbeatTimer();
      if (!isCurrentAttempt(generation)) return;
      streamOpen = false;
      if (ports.size > 0 && !controller.signal.aborted) {
        broadcast({ type: "sse:error" });
        scheduleRetry(generation);
      }
    } catch {
      clearHeartbeatTimer();
      if (!isCurrentAttempt(generation)) return;
      streamOpen = false;
      if (ports.size > 0 && !controller.signal.aborted) {
        broadcast({ type: "sse:error" });
        scheduleRetry(generation);
      }
    }
  };

  const verifyConnection = async () => {
    if (ports.size === 0 || verifying) return;
    if (!streamOpen) {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
        void connectLoop();
      } else if (!abortController) {
        void connectLoop();
      }
      return;
    }
    if (Date.now() - lastActivityAt < verifyStaleAfterMs) return;
    verifying = true;
    try {
      const settings = await loadSettings();
      const health = await fetchBridgeState(
        settings.bridgeOrigin,
        settings.bridgeToken
      );
      if (!health.ok) {
        if (ports.size > 0) {
          streamOpen = false;
          broadcast({ type: "sse:error" });
          void connectLoop();
        }
      } else {
        lastActivityAt = Date.now();
        if (health.state) {
          const stateEvent: ServerEvent = { type: "state", state: health.state };
          handleServerEvent(stateEvent);
          broadcast({ type: "sse:event", event: stateEvent });
        }
      }
    } finally {
      verifying = false;
    }
  };

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[STORAGE_SETTINGS_KEY]) {
      const prev = normalizeSettings(changes[STORAGE_SETTINGS_KEY].oldValue);
      const next = normalizeSettings(changes[STORAGE_SETTINGS_KEY].newValue);
      if (
        (prev.bridgeOrigin !== next.bridgeOrigin ||
          prev.bridgeToken !== next.bridgeToken) &&
        ports.size > 0
      ) {
        lastStateEvent = null;
        void connectLoop();
      }
    }
  });

  return {
    attach(port: chrome.runtime.Port) {
      const wasEmpty = ports.size === 0;
      ports.add(port);
      port.onDisconnect.addListener(() => {
        void chrome.runtime?.lastError;
        ports.delete(port);
        if (ports.size === 0) invalidateConnectAttempts();
      });
      if (streamOpen) {
        postToPort(port, { type: "sse:open", bridgeOrigin: openOrigin });
        if (lastStateEvent) {
          postToPort(port, { type: "sse:event", event: lastStateEvent });
        }
      } else if (wasEmpty && !abortController && !retryTimer) {
        void connectLoop();
      } else if (!abortController && retryTimer) {
        postToPort(port, { type: "sse:error" });
      }
    },
    verifyConnection,
  };
}
