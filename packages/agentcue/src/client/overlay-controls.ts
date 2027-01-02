import {
  ICON_EYE,
  ICON_EYE_OFF,
  ICON_PAUSE,
  ICON_PICK,
  type ActivePin,
} from "./dom.ts";
import { normalizePageKey, tryResolvePinElement } from "./draft-store.ts";
import { hasActiveWatchers } from "./feedback.ts";
import type { DaemonState, StoredCue } from "../shared/types.ts";

export interface OverlayControlDom {
  launcherBtn: HTMLButtonElement;
  launcherCount: HTMLSpanElement;
  capsule: HTMLDivElement;
  pinsLayer: HTMLDivElement;
  pickBtn: HTMLButtonElement;
  notesBtn: HTMLButtonElement;
  notesBtnCount: HTMLSpanElement;
  hideBtn: HTMLButtonElement;
  sendBtn: HTMLButtonElement;
  sendCount: HTMLSpanElement;
  copyBtn: HTMLButtonElement;
  clearBtn: HTMLButtonElement;
  popInput: HTMLTextAreaElement;
  popSend: HTMLButtonElement;
}

export interface OverlayControlState {
  active: boolean;
  pickMode: boolean;
  markersHidden: boolean;
  connected: boolean;
  hideLauncherWhenIdle: boolean;
  launcherDoneActive: boolean;
  notesPanelOpen: boolean;
  offlineQueueCount: number;
  serverState: DaemonState | null;
  pins: ActivePin[];
  activePinId: string | null;
  submittedCues: StoredCue[];
  submittedBadgeCount: number;
  pageKey: string;
  modEnterLabel: string;
  defaultSendTip: string;
}

export function renderOverlayControls(
  el: OverlayControlDom,
  s: OverlayControlState
): void {
  const hasOpenSubmitted =
    (s.serverState?.pendingCount ?? 0) > 0 ||
    (s.serverState?.acknowledgedCount ?? 0) > 0;
  const hideLauncher =
    s.active ||
    (s.hideLauncherWhenIdle &&
      s.pins.length === 0 &&
      s.offlineQueueCount === 0 &&
      !hasOpenSubmitted &&
      !s.launcherDoneActive);
  el.launcherBtn.classList.toggle("hidden", hideLauncher);
  el.capsule.classList.toggle("expanded", s.active);
  el.pinsLayer.classList.toggle("hidden", s.markersHidden);

  const picking = s.active && s.pickMode;
  el.pickBtn.classList.toggle("pick-active", picking);
  el.pickBtn.innerHTML = picking ? ICON_PAUSE : ICON_PICK;
  el.pickBtn.setAttribute(
    "data-tip",
    picking ? "Pause Pick · P" : "Resume Pick · P"
  );
  document.documentElement.style.cursor = picking ? "crosshair" : "";

  const committedCount = s.pins.filter((p) => p.note.trim().length > 0).length;
  const draftHasText =
    s.activePinId !== null && el.popInput.value.trim().length > 0;
  const effectiveCount = draftHasText
    ? s.pins.filter(
        (p) => p.id !== s.activePinId && p.note.trim().length > 0
      ).length + 1
    : committedCount;

  const launcherBadgeNum = committedCount || s.offlineQueueCount;
  el.launcherCount.textContent = String(launcherBadgeNum);
  el.launcherCount.classList.toggle("visible", !s.active && launcherBadgeNum > 0);

  const pageCuesCount = s.submittedCues.filter(
    (c) => normalizePageKey(c.pageUrl) === s.pageKey
  ).length;
  const notesTotal = effectiveCount + pageCuesCount;
  el.notesBtnCount.textContent = notesTotal > 0 ? String(notesTotal) : "";
  el.notesBtn.classList.toggle("panel-open", s.notesPanelOpen);

  const hasAnyVisiblePins = s.pins.length > 0 || s.submittedBadgeCount > 0;
  el.hideBtn.innerHTML = s.markersHidden ? ICON_EYE_OFF : ICON_EYE;
  el.hideBtn.classList.toggle("hide-active", s.markersHidden);
  el.hideBtn.setAttribute(
    "data-tip",
    s.markersHidden ? "Show Pins · H" : "Hide Pins · H"
  );
  el.hideBtn.disabled = !hasAnyVisiblePins;

  const isNoAgent = s.connected && !hasActiveWatchers(s.serverState);
  el.sendCount.textContent = effectiveCount > 0 ? String(effectiveCount) : "";
  el.sendBtn.hidden = !s.connected;
  el.sendBtn.disabled = effectiveCount === 0;
  if (
    !el.sendBtn.classList.contains("sent") &&
    !el.sendBtn.classList.contains("error")
  ) {
    el.sendBtn.setAttribute(
      "data-tip",
      isNoAgent
        ? `No Agent watching · Click to queue or copy (${s.modEnterLabel})`
        : s.defaultSendTip
    );
  }
  el.copyBtn.disabled = effectiveCount === 0;
  el.clearBtn.disabled = s.pins.length === 0;
  el.popSend.textContent = !s.connected
    ? `Copy ${s.modEnterLabel}`
    : isNoAgent
      ? `Queue ${s.modEnterLabel}`
      : `Send ${s.modEnterLabel}`;
  if (!el.copyBtn.classList.contains("copied")) {
    el.copyBtn.setAttribute(
      "data-tip",
      s.connected
        ? "Copy Markdown · C"
        : `Copy Markdown · C / ${s.modEnterLabel}`
    );
  }
}

export function buildDraftPinsFromCue(cue: StoredCue): ActivePin[] {
  return cue.pins.map((p) => {
    const el = tryResolvePinElement(p.context.selector);
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      el,
      detached: !el,
      relX: 0.5,
      relY: 0.5,
      note: p.note,
      context: p.context,
    };
  });
}

export function focusAndScrollDraftPin(pin: ActivePin): void {
  if (!pin.el || !pin.el.isConnected) {
    const re = tryResolvePinElement(pin.context.selector);
    pin.el = re;
    pin.detached = !re;
  }
  if (pin.el && "scrollIntoView" in pin.el) {
    try {
      (pin.el as HTMLElement).scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    } catch {
      // ignore scroll errors in mock DOM
    }
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function subscribeOverlayTransport(
  transport: import("./transport.ts").BridgeTransport,
  handlers: {
    onOpen: () => void;
    onEvent: (event: import("../shared/types.ts").ServerEvent) => void;
    onError: () => void;
    onOfflineCount: (count: number) => void;
  }
): () => void {
  const unsubEvents = transport.subscribeEvents({
    onOpen: handlers.onOpen,
    onEvent: handlers.onEvent,
    onError: handlers.onError,
  });
  let unsubOffline: (() => void) | null = null;
  if (transport.getOfflineQueueCount) {
    void transport.getOfflineQueueCount().then(handlers.onOfflineCount);
  }
  if (transport.subscribeOfflineQueue) {
    unsubOffline = transport.subscribeOfflineQueue(handlers.onOfflineCount);
  }
  return () => {
    unsubEvents();
    unsubOffline?.();
  };
}

export function applyStatusDom(
  el: {
    statusDot: HTMLSpanElement;
    launcherDot: HTMLSpanElement;
    statusLabel: HTMLSpanElement;
    statusPill: HTMLButtonElement;
    launcherText: HTMLSpanElement;
    syncBtn: HTMLButtonElement;
    sendBtn: HTMLButtonElement;
  },
  view: import("./feedback.ts").StatusView,
  opts: { connected: boolean; offlineQueueCount: number; canSyncOffline: boolean }
): void {
  el.statusDot.className = view.dotClass;
  el.launcherDot.className = view.dotClass;
  el.statusLabel.textContent = view.label;
  el.statusPill.setAttribute("data-tip", view.statusTip);
  el.launcherText.textContent = view.compactText;
  el.syncBtn.hidden = !(
    opts.connected &&
    opts.offlineQueueCount > 0 &&
    opts.canSyncOffline
  );
  el.syncBtn.textContent = `Sync ${opts.offlineQueueCount}`;
  el.sendBtn.classList.toggle("warn-agent", view.stage === "no-agent");
}
