import type { DaemonState } from "../shared/types.ts";

export type ConnectionStage = "offline" | "no-agent" | "ready" | "working";

export interface StatusView {
  stage: ConnectionStage;
  dotClass: string;
  label: string;
  statusTip: string;
  compactText: string;
}

export function hasActiveWatchers(serverState: DaemonState | null): boolean {
  return (serverState?.watchers?.length ?? 0) > 0;
}

export function computeStatusView(
  connected: boolean,
  serverState: DaemonState | null,
  offlineQueueCount: number
): StatusView {
  if (!connected) {
    const queued = offlineQueueCount > 0 ? ` · ${offlineQueueCount} queued` : "";
    return {
      stage: "offline",
      dotClass: "status-dot offline",
      label: offlineQueueCount > 0 ? `Solo (${offlineQueueCount})` : "Solo",
      statusTip: `Daemon offline${queued} · Click for Notes & Diagnostics`,
      compactText: offlineQueueCount > 0 ? `${offlineQueueCount} queued` : "",
    };
  }
  const ack = serverState?.acknowledgedCount ?? 0;
  const pending = serverState?.pendingCount ?? 0;
  const watcherCount = serverState?.watchers?.length ?? 0;

  if (ack > 0) {
    const extra = pending > 0 ? ` +${pending}` : "";
    return {
      stage: "working",
      dotClass: "status-dot running",
      label: `Working (${ack}${extra})`,
      statusTip: `${ack} Cue(s) in progress${pending > 0 ? `, ${pending} pending` : ""} · Click for Notes`,
      compactText: `Working…`,
    };
  }

  if (watcherCount === 0) {
    if (pending > 0) {
      return {
        stage: "no-agent",
        dotClass: "status-dot warn",
        label: `${pending} pending`,
        statusTip: `${pending} Cue(s) waiting · No Agent watching (run npx agentcue watch)`,
        compactText: `${pending} pending`,
      };
    }
    return {
      stage: "no-agent",
      dotClass: "status-dot warn",
      label: "No Agent",
      statusTip: "Daemon online, but 0 Agents watching · Run npx agentcue watch",
      compactText: "No Agent",
    };
  }

  if (pending > 0) {
    return {
      stage: "ready",
      dotClass: "status-dot",
      label: `${pending} pending`,
      statusTip: `${pending} Cue(s) queued for ${watcherCount} active Agent(s) · Click for Notes`,
      compactText: `${pending} pending`,
    };
  }
  return {
    stage: "ready",
    dotClass: "status-dot",
    label: "Ready",
    statusTip: `Connected · ${watcherCount} Agent(s) watching · Click for Notes`,
    compactText: "",
  };
}

export interface FeedbackElements {
  copyBtn: HTMLButtonElement;
  sendBtn: HTMLButtonElement;
  launcherBtn: HTMLButtonElement;
  defaultSendTip: string;
  defaultLauncherTitle: string;
  onRenderControls: () => void;
}

export interface OverlayFeedbackController {
  flashCopied: (tip?: string, defaultTip?: string) => void;
  setSendFeedback: (kind: "sent" | "error", tip: string, ms: number) => void;
  setSendTip: (tip: string) => void;
  clearSendFeedback: () => void;
  scheduleSendCollapse: (delayMs: number, onCollapse: () => void) => void;
  cancelSendCollapse: () => void;
  flashLauncherDone: (summary: string) => void;
  isLauncherDoneActive: () => boolean;
  dispose: () => void;
}

export function createOverlayFeedback(
  el: FeedbackElements
): OverlayFeedbackController {
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let sendFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let sendCollapseTimer: ReturnType<typeof setTimeout> | null = null;
  let launcherDoneTimer: ReturnType<typeof setTimeout> | null = null;
  let launcherDoneActive = false;

  const clearSendFeedback = () => {
    if (sendFeedbackTimer) {
      clearTimeout(sendFeedbackTimer);
      sendFeedbackTimer = null;
    }
    el.sendBtn.classList.remove("sent", "error");
    el.sendBtn.setAttribute("data-tip", el.defaultSendTip);
  };

  const cancelSendCollapse = () => {
    if (sendCollapseTimer) {
      clearTimeout(sendCollapseTimer);
      sendCollapseTimer = null;
      clearSendFeedback();
    }
  };

  return {
    flashCopied(tip = "Copied ✓", defaultTip = "Copy Markdown · C") {
      if (copyTimer) clearTimeout(copyTimer);
      el.copyBtn.classList.add("copied");
      el.copyBtn.setAttribute("data-tip", tip);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        el.copyBtn.classList.remove("copied");
        el.copyBtn.setAttribute("data-tip", defaultTip);
      }, 1600);
    },

    setSendFeedback(kind, tip, ms) {
      if (sendFeedbackTimer) clearTimeout(sendFeedbackTimer);
      el.sendBtn.classList.remove("sent", "error");
      if (kind === "error") void el.sendBtn.offsetWidth;
      el.sendBtn.classList.add(kind);
      el.sendBtn.setAttribute("data-tip", tip);
      sendFeedbackTimer = setTimeout(() => {
        sendFeedbackTimer = null;
        el.sendBtn.classList.remove("sent", "error");
        el.sendBtn.setAttribute("data-tip", el.defaultSendTip);
      }, ms);
    },

    setSendTip(tip) {
      el.sendBtn.setAttribute("data-tip", tip);
    },

    clearSendFeedback,

    scheduleSendCollapse(delayMs, onCollapse) {
      if (sendCollapseTimer) clearTimeout(sendCollapseTimer);
      sendCollapseTimer = setTimeout(() => {
        sendCollapseTimer = null;
        clearSendFeedback();
        onCollapse();
      }, delayMs);
    },

    cancelSendCollapse,

    flashLauncherDone(summary) {
      if (launcherDoneTimer) clearTimeout(launcherDoneTimer);
      launcherDoneActive = true;
      el.launcherBtn.classList.add("done");
      el.launcherBtn.title = summary;
      el.onRenderControls();
      launcherDoneTimer = setTimeout(() => {
        launcherDoneTimer = null;
        launcherDoneActive = false;
        el.launcherBtn.classList.remove("done");
        el.launcherBtn.title = el.defaultLauncherTitle;
        el.onRenderControls();
      }, 2000);
    },

    isLauncherDoneActive: () => launcherDoneActive,

    dispose() {
      if (copyTimer) clearTimeout(copyTimer);
      if (sendFeedbackTimer) clearTimeout(sendFeedbackTimer);
      if (sendCollapseTimer) clearTimeout(sendCollapseTimer);
      if (launcherDoneTimer) clearTimeout(launcherDoneTimer);
      copyTimer = null;
      sendFeedbackTimer = null;
      sendCollapseTimer = null;
      launcherDoneTimer = null;
      launcherDoneActive = false;
    },
  };
}
