import type { FrameworkHints } from "../../agentcue/src/client/extract.ts";
import {
  mountOverlay,
  type OverlayInstance,
} from "../../agentcue/src/client/overlay.ts";
import type {
  BridgeTransport,
  BridgeTransportHandlers,
  CueDispatchResult,
} from "../../agentcue/src/client/transport.ts";
import { createExtensionDraftStorageAdapter } from "./draft-storage.ts";
import {
  DEFAULT_BRIDGE_ORIGIN,
  DEFAULT_EXTENSION_SETTINGS,
  extractSiteOrigin,
  HINT_REQUEST_EVENT,
  HINT_RESPONSE_EVENT,
  isLocalhostUrl,
  isSiteAutoEnabled,
  normalizeSettings,
  sanitizeFrameworkHints,
  SSE_PORT_NAME,
  STORAGE_OFFLINE_QUEUE_KEY,
  STORAGE_SETTINGS_KEY,
  type EmbeddedSdkSource,
  type ExtensionSettings,
  type SsePortMessage,
  type TabCommandMessage,
} from "./protocol.ts";

declare global {
  interface Window {
    __AGENTCUE_CONTENT_READY__?: boolean;
  }
}

export function createExtensionBridgeTransport(): BridgeTransport {
  let reconnectPortIfIdle: (() => void) | null = null;
  let lastHealthCheckAt = 0;

  return {
    sendCue(payload): Promise<CueDispatchResult> {
      return chrome.runtime
        .sendMessage<CueDispatchResult>({
          type: "ext:send-cue",
          payload,
        })
        .then(
          (result) =>
            result || {
              ok: false,
              status: 0,
              error: "Empty response from extension background",
            }
        )
        .catch((err) => ({
          ok: false,
          status: 0,
          error: err instanceof Error ? err.message : "Extension bridge error",
        }));
    },
    deleteCue(cueId: string) {
      return chrome.runtime
        .sendMessage<{ ok: boolean; error?: string }>({
          type: "ext:delete-cue",
          cueId,
        })
        .then((res) => res || { ok: false, error: "Empty response" })
        .catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : "Extension bridge error",
        }));
    },
    requestHealthCheck() {
      const now = Date.now();
      if (now - lastHealthCheckAt < 2000) return;
      lastHealthCheckAt = now;
      reconnectPortIfIdle?.();
      try {
        void chrome.runtime.sendMessage({ type: "ext:check-sse" }).catch(() => {
          // ignore if background worker is sleeping
        });
      } catch {
        // ignore runtime errors
      }
    },
    queueOfflineCue(payload) {
      return chrome.runtime
        .sendMessage<{ ok: boolean; queuedCount: number }>({
          type: "ext:queue-offline-cue",
          payload,
        })
        .then((res) => res || { ok: false, queuedCount: 0 })
        .catch(() => ({ ok: false, queuedCount: 0 }));
    },
    getOfflineQueueCount() {
      return chrome.runtime
        .sendMessage<{ count: number }>({ type: "ext:get-offline-queue" })
        .then((res) => (typeof res?.count === "number" ? res.count : 0))
        .catch(() => 0);
    },
    syncOfflineCues() {
      return chrome.runtime
        .sendMessage<{ synced: number; remaining: number }>({
          type: "ext:sync-offline-cues",
        })
        .then((res) => res || { synced: 0, remaining: 0 })
        .catch(() => ({ synced: 0, remaining: 0 }));
    },
    subscribeOfflineQueue(listener) {
      const onChange = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string
      ) => {
        if (areaName === "local" && changes[STORAGE_OFFLINE_QUEUE_KEY]) {
          const next = changes[STORAGE_OFFLINE_QUEUE_KEY].newValue;
          listener(Array.isArray(next) ? next.length : 0);
        }
      };
      chrome.storage?.onChanged?.addListener(onChange);
      return () => chrome.storage?.onChanged?.removeListener(onChange);
    },
    subscribeEvents(handlers: BridgeTransportHandlers): () => void {
      let port: chrome.runtime.Port | null = null;
      let active = true;
      let suspended = false;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

      const clearReconnectTimer = () => {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      };

      const scheduleReconnect = () => {
        clearReconnectTimer();
        if (!active || suspended) return;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (active && !suspended && !port) connect();
        }, 2500);
      };

      const disconnectPort = () => {
        const current = port;
        port = null;
        if (!current) return;
        try {
          current.disconnect();
        } catch {
          // ignore disconnect errors
        }
      };

      const connect = () => {
        if (!active || suspended || port) return;
        try {
          const nextPort = chrome.runtime.connect({ name: SSE_PORT_NAME });
          port = nextPort;

          nextPort.onMessage.addListener((raw) => {
            const msg = raw as SsePortMessage;
            if (!msg || typeof msg !== "object") return;
            if (msg.type === "sse:open") {
              handlers.onOpen();
            } else if (msg.type === "sse:event") {
              handlers.onEvent(msg.event);
            } else if (msg.type === "sse:error") {
              handlers.onError();
            }
          });

          nextPort.onDisconnect.addListener(() => {
            void chrome.runtime?.lastError;
            if (port !== nextPort) return;
            port = null;
            if (!active || suspended) return;
            handlers.onError();
            scheduleReconnect();
          });
        } catch {
          port = null;
          if (!active || suspended) return;
          handlers.onError();
          scheduleReconnect();
        }
      };

      reconnectPortIfIdle = () => {
        if (active && !suspended && !port) {
          clearReconnectTimer();
          connect();
        }
      };

      const handlePageHide = () => {
        suspended = true;
        clearReconnectTimer();
        disconnectPort();
      };

      const handlePageShow = () => {
        if (!suspended) return;
        suspended = false;
        if (active && !port) connect();
      };

      if (typeof window !== "undefined") {
        window.addEventListener("pagehide", handlePageHide);
        window.addEventListener("pageshow", handlePageShow);
      }

      connect();

      return () => {
        active = false;
        suspended = false;
        reconnectPortIfIdle = null;
        clearReconnectTimer();
        if (typeof window !== "undefined") {
          window.removeEventListener("pagehide", handlePageHide);
          window.removeEventListener("pageshow", handlePageShow);
        }
        disconnectPort();
      };
    },
  };
}

export function initContentBridge(): void {
  if (window.__AGENTCUE_CONTENT_READY__) return;
  window.__AGENTCUE_CONTENT_READY__ = true;

  let overlayInstance: OverlayInstance | null = null;
  let currentSettings: ExtensionSettings = {
    ...DEFAULT_EXTENSION_SETTINGS,
    allowedOrigins: [],
  };
  let temporarilyActivated = false;
  let listeningHints = false;
  let capturedHints: FrameworkHints | undefined;

  document.addEventListener(HINT_RESPONSE_EVENT, (evt: Event) => {
    if (!listeningHints || !isLocalhostUrl(window.location?.href)) return;
    const custom = evt as CustomEvent<unknown>;
    const sanitized = sanitizeFrameworkHints(custom.detail);
    if (sanitized.sourceHint || sanitized.componentStack) {
      capturedHints = sanitized;
    }
  });

  function requestMainWorldHints(el: Element): FrameworkHints | undefined {
    if (!isLocalhostUrl(window.location?.href)) return undefined;
    capturedHints = undefined;
    listeningHints = true;
    try {
      el.dispatchEvent(new Event(HINT_REQUEST_EVENT, { bubbles: true }));
    } catch {
      return undefined;
    } finally {
      listeningHints = false;
    }
    return capturedHints;
  }

  function notifyActiveChange(active: boolean) {
    try {
      void chrome.runtime
        .sendMessage({ type: "ext:active-changed", active })
        .catch(() => {
          // ignore if background worker is sleeping
        });
    } catch {
      // ignore runtime errors
    }
  }

  function notifyEmbeddedDetected(embeddedSource: EmbeddedSdkSource) {
    try {
      void chrome.runtime
        .sendMessage({ type: "ext:embedded-detected", embeddedSource })
        .catch(() => {
          // ignore if background worker is sleeping
        });
    } catch {
      // ignore runtime errors
    }
  }

  function detectEmbeddedSource(): EmbeddedSdkSource | null {
    const scripts = document.querySelectorAll("script[src]");
    let scriptSource: EmbeddedSdkSource | null = null;
    for (let i = 0; i < scripts.length; i++) {
      const src = scripts[i].getAttribute("src") || "";
      if (src.includes("/__agentcue/")) {
        scriptSource = "vite";
        break;
      }
      if (src.includes("agentcue") || /\/client\.js(?:[?#]|$)/.test(src)) {
        scriptSource = "script";
      }
    }
    if (scriptSource === "vite") return "vite";

    const roots = document.querySelectorAll("agentcue-root");
    for (let i = 0; i < roots.length; i++) {
      const el = roots[i];
      if (el.shadowRoot !== null || el.hasAttribute("data-agentcue-embedded")) {
        return scriptSource ?? "sdk";
      }
    }
    return null;
  }

  function unmountOverlay() {
    if (!overlayInstance) return;
    overlayInstance.destroy();
    overlayInstance = null;
  }

  function buildSiteActivationOption() {
    const origin = extractSiteOrigin(window.location?.href);
    if (!origin) return undefined;
    return {
      origin,
      isLocalhost: isLocalhostUrl(window.location?.href),
      isAllowed: () => isSiteAutoEnabled(window.location?.href, currentSettings),
      setAllowed: async (allowed: boolean) => {
        try {
          await chrome.runtime.sendMessage({
            type: "ext:set-site-enabled",
            origin,
            allowed,
          });
          return allowed;
        } catch {
          return isSiteAutoEnabled(window.location?.href, currentSettings);
        }
      },
    };
  }

  function mountWithSettings(
    bridgeOrigin: string,
    showFloatingBar: boolean,
    startActive: boolean
  ) {
    if (overlayInstance) {
      overlayInstance.setHideLauncherWhenIdle(!showFloatingBar);
      overlayInstance.syncSiteState?.();
      if (startActive) {
        overlayInstance.togglePickMode();
      }
      return;
    }

    const doMount = () => {
      if (detectEmbeddedSource()) return;
      if (!overlayInstance) {
        overlayInstance = mountOverlay(bridgeOrigin, {
          transport: createExtensionBridgeTransport(),
          startActive,
          shadowMode: "closed",
          requireTrustedSend: true,
          hideLauncherWhenIdle: !showFloatingBar,
          onActiveChange: notifyActiveChange,
          resolveFrameworkHints: requestMainWorldHints,
          draftStorage: createExtensionDraftStorageAdapter(),
          siteActivation: buildSiteActivationOption(),
        });
      }
    };

    if (document.documentElement) {
      doMount();
    } else {
      window.addEventListener("DOMContentLoaded", doMount, { once: true });
    }
  }

  function syncLifecycle(settings: ExtensionSettings) {
    currentSettings = settings;
    const embeddedSource = detectEmbeddedSource();
    if (embeddedSource) {
      unmountOverlay();
      notifyEmbeddedDetected(embeddedSource);
      return;
    }
    if (!settings.enabled) {
      temporarilyActivated = false;
      unmountOverlay();
      return;
    }
    const allowed =
      isSiteAutoEnabled(window.location?.href, settings) ||
      temporarilyActivated;
    if (!allowed) {
      unmountOverlay();
      return;
    }
    mountWithSettings(settings.bridgeOrigin, settings.showFloatingBar, false);
  }

  function bootIsolatedOverlay(
    bridgeOrigin = DEFAULT_BRIDGE_ORIGIN,
    showFloatingBar = currentSettings.showFloatingBar
  ): {
    active: boolean;
    embedded?: boolean;
    embeddedSource?: EmbeddedSdkSource;
  } {
    const embeddedSource = detectEmbeddedSource();
    if (embeddedSource) {
      unmountOverlay();
      notifyEmbeddedDetected(embeddedSource);
      return { active: false, embedded: true, embeddedSource };
    }

    temporarilyActivated = true;

    if (overlayInstance) {
      overlayInstance.setHideLauncherWhenIdle(!showFloatingBar);
      overlayInstance.togglePickMode();
      return { active: overlayInstance.isActive() };
    }

    mountWithSettings(bridgeOrigin, showFloatingBar, true);
    const mounted = overlayInstance as OverlayInstance | null;
    return {
      active: mounted ? mounted.isActive() : true,
    };
  }

  // Quiet-mode shortcut listener: on non-localhost pages where the overlay is
  // not mounted yet, Cmd/Ctrl+Shift+F temporarily activates it for this page.
  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (!e.isTrusted) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (!((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyF")) {
        return;
      }
      if (overlayInstance || !currentSettings.enabled) return;
      if (detectEmbeddedSource()) return;
      e.preventDefault();
      e.stopPropagation();
      bootIsolatedOverlay(
        currentSettings.bridgeOrigin,
        currentSettings.showFloatingBar
      );
    },
    { capture: true }
  );

  chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as TabCommandMessage;
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "ext:boot") {
      const result = bootIsolatedOverlay(
        msg.bridgeOrigin,
        msg.showFloatingBar ?? currentSettings.showFloatingBar
      );
      sendResponse(result);
      return false;
    }

    if (msg.type === "ext:get-state") {
      const embeddedSource = detectEmbeddedSource();
      if (embeddedSource && overlayInstance) {
        unmountOverlay();
      }
      sendResponse({
        active: overlayInstance?.isActive() ?? false,
        embedded: Boolean(embeddedSource),
        ...(embeddedSource ? { embeddedSource } : {}),
      });
      return false;
    }

    if (msg.type === "ext:sync-settings") {
      syncLifecycle(normalizeSettings(msg));
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "ext:url-changed") {
      overlayInstance?.handleUrlChange?.();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === "local" && changes[STORAGE_SETTINGS_KEY]) {
      syncLifecycle(normalizeSettings(changes[STORAGE_SETTINGS_KEY].newValue));
    }
  });

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const observer = new MutationObserver(() => {
      if (!overlayInstance) return;
      const embeddedSource = detectEmbeddedSource();
      if (embeddedSource) {
        unmountOverlay();
        notifyEmbeddedDetected(embeddedSource);
      }
    });
    observer.observe(document.documentElement, { childList: true });
  }

  try {
    void chrome.storage?.local
      ?.get([STORAGE_SETTINGS_KEY])
      .then((stored) => {
        const settings = normalizeSettings(stored?.[STORAGE_SETTINGS_KEY]);
        syncLifecycle(settings);
      })
      .catch(() => {
        syncLifecycle({
          ...DEFAULT_EXTENSION_SETTINGS,
          allowedOrigins: [],
        });
      });
  } catch {
    // ignore storage unavailability
  }
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  Boolean(chrome.runtime?.onMessage)
) {
  initContentBridge();
}
