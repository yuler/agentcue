// SSE hub lives in ./sse-hub.ts; offline queue in ./offline-queue.ts; drafts in ./draft-storage.ts; tab helpers in ./tab-controller.ts
import { isValidPageDraftRecord } from "../../agentcue/src/client/draft-store.ts";
import { deletePageDraft, loadAllPageDrafts, savePageDraft } from "./draft-storage.ts";
import {
  enqueueOfflineCue,
  loadOfflineQueue,
  syncOfflineQueue,
} from "./offline-queue.ts";
import {
  DEFAULT_BRIDGE_ORIGIN,
  DEFAULT_EXTENSION_SETTINGS,
  deleteCueFromBridge,
  extractSiteOrigin,
  fetchBridgeState,
  isInjectableTabUrl,
  isLocalhostUrl,
  isValidCuePayload,
  normalizeBridgeOrigin,
  normalizeBridgeToken,
  normalizeSettings,
  sendCueToBridge,
  SSE_PORT_NAME,
  STORAGE_SETTINGS_KEY,
  type ExtensionSettings,
  type RuntimeRequestMessage,
  type TabStateResult,
} from "./protocol.ts";
import {
  createSharedSseHub as createSseHubWithLoader,
  updateGlobalBadge,
  type SharedSseHubOptions,
} from "./sse-hub.ts";
import {
  buildSiteMeta,
  focusOrOpenUrl,
  injectPageHintExtractor,
  queryTabActiveState,
  setTabIcon,
  syncGlobalIcon,
  toggleTabPickMode,
} from "./tab-controller.ts";

async function loadSettings(): Promise<ExtensionSettings> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_SETTINGS_KEY);
    return normalizeSettings(stored[STORAGE_SETTINGS_KEY]);
  } catch {
    return { ...DEFAULT_EXTENSION_SETTINGS, allowedOrigins: [] };
  }
}

export function createSharedSseHub(options?: SharedSseHubOptions) {
  return createSseHubWithLoader(loadSettings, options);
}

async function saveSettings(
  next: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  const current = await loadSettings();
  const merged = normalizeSettings({ ...current, ...next });
  await chrome.storage.local.set({ [STORAGE_SETTINGS_KEY]: merged });
  return merged;
}

async function updateExtensionSettings(
  patch: Partial<ExtensionSettings>,
  activeTabId?: number,
  activeTabUrl?: string
): Promise<TabStateResult> {
  const merged = await saveSettings(patch);
  await syncGlobalIcon(merged.enabled);
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      await setTabIcon(tab.id, merged.enabled ? "default" : "disabled");
      if (isInjectableTabUrl(tab.url)) {
        try {
          await chrome.tabs.sendMessage(tab.id, {
            type: "ext:sync-settings",
            enabled: merged.enabled,
            showFloatingBar: merged.showFloatingBar,
            bridgeOrigin: merged.bridgeOrigin,
            allowedOrigins: merged.allowedOrigins,
          });
        } catch {
          // tab has no content script yet
        }
      }
    }
  } catch {
    // ignore tab query errors
  }
  if (typeof activeTabId === "number") {
    return queryTabActiveState(activeTabId, activeTabUrl, merged);
  }
  return {
    injectable: false,
    active: false,
    embedded: false,
    enabled: merged.enabled,
    showFloatingBar: merged.showFloatingBar,
    autoSyncOffline: merged.autoSyncOffline,
    ...buildSiteMeta(activeTabUrl, merged),
  };
}

async function setSiteOriginAllowed(
  rawOrigin: string,
  allowed: boolean,
  activeTabId?: number,
  activeTabUrl?: string
): Promise<TabStateResult> {
  const origin = extractSiteOrigin(rawOrigin);
  const current = await loadSettings();
  if (!origin || isLocalhostUrl(origin)) {
    return typeof activeTabId === "number"
      ? queryTabActiveState(activeTabId, activeTabUrl, current)
      : {
          injectable: false,
          active: false,
          embedded: false,
          enabled: current.enabled,
          showFloatingBar: current.showFloatingBar,
          autoSyncOffline: current.autoSyncOffline,
          ...buildSiteMeta(activeTabUrl, current),
        };
  }
  const nextSet = new Set(current.allowedOrigins);
  if (allowed) nextSet.add(origin);
  else nextSet.delete(origin);
  return updateExtensionSettings(
    { allowedOrigins: Array.from(nextSet) },
    activeTabId,
    activeTabUrl
  );
}

function isAuthorizedTabSender(sender: chrome.runtime.MessageSender): boolean {
  if (chrome.runtime.id && sender.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  if (typeof sender.tab?.id !== "number") return false;
  return isInjectableTabUrl(sender.tab.url);
}

function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  if (chrome.runtime.id && sender.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  return !sender.tab;
}

export function initBackground(): void {
  const sseHub = createSharedSseHub();

  const initIconState = () => {
    void loadSettings().then((s) => syncGlobalIcon(s.enabled));
    void loadOfflineQueue().then((q) => updateGlobalBadge(0, q.length));
  };

  chrome.runtime.onInstalled?.addListener(initIconState);
  chrome.runtime.onStartup?.addListener(initIconState);
  initIconState();

  chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
    if (changeInfo.status === "loading") {
      void loadSettings().then((s) =>
        setTabIcon(tabId, s.enabled ? "default" : "disabled")
      );
    }
    if (changeInfo.url && isInjectableTabUrl(changeInfo.url)) {
      void chrome.tabs
        .sendMessage(tabId, { type: "ext:url-changed", url: changeInfo.url })
        .catch(() => {
          // tab has no content script yet
        });
    }
  });

  chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    const msg = raw as RuntimeRequestMessage;
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "ext:toggle-tab") {
      if (!isExtensionPageSender(sender) || typeof msg.tabId !== "number") {
        sendResponse({ ok: false, active: false, error: "Unauthorized" });
        return false;
      }
      void loadSettings()
        .then((s) => toggleTabPickMode(msg.tabId, msg.tabUrl, s))
        .then(sendResponse);
      return true;
    }

    if (msg.type === "ext:tab-state") {
      if (!isExtensionPageSender(sender) || typeof msg.tabId !== "number") {
        sendResponse({
          injectable: false,
          active: false,
          embedded: false,
          enabled: true,
          showFloatingBar: true,
          autoSyncOffline: false,
        });
        return false;
      }
      void loadSettings()
        .then((s) => queryTabActiveState(msg.tabId, msg.tabUrl, s))
        .then(sendResponse);
      return true;
    }

    if (msg.type === "ext:update-settings") {
      if (!isExtensionPageSender(sender)) {
        sendResponse({
          injectable: false,
          active: false,
          embedded: false,
          enabled: true,
          showFloatingBar: true,
          autoSyncOffline: false,
        });
        return false;
      }
      const patch: Partial<ExtensionSettings> = {};
      if (typeof msg.enabled === "boolean") patch.enabled = msg.enabled;
      if (typeof msg.showFloatingBar === "boolean") {
        patch.showFloatingBar = msg.showFloatingBar;
      }
      if (typeof msg.autoSyncOffline === "boolean") {
        patch.autoSyncOffline = msg.autoSyncOffline;
      }
      if (Array.isArray(msg.allowedOrigins)) {
        patch.allowedOrigins = msg.allowedOrigins;
      }
      void updateExtensionSettings(patch, msg.tabId, msg.tabUrl).then(
        sendResponse
      );
      return true;
    }

    if (msg.type === "ext:set-site-enabled") {
      const fromExtPage = isExtensionPageSender(sender);
      const fromTab = isAuthorizedTabSender(sender);
      if (!fromExtPage && !fromTab) {
        sendResponse({ ok: false });
        return false;
      }
      if (fromTab) {
        const requested = extractSiteOrigin(msg.origin);
        const senderOrigin = extractSiteOrigin(sender.tab?.url);
        if (!requested || requested !== senderOrigin) {
          sendResponse({ ok: false });
          return false;
        }
      }
      void setSiteOriginAllowed(
        msg.origin,
        Boolean(msg.allowed),
        msg.tabId ?? sender.tab?.id,
        msg.tabUrl ?? sender.tab?.url
      ).then(sendResponse);
      return true;
    }

    if (msg.type === "ext:active-changed") {
      if (!isAuthorizedTabSender(sender)) {
        sendResponse({ ok: false });
        return false;
      }
      const tabId = sender.tab!.id!;
      void (async () => {
        const s = await loadSettings();
        if (s.enabled && msg.active) await injectPageHintExtractor(tabId);
        await setTabIcon(
          tabId,
          !s.enabled ? "disabled" : msg.active ? "active" : "default"
        );
        sendResponse({ ok: true });
      })();
      return true;
    }

    if (msg.type === "ext:embedded-detected") {
      if (!isAuthorizedTabSender(sender)) {
        sendResponse({ ok: false });
        return false;
      }
      const tabId = sender.tab!.id!;
      void loadSettings().then((s) =>
        setTabIcon(tabId, s.enabled ? "embedded" : "disabled").then(() =>
          sendResponse({ ok: true })
        )
      );
      return true;
    }

    if (msg.type === "ext:send-cue") {
      if (!isAuthorizedTabSender(sender)) {
        sendResponse({ ok: false, status: 403, error: "Unauthorized Cue sender" });
        return false;
      }
      if (!isValidCuePayload(msg.payload)) {
        sendResponse({ ok: false, status: 400, error: "Invalid Cue payload" });
        return false;
      }
      void (async () => {
        const s = await loadSettings();
        sendResponse(
          await sendCueToBridge(s.bridgeOrigin, msg.payload, s.bridgeToken)
        );
      })();
      return true;
    }

    if (msg.type === "ext:delete-cue") {
      if (!isAuthorizedTabSender(sender) && !isExtensionPageSender(sender)) {
        sendResponse({ ok: false, error: "Unauthorized" });
        return false;
      }
      void (async () => {
        const s = await loadSettings();
        sendResponse(
          await deleteCueFromBridge(s.bridgeOrigin, msg.cueId, s.bridgeToken)
        );
      })();
      return true;
    }

    if (msg.type === "ext:check-sse") {
      if (!isAuthorizedTabSender(sender) && !isExtensionPageSender(sender)) {
        sendResponse({ ok: false });
        return false;
      }
      void sseHub.verifyConnection().then(() => sendResponse({ ok: true }));
      return true;
    }

    if (msg.type === "ext:queue-offline-cue") {
      if (!isAuthorizedTabSender(sender) || !isValidCuePayload(msg.payload)) {
        sendResponse({ ok: false, queuedCount: 0 });
        return false;
      }
      void enqueueOfflineCue(msg.payload).then(async (res) => {
        await updateGlobalBadge(0, res.queuedCount);
        sendResponse(res);
      });
      return true;
    }

    if (msg.type === "ext:get-offline-queue") {
      if (!isAuthorizedTabSender(sender) && !isExtensionPageSender(sender)) {
        sendResponse({ count: 0 });
        return false;
      }
      void loadOfflineQueue().then((q) => sendResponse({ count: q.length }));
      return true;
    }

    if (msg.type === "ext:sync-offline-cues") {
      if (!isAuthorizedTabSender(sender) && !isExtensionPageSender(sender)) {
        sendResponse({ synced: 0, remaining: 0 });
        return false;
      }
      void (async () => {
        const s = await loadSettings();
        const res = await syncOfflineQueue(s.bridgeOrigin, s.bridgeToken);
        await updateGlobalBadge(0, res.remaining);
        sendResponse(res);
      })();
      return true;
    }

    if (msg.type === "ext:check-bridge") {
      if (!isExtensionPageSender(sender)) {
        sendResponse({
          ok: false,
          bridgeOrigin: DEFAULT_BRIDGE_ORIGIN,
          error: "Unauthorized sender",
        });
        return false;
      }
      void (async () => {
        const s = await loadSettings();
        const origin = normalizeBridgeOrigin(msg.bridgeOrigin || s.bridgeOrigin);
        const token =
          msg.bridgeToken !== undefined
            ? normalizeBridgeToken(msg.bridgeToken)
            : s.bridgeToken;
        sendResponse(await fetchBridgeState(origin, token));
      })();
      return true;
    }

    if (msg.type === "ext:get-all-notes") {
      if (!isExtensionPageSender(sender)) {
        sendResponse({ drafts: [] });
        return false;
      }
      void loadAllPageDrafts().then((drafts) => sendResponse({ drafts }));
      return true;
    }

    if (msg.type === "ext:save-page-draft") {
      if (!isAuthorizedTabSender(sender) || !isValidPageDraftRecord(msg.record)) {
        sendResponse({ ok: false });
        return false;
      }
      const requestedOrigin = extractSiteOrigin(msg.record.pageKey);
      const senderOrigin = extractSiteOrigin(sender.tab?.url);
      if (!requestedOrigin || requestedOrigin !== senderOrigin) {
        sendResponse({ ok: false });
        return false;
      }
      void savePageDraft(msg.record).then(() => sendResponse({ ok: true }));
      return true;
    }

    if (msg.type === "ext:delete-page-draft") {
      const fromExtPage = isExtensionPageSender(sender);
      const fromTab = isAuthorizedTabSender(sender);
      if (!fromExtPage && !fromTab) {
        sendResponse({ ok: false });
        return false;
      }
      if (fromTab) {
        const requestedOrigin = extractSiteOrigin(msg.pageKey);
        const senderOrigin = extractSiteOrigin(sender.tab?.url);
        if (!requestedOrigin || requestedOrigin !== senderOrigin) {
          sendResponse({ ok: false });
          return false;
        }
      }
      void deletePageDraft(msg.pageKey).then(() => sendResponse({ ok: true }));
      return true;
    }

    if (msg.type === "ext:focus-or-open-url") {
      if (!isExtensionPageSender(sender)) {
        sendResponse({ ok: false });
        return false;
      }
      void focusOrOpenUrl(msg.url).then(sendResponse);
      return true;
    }

    return false;
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === SSE_PORT_NAME) {
      const sender = port.sender;
      if (
        !sender ||
        (!isAuthorizedTabSender(sender) && !isExtensionPageSender(sender))
      ) {
        port.disconnect();
        return;
      }
      sseHub.attach(port);
    }
  });
}

if (typeof chrome !== "undefined" && Boolean(chrome.runtime?.onMessage)) {
  initBackground();
}
