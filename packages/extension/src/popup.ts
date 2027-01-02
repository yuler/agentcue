// Cross-tab Notes overview renderer lives in ./popup-notes.ts
import { computeStatusView } from "../../agentcue/src/client/feedback.ts";
import {
  applyServerEvent,
  type PageDraftRecord,
} from "../../agentcue/src/client/transport.ts";
import type { DaemonState, StoredCue } from "../../agentcue/src/shared/types.ts";
import { renderPopupNotesOverview } from "./popup-notes.ts";
import {
  DEFAULT_BRIDGE_ORIGIN,
  DEFAULT_EXTENSION_SETTINGS,
  normalizeBridgeOrigin,
  normalizeBridgeToken,
  normalizeSettings,
  SSE_PORT_NAME,
  STORAGE_DRAFTS_KEY,
  STORAGE_OFFLINE_QUEUE_KEY,
  STORAGE_SETTINGS_KEY,
  type AllNotesResult,
  type BridgeHealthResult,
  type EmbeddedSdkSource,
  type SsePortMessage,
  type TabStateResult,
  type TabToggleResult,
} from "./protocol.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const brandName = $<HTMLSpanElement>("brand-name");
const envBadge = $<HTMLSpanElement>("env-badge");
const toggleBtn = $<HTMLButtonElement>("toggle-pick-btn");
const toggleLabel = $<HTMLSpanElement>("toggle-pick-label");
const shortcutKbd = $<HTMLSpanElement>("shortcut-kbd");
const localhostSiteRow = $<HTMLDivElement>("localhost-site-row");
const localhostSiteLabel = $<HTMLSpanElement>("localhost-site-label");
const siteAllowRow = $<HTMLLabelElement>("site-allow-row");
const siteAllowLabel = $<HTMLSpanElement>("site-allow-label");
const toggleSiteSwitch = $<HTMLInputElement>("toggle-site-switch");
const extStateRow = $<HTMLLabelElement>("ext-state-row");
const extStateText = $<HTMLSpanElement>("ext-state-text");
const toggleEnabledSwitch = $<HTMLInputElement>("toggle-enabled-switch");
const floatingBarRow = $<HTMLLabelElement>("floating-bar-row");
const toggleFloatingSwitch = $<HTMLInputElement>("toggle-floating-switch");
const autoSyncRow = $<HTMLLabelElement>("auto-sync-row");
const toggleAutoSyncSwitch = $<HTMLInputElement>("toggle-autosync-switch");
const conflictTip = $<HTMLDivElement>("conflict-tip");
const originInput = $<HTMLInputElement>("bridge-origin");
const tokenInput = $<HTMLInputElement>("bridge-token");
const resetBtn = $<HTMLButtonElement>("reset-origin-btn");
const saveBtn = $<HTMLButtonElement>("save-btn");
const statusPill = $<HTMLDivElement>("bridge-status-pill");
const statusText = $<HTMLSpanElement>("bridge-status-text");
const detailsEl = $<HTMLDivElement>("bridge-details");
const notesListEl = $<HTMLDivElement>("notes-overview-list");
const notesTotalCountEl = $<HTMLSpanElement>("notes-total-count");

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
shortcutKbd.textContent = isMac ? "⌘⇧F" : "Ctrl+Shift+F";

const manifest = chrome.runtime.getManifest?.();
const isDevBuild = Boolean(
  manifest?.short_name?.includes("(Dev)") ||
    manifest?.short_name?.includes("(local)") ||
    manifest?.version_name?.includes("dev") ||
    manifest?.version_name?.includes("local")
);
brandName.textContent = isDevBuild ? "agentcue (Dev)" : "agentcue";
if (manifest?.version) {
  envBadge.textContent = `v${manifest.version}`;
  envBadge.classList.toggle("local", isDevBuild);
  envBadge.hidden = false;
}

let currentTabId: number | null = null;
let currentTabUrl: string | undefined;
let currentPageOrigin: string | undefined;
let currentEnabled = true;
let currentShowFloatingBar = true;
let currentAutoSyncOffline = false;
let isConflictLocked = false;

let bridgeConnected = false;
let bridgeState: DaemonState | null = null;
let liveCues: StoredCue[] = [];
let allDrafts: PageDraftRecord[] = [];
let offlineCount = 0;

function formatEmbeddedSource(source?: EmbeddedSdkSource): string {
  if (source === "vite") return "agentcue/vite";
  if (source === "script") return "agentcue script";
  return "embedded agentcue";
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function appendCopyCmdRow(parent: HTMLElement, command: string) {
  const row = document.createElement("div");
  row.className = "cmd-row";
  const code = document.createElement("code");
  code.className = "cmd-code";
  code.textContent = command;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "mini-btn";
  btn.textContent = "Copy";
  btn.addEventListener("click", () => {
    void copyText(command).then((ok) => {
      if (!ok) return;
      btn.textContent = "Copied ✓";
      setTimeout(() => {
        btn.textContent = "Copy";
      }, 1100);
    });
  });
  row.appendChild(code);
  row.appendChild(btn);
  parent.appendChild(row);
}

function renderBridgeView() {
  const view = computeStatusView(bridgeConnected, bridgeState, offlineCount);
  statusText.textContent = view.label;
  if (view.stage === "ready") statusPill.className = "status-pill online";
  else if (view.stage === "working") statusPill.className = "status-pill working";
  else if (view.stage === "no-agent") statusPill.className = "status-pill warn";
  else statusPill.className = "status-pill offline";

  detailsEl.classList.toggle("warn", view.stage === "no-agent");
  detailsEl.textContent = "";

  if (!bridgeConnected || !bridgeState) {
    const line = document.createElement("div");
    line.textContent =
      offlineCount > 0
        ? `Daemon offline · ${offlineCount} queued Cue(s) ready when online.`
        : "Local daemon offline. Drafts stay saved locally; Copy works anytime.";
    detailsEl.appendChild(line);
    appendCopyCmdRow(detailsEl, "npx agentcue serve");
    return;
  }

  const watcherLabels = Array.from(
    new Set((bridgeState.watchers ?? []).map((w) => w.label || w.channel))
  );
  const metaLine = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = `Daemon v${bridgeState.version}`;
  metaLine.appendChild(strong);
  metaLine.appendChild(
    document.createTextNode(
      ` · ${bridgeState.pendingCount} pending · ${bridgeState.acknowledgedCount} working`
    )
  );
  detailsEl.appendChild(metaLine);

  if (watcherLabels.length > 0) {
    const agentsLine = document.createElement("div");
    const aStrong = document.createElement("strong");
    aStrong.textContent = "Agents: ";
    agentsLine.appendChild(aStrong);
    agentsLine.appendChild(document.createTextNode(watcherLabels.join(", ")));
    detailsEl.appendChild(agentsLine);
  } else {
    const warnLine = document.createElement("div");
    warnLine.textContent =
      "0 Agents watching — Cues will wait in queue until a watcher runs:";
    detailsEl.appendChild(warnLine);
    appendCopyCmdRow(detailsEl, "npx agentcue watch");
  }

  if (offlineCount > 0) {
    const offLine = document.createElement("div");
    offLine.textContent = `Offline queue: ${offlineCount} ready to sync`;
    detailsEl.appendChild(offLine);
  }
}

function renderNotesSection() {
  renderPopupNotesOverview(
    notesListEl,
    notesTotalCountEl,
    allDrafts,
    liveCues,
    {
      onFocusUrl: (url) => {
        void chrome.runtime
          .sendMessage({ type: "ext:focus-or-open-url", url })
          .then(() => window.close());
      },
      onCopyText: copyText,
      onDeleteDraft: async (pageKey) => {
        await chrome.runtime.sendMessage({
          type: "ext:delete-page-draft",
          pageKey,
        });
        await loadAllDrafts();
      },
      onDeleteCue: async (cueId) => {
        const res = await chrome.runtime.sendMessage<{ ok?: boolean }>({
          type: "ext:delete-cue",
          cueId,
        });
        if (res?.ok) {
          liveCues = liveCues.filter((c) => c.id !== cueId);
          renderNotesSection();
        }
      },
    }
  );
}

function renderTabState(state: TabStateResult) {
  currentEnabled = state.enabled;
  currentShowFloatingBar = state.showFloatingBar;
  currentAutoSyncOffline = state.autoSyncOffline;
  currentPageOrigin = state.pageOrigin;
  isConflictLocked = state.embedded;

  const effectiveEnabled = state.enabled && !state.embedded;
  toggleBtn.hidden = !effectiveEnabled;
  if (effectiveEnabled) {
    toggleBtn.disabled = !state.injectable;
    toggleBtn.classList.toggle("active", state.injectable && state.active);
    shortcutKbd.hidden = !state.injectable;
    toggleLabel.textContent = !state.injectable
      ? "Unavailable on this page"
      : state.active
        ? "Stop Picking"
        : "Start Picking";
  }

  const showSiteControls =
    effectiveEnabled && state.injectable && Boolean(state.pageOrigin);
  if (showSiteControls && state.isLocalhost) {
    localhostSiteRow.hidden = false;
    siteAllowRow.hidden = true;
    try {
      localhostSiteLabel.textContent = new URL(state.pageOrigin!).host;
    } catch {
      localhostSiteLabel.textContent = "localhost";
    }
  } else if (showSiteControls && state.pageOrigin) {
    localhostSiteRow.hidden = true;
    siteAllowRow.hidden = false;
    let host = state.pageOrigin;
    try {
      host = new URL(state.pageOrigin).host;
    } catch {
      // keep raw
    }
    siteAllowLabel.textContent = `Always enable on ${host}`;
    toggleSiteSwitch.checked = Boolean(state.siteAllowed);
  } else {
    localhostSiteRow.hidden = true;
    siteAllowRow.hidden = true;
  }

  extStateRow.classList.toggle("disabled", !effectiveEnabled);
  extStateRow.classList.toggle("locked", state.embedded);
  toggleEnabledSwitch.checked = effectiveEnabled;
  toggleEnabledSwitch.disabled = state.embedded;
  extStateText.textContent = effectiveEnabled
    ? "Extension enabled"
    : "Extension disabled";

  floatingBarRow.hidden = !effectiveEnabled;
  toggleFloatingSwitch.checked = state.showFloatingBar;
  autoSyncRow.hidden = !effectiveEnabled;
  toggleAutoSyncSwitch.checked = state.autoSyncOffline;

  if (state.embedded) {
    conflictTip.textContent = `Detected ${formatEmbeddedSource(state.embeddedSource)} on this page — auto-disabled.`;
    conflictTip.hidden = false;
  } else {
    conflictTip.hidden = true;
  }
}

async function loadAllDrafts() {
  try {
    const res = await chrome.runtime.sendMessage<AllNotesResult>({
      type: "ext:get-all-notes",
    });
    allDrafts = Array.isArray(res?.drafts) ? res.drafts : [];
  } catch {
    allDrafts = [];
  }
  renderNotesSection();
}

async function refreshBridgeOnce(bridgeOrigin: string, bridgeToken?: string) {
  try {
    const [res, queueRes] = await Promise.all([
      chrome.runtime.sendMessage<BridgeHealthResult>({
        type: "ext:check-bridge",
        bridgeOrigin,
        bridgeToken,
      }),
      chrome.runtime
        .sendMessage<{ count: number }>({ type: "ext:get-offline-queue" })
        .catch(() => ({ count: 0 })),
    ]);
    offlineCount = queueRes?.count ?? 0;
    if (res?.ok && res.state) {
      bridgeConnected = true;
      bridgeState = res.state;
      liveCues = Array.isArray(res.state.cues) ? res.state.cues : [];
    } else {
      bridgeConnected = false;
      bridgeState = null;
      liveCues = [];
    }
  } catch {
    bridgeConnected = false;
    bridgeState = null;
    liveCues = [];
  }
  renderBridgeView();
  renderNotesSection();
}

function subscribeLiveBridge() {
  try {
    const port = chrome.runtime.connect({ name: SSE_PORT_NAME });
    port.onMessage.addListener((raw) => {
      const msg = raw as SsePortMessage;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "sse:open") {
        bridgeConnected = true;
        renderBridgeView();
      } else if (msg.type === "sse:error") {
        bridgeConnected = false;
        bridgeState = null;
        liveCues = [];
        renderBridgeView();
        renderNotesSection();
      } else if (msg.type === "sse:event") {
        bridgeConnected = true;
        const applied = applyServerEvent(
          { serverState: bridgeState, submittedCues: liveCues },
          msg.event
        );
        bridgeState = applied.snapshot.serverState;
        liveCues = applied.snapshot.submittedCues;
        renderBridgeView();
        renderNotesSection();
      }
    });
    void chrome.runtime.sendMessage({ type: "ext:check-sse" }).catch(() => {});
  } catch {
    // Fallback to one-shot bridge check
  }
}

async function loadTabState() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (typeof tab?.id !== "number") {
      renderTabState({
        injectable: false,
        active: false,
        embedded: false,
        enabled: currentEnabled,
        showFloatingBar: currentShowFloatingBar,
        autoSyncOffline: currentAutoSyncOffline,
      });
      return;
    }
    currentTabId = tab.id;
    currentTabUrl = tab.url;
    const state = await chrome.runtime.sendMessage<TabStateResult>({
      type: "ext:tab-state",
      tabId: tab.id,
      tabUrl: tab.url,
    });
    renderTabState(
      state ?? {
        injectable: false,
        active: false,
        embedded: false,
        enabled: currentEnabled,
        showFloatingBar: currentShowFloatingBar,
        autoSyncOffline: currentAutoSyncOffline,
      }
    );
  } catch {
    renderTabState({
      injectable: false,
      active: false,
      embedded: false,
      enabled: currentEnabled,
      showFloatingBar: currentShowFloatingBar,
      autoSyncOffline: currentAutoSyncOffline,
    });
  }
}

async function loadCurrentSettings() {
  try {
    const stored = await chrome.storage.local.get(STORAGE_SETTINGS_KEY);
    const settings = normalizeSettings(stored[STORAGE_SETTINGS_KEY]);
    currentEnabled = settings.enabled;
    currentShowFloatingBar = settings.showFloatingBar;
    currentAutoSyncOffline = settings.autoSyncOffline;
    originInput.value = settings.bridgeOrigin;
    tokenInput.value = settings.bridgeToken;
    await refreshBridgeOnce(settings.bridgeOrigin, settings.bridgeToken);
  } catch {
    originInput.value = DEFAULT_EXTENSION_SETTINGS.bridgeOrigin;
    tokenInput.value = DEFAULT_EXTENSION_SETTINGS.bridgeToken;
  }
}

async function persistOrigin() {
  const bridgeOrigin = normalizeBridgeOrigin(originInput.value);
  const bridgeToken = normalizeBridgeToken(tokenInput.value);
  originInput.value = bridgeOrigin;
  tokenInput.value = bridgeToken;
  const stored = await chrome.storage.local.get(STORAGE_SETTINGS_KEY);
  const current = normalizeSettings(stored[STORAGE_SETTINGS_KEY]);
  await chrome.storage.local.set({
    [STORAGE_SETTINGS_KEY]: {
      ...current,
      bridgeOrigin,
      bridgeToken,
    },
  });
  const prevLabel = saveBtn.textContent;
  saveBtn.textContent = "✓";
  saveBtn.classList.add("saved");
  setTimeout(() => {
    saveBtn.textContent = prevLabel;
    saveBtn.classList.remove("saved");
  }, 1100);
  await refreshBridgeOnce(bridgeOrigin, bridgeToken);
}

toggleBtn.addEventListener("click", () => {
  if (currentTabId === null || toggleBtn.disabled) return;
  void (async () => {
    const res = await chrome.runtime.sendMessage<TabToggleResult>({
      type: "ext:toggle-tab",
      tabId: currentTabId,
      tabUrl: currentTabUrl,
    });
    if (res?.ok) window.close();
    else await loadTabState();
  })();
});

toggleSiteSwitch.addEventListener("change", () => {
  if (!currentPageOrigin) return;
  const allowed = toggleSiteSwitch.checked;
  toggleSiteSwitch.disabled = true;
  void (async () => {
    try {
      const state = await chrome.runtime.sendMessage<TabStateResult>({
        type: "ext:set-site-enabled",
        origin: currentPageOrigin,
        allowed,
        tabId: currentTabId ?? undefined,
        tabUrl: currentTabUrl,
      });
      if (state) renderTabState(state);
      else await loadTabState();
    } finally {
      toggleSiteSwitch.disabled = false;
    }
  })();
});

toggleEnabledSwitch.addEventListener("change", () => {
  if (isConflictLocked) {
    toggleEnabledSwitch.checked = false;
    return;
  }
  const nextEnabled = toggleEnabledSwitch.checked;
  toggleEnabledSwitch.disabled = true;
  void (async () => {
    try {
      const state = await chrome.runtime.sendMessage<TabStateResult>({
        type: "ext:update-settings",
        enabled: nextEnabled,
        tabId: currentTabId ?? undefined,
        tabUrl: currentTabUrl,
      });
      if (state) renderTabState(state);
      else await loadTabState();
    } finally {
      if (!isConflictLocked) toggleEnabledSwitch.disabled = false;
    }
  })();
});

toggleFloatingSwitch.addEventListener("change", () => {
  const nextShow = toggleFloatingSwitch.checked;
  toggleFloatingSwitch.disabled = true;
  void (async () => {
    try {
      const state = await chrome.runtime.sendMessage<TabStateResult>({
        type: "ext:update-settings",
        showFloatingBar: nextShow,
        tabId: currentTabId ?? undefined,
        tabUrl: currentTabUrl,
      });
      if (state) renderTabState(state);
      else await loadTabState();
    } finally {
      toggleFloatingSwitch.disabled = false;
    }
  })();
});

toggleAutoSyncSwitch.addEventListener("change", () => {
  const nextAuto = toggleAutoSyncSwitch.checked;
  toggleAutoSyncSwitch.disabled = true;
  void (async () => {
    try {
      const state = await chrome.runtime.sendMessage<TabStateResult>({
        type: "ext:update-settings",
        autoSyncOffline: nextAuto,
        tabId: currentTabId ?? undefined,
        tabUrl: currentTabUrl,
      });
      if (state) renderTabState(state);
      else await loadTabState();
    } finally {
      toggleAutoSyncSwitch.disabled = false;
    }
  })();
});

saveBtn.addEventListener("click", () => void persistOrigin());
originInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void persistOrigin();
  }
});
tokenInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void persistOrigin();
  }
});
resetBtn.addEventListener("click", () => {
  originInput.value = DEFAULT_BRIDGE_ORIGIN;
  tokenInput.value = "";
  void persistOrigin();
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes[STORAGE_DRAFTS_KEY]) void loadAllDrafts();
  if (changes[STORAGE_OFFLINE_QUEUE_KEY]) {
    const next = changes[STORAGE_OFFLINE_QUEUE_KEY].newValue;
    offlineCount = Array.isArray(next) ? next.length : 0;
    renderBridgeView();
  }
});

subscribeLiveBridge();
void Promise.all([loadTabState(), loadCurrentSettings(), loadAllDrafts()]);
