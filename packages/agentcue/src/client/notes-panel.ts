// Card list renderers live in ./notes-panel-lists.ts; styles in ./notes-panel-styles.ts
import type { DaemonState, StoredCue } from "../shared/types.ts";
import type { ActivePin } from "./dom.ts";
import { normalizePageKey } from "./draft-store.ts";
import { hasActiveWatchers, type StatusView } from "./feedback.ts";
import { renderDraftList, renderSubmittedList } from "./notes-panel-lists.ts";
import type { SiteActivationOption } from "./transport.ts";

export { NOTES_PANEL_CSS } from "./notes-panel-styles.ts";

export type NotesPanelTab = "draft" | "submitted";

export interface NotesPanelSnapshot {
  connected: boolean;
  statusView: StatusView;
  serverState: DaemonState | null;
  pageKey: string;
  draftPins: ActivePin[];
  submittedCues: StoredCue[];
  canDeleteCue: boolean;
  projectRoot?: string;
}

export interface NotesPanelCallbacks {
  onFocusDraft: (pinId: string) => void;
  onDeleteDraft: (pinId: string) => void;
  onCopyAllDrafts: () => void;
  onClearAllDrafts: () => void;
  onForceSend: (triggerEvent?: Event) => void;
  onDeleteCue: (cueId: string) => void;
  onReopenCue: (cue: StoredCue) => void;
  onCopyText: (text: string) => Promise<boolean>;
  onOpenChange?: (open: boolean) => void;
}

export interface NotesPanelController {
  isOpen: () => boolean;
  open: (opts?: {
    tab?: NotesPanelTab;
    highlightCueId?: string | null;
    noAgentConfirm?: boolean;
  }) => void;
  close: () => void;
  toggle: (defaultTab?: NotesPanelTab) => void;
  render: (snapshot: NotesPanelSnapshot) => void;
  showUndoToast: (count: number, onUndo: () => void) => void;
  clearUndoToast: () => void;
  dispose: () => void;
}

export function createNotesPanel(opts: {
  panelEl: HTMLDivElement;
  undoToastEl: HTMLDivElement;
  siteActivation?: SiteActivationOption;
  callbacks: NotesPanelCallbacks;
}): NotesPanelController {
  const { panelEl, undoToastEl, siteActivation, callbacks } = opts;

  let open = false;
  let activeTab: NotesPanelTab = "draft";
  let highlightCueId: string | null = null;
  let showNoAgentConfirm = false;
  let lastSnapshot: NotesPanelSnapshot | null = null;
  let undoTimer: ReturnType<typeof setTimeout> | null = null;
  let undoHandler: (() => void) | null = null;

  function flashButton(btn: HTMLButtonElement, text = "Copied ✓") {
    const prev = btn.textContent;
    btn.textContent = text;
    setTimeout(() => {
      if (btn.textContent === text) btn.textContent = prev;
    }, 1200);
  }

  function clearUndoToast() {
    if (undoTimer) {
      clearTimeout(undoTimer);
      undoTimer = null;
    }
    undoHandler = null;
    undoToastEl.classList.remove("visible");
    undoToastEl.textContent = "";
  }

  function showUndoToast(count: number, onUndo: () => void) {
    clearUndoToast();
    undoHandler = onUndo;
    const text = document.createElement("span");
    text.textContent = `Cleared ${count} Pin(s)`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "notes-mini-btn primary";
    btn.textContent = "Undo";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const fn = undoHandler;
      clearUndoToast();
      fn?.();
    });
    undoToastEl.appendChild(text);
    undoToastEl.appendChild(btn);
    undoToastEl.classList.add("visible");
    undoTimer = setTimeout(() => clearUndoToast(), 5000);
  }

  function appendCommandRow(parent: HTMLDivElement, command: string) {
    const row = document.createElement("div");
    row.className = "notes-diag-row";
    const cmd = document.createElement("code");
    cmd.className = "notes-diag-cmd";
    cmd.textContent = command;
    const copyCmdBtn = document.createElement("button");
    copyCmdBtn.type = "button";
    copyCmdBtn.className = "notes-mini-btn";
    copyCmdBtn.textContent = "Copy";
    copyCmdBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void callbacks.onCopyText(command).then((ok) => {
        if (ok) flashButton(copyCmdBtn);
      });
    });
    row.appendChild(cmd);
    row.appendChild(copyCmdBtn);
    parent.appendChild(row);
  }

  function renderPanel() {
    panelEl.classList.toggle("open", open);
    if (!open || !lastSnapshot) return;

    const snap = lastSnapshot;
    const pageCues = snap.submittedCues
      .filter((c) => normalizePageKey(c.pageUrl) === snap.pageKey)
      .sort((a, b) => b.createdAt - a.createdAt);

    panelEl.textContent = "";

    const head = document.createElement("div");
    head.className = "notes-panel-head";
    const statusWrap = document.createElement("div");
    statusWrap.className = "notes-panel-status";
    const dot = document.createElement("span");
    dot.className = snap.statusView.dotClass;
    const title = document.createElement("span");
    title.textContent = snap.statusView.label;
    statusWrap.appendChild(dot);
    statusWrap.appendChild(title);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "notes-panel-close";
    closeBtn.title = "Close panel";
    closeBtn.textContent = "✕";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      close();
    });
    head.appendChild(statusWrap);
    head.appendChild(closeBtn);
    panelEl.appendChild(head);

    const diag = document.createElement("div");
    diag.className = `notes-diag${snap.statusView.stage === "no-agent" ? " warn" : ""}`;

    if (snap.statusView.stage === "no-agent") {
      const msg = document.createElement("div");
      msg.textContent =
        "Daemon online, but 0 Agents watching. Start a watcher so Cues are picked up:";
      diag.appendChild(msg);
      appendCommandRow(diag, "npx agentcue watch");
    } else if (snap.statusView.stage === "offline") {
      const msg = document.createElement("div");
      msg.textContent =
        "Local daemon offline. Drafts stay saved locally; Copy works anytime.";
      diag.appendChild(msg);
      appendCommandRow(diag, "npx agentcue serve");
    } else {
      const labels = Array.from(
        new Set(
          (snap.serverState?.watchers ?? []).map((w) => w.label || w.channel)
        )
      );
      if (labels.length > 0) {
        const list = document.createElement("div");
        list.className = "notes-agents-list";
        for (const label of labels) {
          const chip = document.createElement("span");
          chip.className = "notes-agent-chip";
          chip.textContent = `● ${label}`;
          list.appendChild(chip);
        }
        diag.appendChild(list);
      }
    }

    if (siteActivation && !siteActivation.isLocalhost) {
      const siteRow = document.createElement("div");
      siteRow.className = "notes-site-row";
      const siteText = document.createElement("span");
      const allowed = siteActivation.isAllowed();
      let hostLabel = siteActivation.origin;
      try {
        hostLabel = new URL(siteActivation.origin).host;
      } catch {
        // keep raw origin
      }
      siteText.textContent = allowed
        ? `Auto-enabled on ${hostLabel}`
        : `Temporary on ${hostLabel}`;
      const siteBtn = document.createElement("button");
      siteBtn.type = "button";
      siteBtn.className = "notes-mini-btn";
      siteBtn.textContent = allowed ? "Disable auto" : "Always enable";
      siteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        siteBtn.disabled = true;
        void siteActivation.setAllowed(!allowed).finally(() => {
          siteBtn.disabled = false;
          renderPanel();
        });
      });
      siteRow.appendChild(siteText);
      siteRow.appendChild(siteBtn);
      diag.appendChild(siteRow);
    }

    if (diag.children.length > 0) panelEl.appendChild(diag);

    if (showNoAgentConfirm && snap.connected && !hasActiveWatchers(snap.serverState)) {
      const confirm = document.createElement("div");
      confirm.className = "notes-confirm";
      confirm.id = "noAgentConfirm";
      const cTitle = document.createElement("div");
      cTitle.className = "notes-confirm-title";
      cTitle.textContent = "No Agent is watching right now";
      const cDesc = document.createElement("div");
      cDesc.className = "notes-confirm-desc";
      cDesc.textContent =
        "Queued Cues will wait until an Agent runs watch or MCP pull.";
      const actions = document.createElement("div");
      actions.className = "notes-confirm-actions";

      const queueBtn = document.createElement("button");
      queueBtn.type = "button";
      queueBtn.id = "confirmForceSendBtn";
      queueBtn.className = "notes-mini-btn primary";
      queueBtn.textContent = "Queue Anyway";
      queueBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        showNoAgentConfirm = false;
        callbacks.onForceSend(e);
      });

      const copyMdBtn = document.createElement("button");
      copyMdBtn.type = "button";
      copyMdBtn.className = "notes-mini-btn";
      copyMdBtn.textContent = "Copy Markdown";
      copyMdBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        showNoAgentConfirm = false;
        callbacks.onCopyAllDrafts();
        renderPanel();
      });

      const copyWatchBtn = document.createElement("button");
      copyWatchBtn.type = "button";
      copyWatchBtn.className = "notes-mini-btn";
      copyWatchBtn.textContent = "Copy watch cmd";
      copyWatchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void callbacks.onCopyText("npx agentcue watch").then((ok) => {
          if (ok) flashButton(copyWatchBtn);
        });
      });

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "notes-mini-btn";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        showNoAgentConfirm = false;
        renderPanel();
      });

      actions.appendChild(queueBtn);
      actions.appendChild(copyMdBtn);
      actions.appendChild(copyWatchBtn);
      actions.appendChild(cancelBtn);
      confirm.appendChild(cTitle);
      confirm.appendChild(cDesc);
      confirm.appendChild(actions);
      panelEl.appendChild(confirm);
    }

    const tabs = document.createElement("div");
    tabs.className = "notes-tabs";
    const draftTabBtn = document.createElement("button");
    draftTabBtn.type = "button";
    draftTabBtn.className = `notes-tab${activeTab === "draft" ? " active" : ""}`;
    draftTabBtn.textContent = `Draft (${snap.draftPins.length})`;
    draftTabBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      activeTab = "draft";
      highlightCueId = null;
      renderPanel();
    });

    const subTabBtn = document.createElement("button");
    subTabBtn.type = "button";
    subTabBtn.className = `notes-tab${activeTab === "submitted" ? " active" : ""}`;
    subTabBtn.textContent = `Submitted (${pageCues.length})`;
    subTabBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      activeTab = "submitted";
      renderPanel();
    });
    tabs.appendChild(draftTabBtn);
    tabs.appendChild(subTabBtn);
    panelEl.appendChild(tabs);

    const body = document.createElement("div");
    body.className = "notes-body";
    const listCallbacks = {
      onFocusDraft: callbacks.onFocusDraft,
      onDeleteDraft: callbacks.onDeleteDraft,
      onDeleteCue: callbacks.onDeleteCue,
      onReopenCue: callbacks.onReopenCue,
      onCopyText: callbacks.onCopyText,
      onFlashButton: flashButton,
      onSwitchToDraft: () => {
        activeTab = "draft";
        highlightCueId = null;
        renderPanel();
      },
    };
    if (activeTab === "draft") {
      renderDraftList(body, snap.draftPins, snap.projectRoot, listCallbacks);
    } else {
      renderSubmittedList(
        body,
        pageCues,
        highlightCueId,
        snap.canDeleteCue,
        listCallbacks
      );
    }
    panelEl.appendChild(body);

    if (activeTab === "draft" && snap.draftPins.length > 0) {
      const footer = document.createElement("div");
      footer.className = "notes-footer";
      const copyAllBtn = document.createElement("button");
      copyAllBtn.type = "button";
      copyAllBtn.className = "notes-mini-btn";
      copyAllBtn.textContent = "Copy All Markdown";
      copyAllBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        callbacks.onCopyAllDrafts();
        flashButton(copyAllBtn);
      });
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "notes-mini-btn danger";
      clearBtn.textContent = "Clear All";
      clearBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        callbacks.onClearAllDrafts();
      });
      footer.appendChild(copyAllBtn);
      footer.appendChild(clearBtn);
      panelEl.appendChild(footer);
    }
  }

  function openPanel(opts?: {
    tab?: NotesPanelTab;
    highlightCueId?: string | null;
    noAgentConfirm?: boolean;
  }) {
    if (opts?.tab) activeTab = opts.tab;
    if (opts?.highlightCueId !== undefined) highlightCueId = opts.highlightCueId;
    if (opts?.noAgentConfirm !== undefined) {
      showNoAgentConfirm = opts.noAgentConfirm;
    }
    open = true;
    renderPanel();
    callbacks.onOpenChange?.(true);
  }

  function close() {
    if (!open && !showNoAgentConfirm) return;
    open = false;
    showNoAgentConfirm = false;
    highlightCueId = null;
    panelEl.classList.remove("open");
    callbacks.onOpenChange?.(false);
  }

  function toggle(defaultTab?: NotesPanelTab) {
    if (open) close();
    else openPanel({ tab: defaultTab, noAgentConfirm: false });
  }

  return {
    isOpen: () => open,
    open: openPanel,
    close,
    toggle,
    render(snapshot: NotesPanelSnapshot) {
      lastSnapshot = snapshot;
      if (!snapshot.connected || hasActiveWatchers(snapshot.serverState)) showNoAgentConfirm = false;
      if (open) renderPanel();
    },
    showUndoToast,
    clearUndoToast,
    dispose() {
      clearUndoToast();
      open = false;
      showNoAgentConfirm = false;
    },
  };
}
