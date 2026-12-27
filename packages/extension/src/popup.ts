import {
  DEFAULT_BRIDGE_ORIGIN,
  DEFAULT_EXTENSION_SETTINGS,
  normalizeBridgeOrigin,
  normalizeBridgeToken,
  normalizeSettings,
  STORAGE_SETTINGS_KEY,
  type BridgeHealthResult,
  type EmbeddedSdkSource,
  type TabStateResult,
  type TabToggleResult,
} from "./protocol.ts";

const brandName = document.getElementById("brand-name") as HTMLSpanElement;
const envBadge = document.getElementById("env-badge") as HTMLSpanElement;
const toggleBtn = document.getElementById("toggle-pick-btn") as HTMLButtonElement;
const toggleLabel = document.getElementById("toggle-pick-label") as HTMLSpanElement;
const shortcutKbd = document.getElementById("shortcut-kbd") as HTMLSpanElement;
const extStateRow = document.getElementById("ext-state-row") as HTMLLabelElement;
const extStateText = document.getElementById("ext-state-text") as HTMLSpanElement;
const toggleEnabledSwitch = document.getElementById("toggle-enabled-switch") as HTMLInputElement;
const floatingBarRow = document.getElementById("floating-bar-row") as HTMLLabelElement;
const toggleFloatingSwitch = document.getElementById("toggle-floating-switch") as HTMLInputElement;
const autoSyncRow = document.getElementById("auto-sync-row") as HTMLLabelElement;
const toggleAutoSyncSwitch = document.getElementById("toggle-autosync-switch") as HTMLInputElement;
const conflictTip = document.getElementById("conflict-tip") as HTMLDivElement;
const originInput = document.getElementById("bridge-origin") as HTMLInputElement;
const tokenInput = document.getElementById("bridge-token") as HTMLInputElement;
const resetBtn = document.getElementById("reset-origin-btn") as HTMLButtonElement;
const saveBtn = document.getElementById("save-btn") as HTMLButtonElement;
const statusPill = document.getElementById("bridge-status-pill") as HTMLDivElement;
const statusText = document.getElementById("bridge-status-text") as HTMLSpanElement;
const detailsEl = document.getElementById("bridge-details") as HTMLDivElement;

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
let currentEnabled = true;
let currentShowFloatingBar = true;
let currentAutoSyncOffline = false;
let isConflictLocked = false;

function formatEmbeddedSource(source?: EmbeddedSdkSource): string {
  if (source === "vite") return "agentcue/vite";
  if (source === "script") return "agentcue script";
  return "embedded agentcue";
}

function renderBridgeDetails(lines: Array<[label: string, value: string]>) {
  detailsEl.textContent = "";
  lines.forEach(([label, value], idx) => {
    if (idx > 0) detailsEl.appendChild(document.createElement("br"));
    const strong = document.createElement("strong");
    strong.textContent = label;
    detailsEl.appendChild(strong);
    detailsEl.appendChild(document.createTextNode(value));
  });
}

function renderTabState(state: TabStateResult) {
  currentEnabled = state.enabled;
  currentShowFloatingBar = state.showFloatingBar;
  currentAutoSyncOffline = state.autoSyncOffline;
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

async function checkBridgeStatus(bridgeOrigin: string, bridgeToken?: string) {
  statusPill.className = "status-pill";
  statusText.textContent = "Checking…";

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

    const offlineCount = queueRes?.count ?? 0;

    if (res?.ok && res.state) {
      statusPill.className = "status-pill online";
      statusText.textContent = "Online";
      const watcherLabels = Array.from(
        new Set((res.state.watchers ?? []).map((w) => w.label || w.channel))
      );
      const lines: Array<[string, string]> = [
        ["Daemon: ", `v${res.state.version} · ${res.state.sessions.length} session(s)`],
        [
          "Queue: ",
          `${res.state.pendingCount} pending · ${res.state.acknowledgedCount} working`,
        ],
      ];
      if (watcherLabels.length > 0) {
        lines.push(["Agents: ", watcherLabels.join(", ")]);
      }
      if (offlineCount > 0) {
        lines.push(["Offline: ", `${offlineCount} queued (ready to sync)`]);
      }
      renderBridgeDetails(lines);
    } else {
      statusPill.className = "status-pill offline";
      statusText.textContent = "Solo";
      detailsEl.textContent = "";
      detailsEl.appendChild(document.createTextNode("Run "));
      const cmdStrong = document.createElement("strong");
      cmdStrong.textContent = "npx agentcue";
      detailsEl.appendChild(cmdStrong);
      detailsEl.appendChild(
        document.createTextNode(
          offlineCount > 0
            ? ` to sync ${offlineCount} queued Cue(s).`
            : " or connect via MCP. Offline solo queue & Copy work anytime."
        )
      );
    }
  } catch {
    statusPill.className = "status-pill offline";
    statusText.textContent = "Solo";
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
    await checkBridgeStatus(settings.bridgeOrigin, settings.bridgeToken);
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
  await chrome.storage.local.set({
    [STORAGE_SETTINGS_KEY]: {
      bridgeOrigin,
      bridgeToken,
      enabled: currentEnabled,
      showFloatingBar: currentShowFloatingBar,
      autoSyncOffline: currentAutoSyncOffline,
    },
  });
  const prevLabel = saveBtn.textContent;
  saveBtn.textContent = "✓";
  saveBtn.classList.add("saved");
  setTimeout(() => {
    saveBtn.textContent = prevLabel;
    saveBtn.classList.remove("saved");
  }, 1100);
  await checkBridgeStatus(bridgeOrigin, bridgeToken);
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

void Promise.all([loadTabState(), loadCurrentSettings()]);
