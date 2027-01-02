import {
  extractSiteOrigin,
  isInjectableTabUrl,
  isLocalhostUrl,
  isSiteAutoEnabled,
  type EmbeddedSdkSource,
  type ExtensionSettings,
  type TabStateResult,
  type TabToggleResult,
} from "./protocol.ts";

const DEFAULT_ICON_PATHS: Record<string, string> = {
  "16": "icons/icon-16.png",
  "32": "icons/icon-32.png",
  "48": "icons/icon-48.png",
  "128": "icons/icon-128.png",
};

const ACTIVE_ICON_PATHS: Record<string, string> = {
  "16": "icons/icon-active-16.png",
  "32": "icons/icon-active-32.png",
  "48": "icons/icon-active-48.png",
  "128": "icons/icon-active-128.png",
};

const DISABLED_ICON_PATHS: Record<string, string> = {
  "16": "icons/icon-disabled-16.png",
  "32": "icons/icon-disabled-32.png",
  "48": "icons/icon-disabled-48.png",
  "128": "icons/icon-disabled-128.png",
};

export type TabIconMode = "default" | "active" | "disabled" | "embedded";

export async function syncGlobalIcon(enabled: boolean): Promise<void> {
  try {
    await chrome.action.setIcon({
      path: enabled ? DEFAULT_ICON_PATHS : DISABLED_ICON_PATHS,
    });
    await chrome.action.setTitle?.({
      title: enabled ? "agentcue (Cmd/Ctrl+Shift+F)" : "agentcue · Disabled",
    });
  } catch {
    // ignore action errors
  }
}

export async function setTabIcon(
  tabId: number,
  mode: TabIconMode
): Promise<void> {
  const path =
    mode === "active"
      ? ACTIVE_ICON_PATHS
      : mode === "disabled" || mode === "embedded"
        ? DISABLED_ICON_PATHS
        : DEFAULT_ICON_PATHS;
  const title =
    mode === "active"
      ? "agentcue · Picking (Cmd/Ctrl+Shift+F)"
      : mode === "disabled"
        ? "agentcue · Disabled"
        : mode === "embedded"
          ? "agentcue · Embedded SDK detected (auto-disabled)"
          : "agentcue (Cmd/Ctrl+Shift+F)";
  try {
    await chrome.action.setIcon({ tabId, path });
    await chrome.action.setTitle?.({ tabId, title });
  } catch {
    // ignore if tab closed
  }
}

export async function injectPageHintExtractor(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["page.js"],
      world: "MAIN",
    });
  } catch {
    // Continue without framework hints if MAIN-world injection is restricted
  }
}

export async function detectEmbeddedPageSdk(
  tabId: number
): Promise<EmbeddedSdkSource | null> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: (): EmbeddedSdkSource | null => {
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
          if (
            el.shadowRoot !== null ||
            el.hasAttribute("data-agentcue-embedded")
          ) {
            return scriptSource ?? "sdk";
          }
        }
        return null;
      },
    });
    return (results?.[0]?.result as EmbeddedSdkSource | null) ?? null;
  } catch {
    return null;
  }
}

async function injectAndToggleOnTab(
  tabId: number,
  settings: ExtensionSettings
): Promise<{
  active: boolean;
  embedded?: boolean;
  embeddedSource?: EmbeddedSdkSource;
}> {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
    world: "ISOLATED",
  });
  await injectPageHintExtractor(tabId);
  const res = await chrome.tabs.sendMessage<{
    active?: boolean;
    embedded?: boolean;
    embeddedSource?: EmbeddedSdkSource;
  }>(tabId, {
    type: "ext:boot",
    bridgeOrigin: settings.bridgeOrigin,
    showFloatingBar: settings.showFloatingBar,
  });
  return {
    active: Boolean(res?.active),
    embedded: Boolean(res?.embedded),
    embeddedSource: res?.embeddedSource,
  };
}

export async function toggleTabPickMode(
  tabId: number,
  tabUrl: string | undefined,
  settings: ExtensionSettings
): Promise<TabToggleResult> {
  if (tabUrl !== undefined && !isInjectableTabUrl(tabUrl)) {
    return { ok: false, active: false, error: "Page is not injectable" };
  }
  const embeddedSource = await detectEmbeddedPageSdk(tabId);
  if (embeddedSource) {
    await setTabIcon(tabId, settings.enabled ? "embedded" : "disabled");
    return {
      ok: false,
      active: false,
      embedded: true,
      embeddedSource,
      error: "Page already embeds agentcue",
    };
  }
  if (!settings.enabled) {
    await setTabIcon(tabId, "disabled");
    return {
      ok: false,
      active: false,
      disabled: true,
      error: "Extension is disabled",
    };
  }
  try {
    const res = await injectAndToggleOnTab(tabId, settings);
    if (res.embedded) {
      await setTabIcon(tabId, "embedded");
      return {
        ok: false,
        active: false,
        embedded: true,
        embeddedSource: res.embeddedSource ?? "sdk",
        error: "Page already embeds agentcue",
      };
    }
    await setTabIcon(tabId, res.active ? "active" : "default");
    return { ok: true, active: res.active };
  } catch (err) {
    return {
      ok: false,
      active: false,
      error: err instanceof Error ? err.message : "Cannot access this page",
    };
  }
}

export function buildSiteMeta(
  tabUrl: string | undefined,
  settings: ExtensionSettings
) {
  const pageOrigin = extractSiteOrigin(tabUrl) ?? undefined;
  return {
    isLocalhost: isLocalhostUrl(tabUrl),
    siteAllowed: isSiteAutoEnabled(tabUrl, settings),
    ...(pageOrigin ? { pageOrigin } : {}),
  };
}

export async function queryTabActiveState(
  tabId: number,
  tabUrl: string | undefined,
  settings: ExtensionSettings
): Promise<TabStateResult> {
  const base = {
    enabled: settings.enabled,
    showFloatingBar: settings.showFloatingBar,
    autoSyncOffline: settings.autoSyncOffline,
    ...buildSiteMeta(tabUrl, settings),
  };
  if (!isInjectableTabUrl(tabUrl)) {
    await setTabIcon(tabId, settings.enabled ? "default" : "disabled");
    return { injectable: false, active: false, embedded: false, ...base };
  }
  const embeddedSource = await detectEmbeddedPageSdk(tabId);
  const embedded = Boolean(embeddedSource);
  if (!settings.enabled) {
    await setTabIcon(tabId, "disabled");
    return {
      injectable: true,
      active: false,
      embedded,
      ...(embeddedSource ? { embeddedSource } : {}),
      ...base,
    };
  }
  if (embeddedSource) {
    await setTabIcon(tabId, "embedded");
    return {
      injectable: true,
      active: false,
      embedded: true,
      embeddedSource,
      ...base,
    };
  }
  try {
    const res = await chrome.tabs.sendMessage<{
      active?: boolean;
      embedded?: boolean;
      embeddedSource?: EmbeddedSdkSource;
    }>(tabId, { type: "ext:get-state" });
    if (res?.embedded) {
      await setTabIcon(tabId, "embedded");
      return {
        injectable: true,
        active: false,
        embedded: true,
        embeddedSource: res.embeddedSource ?? "sdk",
        ...base,
      };
    }
    const active = Boolean(res?.active);
    await setTabIcon(tabId, active ? "active" : "default");
    return { injectable: true, active, embedded: false, ...base };
  } catch {
    await setTabIcon(tabId, "default");
    return { injectable: true, active: false, embedded: false, ...base };
  }
}

export async function focusOrOpenUrl(
  targetUrl: string
): Promise<{ ok: boolean }> {
  if (!isInjectableTabUrl(targetUrl)) return { ok: false };
  try {
    const tabs = await chrome.tabs.query({});
    const targetClean = targetUrl.split(/[?#]/)[0];
    const match = tabs.find(
      (t) =>
        typeof t.id === "number" &&
        typeof t.url === "string" &&
        (t.url === targetUrl || t.url.split(/[?#]/)[0] === targetClean)
    );
    if (match && typeof match.id === "number") {
      await chrome.tabs.update?.(match.id, { active: true });
      if (typeof match.windowId === "number") {
        await chrome.windows?.update?.(match.windowId, { focused: true });
      }
      return { ok: true };
    }
    await chrome.tabs.create?.({ url: targetUrl, active: true });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
