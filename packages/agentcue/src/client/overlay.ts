// Draft persistence lives in ./draft-store.ts; Notes panel in ./notes-panel.ts; controls in ./overlay-controls.ts; window bindings in ./overlay-events.ts
import {
  buildCuePayload,
  createOverlayDom,
  isMacPlatform,
  positionPopoverEl,
  renderHoverElements,
  syncBadgeDom,
  syncSubmittedPinBadges,
  type ActivePin,
} from "./dom.ts";
import { createChannelPicker } from "./channel-picker.ts";
import {
  createDraftSyncController,
  createLocalStorageDraftAdapter,
  mergeActivePins,
} from "./draft-store.ts";
import {
  computeStatusView,
  createOverlayFeedback,
  hasActiveWatchers,
} from "./feedback.ts";
import { createHoverNav } from "./hover-nav.ts";
import { createNotesPanel } from "./notes-panel.ts";
import {
  applyStatusDom,
  buildDraftPinsFromCue,
  copyToClipboard,
  focusAndScrollDraftPin,
  renderOverlayControls,
  subscribeOverlayTransport,
} from "./overlay-controls.ts";
import { bindOverlayWindowEvents } from "./overlay-events.ts";
import { bindPopoverInputEvents } from "./shortcuts.ts";
import { createToolbarPositionController } from "./toolbar-position.ts";
import {
  applyServerEvent,
  createHttpBridgeTransport,
  upsertSubmittedCue,
  type MountOverlayOptions,
  type OverlayInstance,
} from "./transport.ts";
import { formatCuePrompt } from "../shared/prompt.ts";
import type { DaemonState, ServerEvent, StoredCue } from "../shared/types.ts";

export type { MountOverlayOptions, OverlayInstance };

export function mountOverlay(
  serverOrigin: string,
  options?: MountOverlayOptions
): OverlayInstance {
  const transport = options?.transport ?? createHttpBridgeTransport(serverOrigin);
  const projectRoot = options?.projectRoot;
  const requireTrustedSend = options?.requireTrustedSend ?? false;
  const resolveFrameworkHints = options?.resolveFrameworkHints;
  let hideLauncherWhenIdle = options?.hideLauncherWhenIdle ?? false;
  const onActiveChange = options?.onActiveChange;
  const isMac = isMacPlatform();
  const modEnterLabel = isMac ? "⌘↵" : "Ctrl+↵";
  const activateKeyLabel = isMac ? "⌘⇧F" : "Ctrl+Shift+F";
  const defaultSendTip = `Send Cue · S / ${modEnterLabel}`;
  const defaultLauncherTitle = `Activate agentcue (${activateKeyLabel})`;

  const dom = createOverlayDom(
    modEnterLabel,
    activateKeyLabel,
    options?.shadowMode ?? "open"
  );
  const {
    host, hoverBox, hoverTag, pinsLayer, popover, popNum, popSel, popDelete,
    popInput, popSave, popSend, launcherBtn, capsuleWrap,
    notesPanel: notesPanelEl, undoToast, notesBtn, dragGrip, capsule,
    statusPill, syncBtn, pickBtn, hideBtn, copyBtn, clearBtn, sendBtn,
    channelWrap, channelPill, channelDot, channelLabel, channelMenu,
    collapseBtn,
  } = dom;

  let active = false;
  let pickMode = false;
  let markersHidden = false;
  let connected = false;
  let offlineQueueCount = 0;

  let serverState: DaemonState | null = null;
  let submittedCues: StoredCue[] = [];
  let pins: ActivePin[] = [];
  const badgeEls = new Map<string, HTMLDivElement>();
  const submittedEls = new Map<string, HTMLDivElement>();
  let activePinId: string | null = null;
  let hoveredEl: Element | null = null;
  const hoverNav = createHoverNav(host);

  const feedback = createOverlayFeedback({
    copyBtn,
    sendBtn,
    launcherBtn,
    defaultSendTip,
    defaultLauncherTitle,
    onRenderControls: () => renderControls(),
  });

  const channelPicker = createChannelPicker({
    elements: {
      wrap: channelWrap,
      pillBtn: channelPill,
      dotEl: channelDot,
      labelEl: channelLabel,
      menuEl: channelMenu,
    },
    pageOrigin: window.location.origin,
  });

  const toolbarPosition = createToolbarPositionController({
    capsuleWrap,
    launcherBtn,
    capsule,
    dragGrip,
    channelMenu,
    isActive: () => active,
    onDragStart: () => {
      channelPicker.closeMenu();
      updateHoverBox(null);
    },
  });

  const draftAdapter =
    options?.draftStorage !== undefined
      ? options.draftStorage
      : createLocalStorageDraftAdapter();

  const liveDraftSnapshot = () =>
    activePinId ? { pinId: activePinId, note: popInput.value } : null;

  function applyLoadedDrafts(loaded: ActivePin[]) {
    if (loaded.length === 0) return;
    const hadLocal = pins.length > 0;
    pins = mergeActivePins(loaded, pins);
    if (hadLocal) void draftSync.saveNow(pins, liveDraftSnapshot());
    renderPins();
    renderStatus();
  }

  const draftSync = createDraftSyncController({
    adapter: draftAdapter,
    onBeforeRouteLeave: () => ({
      pins: pins.slice(),
      liveDraft: liveDraftSnapshot(),
    }),
    onRouteChangeStart: () => {
      activePinId = null;
      popover.classList.remove("visible");
      notesPanel.clearUndoToast();
      pins = [];
      renderPins();
      renderStatus();
    },
    onRouteLoaded: (_nextKey, loaded) => applyLoadedDrafts(loaded),
    onExternalSync: (_pageKey, incomingPins) => {
      if (activePinId && !incomingPins.some((p) => p.id === activePinId)) {
        activePinId = null;
        popover.classList.remove("visible");
      }
      if (incomingPins.length === 0) notesPanel.clearUndoToast();
      pins = incomingPins;
      renderPins();
      renderStatus();
    },
  });

  const notesPanel = createNotesPanel({
    panelEl: notesPanelEl,
    undoToastEl: undoToast,
    siteActivation: options?.siteActivation,
    callbacks: {
      onFocusDraft: (pinId) => {
        const pin = pins.find((p) => p.id === pinId);
        if (!pin) return;
        focusAndScrollDraftPin(pin);
        notesPanel.close();
        if (!active) setActive(true);
        openPopover(pinId);
      },
      onDeleteDraft: (pinId) => {
        if (activePinId === pinId) {
          activePinId = null;
          popover.classList.remove("visible");
        }
        pins = pins.filter((p) => p.id !== pinId);
        void draftSync.saveNow(pins, liveDraftSnapshot());
        renderPins();
      },
      onCopyAllDrafts: () => void copyMarkdown(),
      onClearAllDrafts: () => clearAllPins(),
      onForceSend: (e) => void dispatchCue(e, true),
      onDeleteCue: (cueId) => void deleteSubmittedCue(cueId),
      onReopenCue: (cue) => reopenCueAsDrafts(cue),
      onCopyText: copyToClipboard,
      onOpenChange: () => renderControls(),
    },
  });

  function renderPanelSnapshot() {
    const statusView = computeStatusView(
      connected,
      serverState,
      offlineQueueCount
    );
    notesPanel.render({
      connected,
      statusView,
      serverState,
      pageKey: draftSync.getPageKey(),
      draftPins: pins,
      submittedCues,
      canDeleteCue: Boolean(transport.deleteCue),
      projectRoot,
    });
  }

  function renderStatus() {
    applyStatusDom(
      dom,
      computeStatusView(connected, serverState, offlineQueueCount),
      {
        connected,
        offlineQueueCount,
        canSyncOffline: Boolean(transport.syncOfflineCues),
      }
    );
    channelPicker.update(connected, serverState?.watchers ?? []);
    renderControls();
    renderPanelSnapshot();
    toolbarPosition.reclamp();
  }

  function renderControls() {
    renderOverlayControls(dom, {
      active,
      pickMode,
      markersHidden,
      connected,
      hideLauncherWhenIdle,
      launcherDoneActive: feedback.isLauncherDoneActive(),
      notesPanelOpen: notesPanel.isOpen(),
      offlineQueueCount,
      serverState,
      pins,
      activePinId,
      submittedCues,
      submittedBadgeCount: submittedEls.size,
      pageKey: draftSync.getPageKey(),
      modEnterLabel,
      defaultSendTip,
    });
  }

  function renderPins(glidePopover = false) {
    syncBadgeDom(pinsLayer, badgeEls, pins, activePinId, (pinId) => {
      if (!active) setActive(true);
      openPopover(pinId);
    });
    syncSubmittedPinBadges(
      pinsLayer,
      submittedEls,
      submittedCues,
      window.location.href,
      (cueId) => {
        if (!active) setActive(true);
        notesPanel.open({ tab: "submitted", highlightCueId: cueId });
      }
    );
    if (activePinId) {
      const current = pins.find((p) => p.id === activePinId);
      if (current) positionPopoverEl(popover, current, glidePopover);
    }
    renderControls();
    renderPanelSnapshot();
  }

  function updateHoverBox(el: Element | null) {
    hoveredEl = el;
    renderHoverElements(
      hoverBox,
      hoverTag,
      el,
      active && pickMode && activePinId === null,
      resolveFrameworkHints
    );
  }

  function openPopover(pinId: string) {
    const idx = pins.findIndex((p) => p.id === pinId);
    if (idx === -1) return;
    const pin = pins[idx];
    const wasVisible = popover.classList.contains("visible");
    markersHidden = false;
    activePinId = pinId;
    popNum.textContent = `#${idx + 1}`;
    popSel.textContent = pin.context.sourceHint || pin.context.selector;
    popInput.value = pin.note;
    positionPopoverEl(popover, pin, wasVisible);
    if (!wasVisible) void popover.offsetWidth;
    popover.classList.add("visible");
    updateHoverBox(null);
    renderPins(wasVisible);
    popInput.focus();
    popInput.selectionStart = popInput.value.length;
  }

  function closePopover(commitText: boolean) {
    if (!activePinId) return;
    const pin = pins.find((p) => p.id === activePinId);
    if (pin) {
      if (commitText) pin.note = popInput.value.trim();
      if (!pin.note.trim()) {
        pins = pins.filter((p) => p.id !== pin.id);
      }
    }
    activePinId = null;
    popover.classList.remove("visible");
    popInput.blur();
    void draftSync.saveNow(pins, null);
    renderPins();
  }

  function setPickMode(next: boolean) {
    if (!next && activePinId) closePopover(true);
    pickMode = next;
    if (!pickMode) {
      hoverNav.reset();
      updateHoverBox(null);
    }
    renderControls();
  }

  function setActive(next: boolean) {
    feedback.cancelSendCollapse();
    const changed = next !== active;
    if (next) {
      active = true;
      markersHidden = false;
      pickMode = true;
      renderControls();
    } else {
      if (activePinId) closePopover(true);
      notesPanel.close();
      channelPicker.closeMenu();
      pickMode = false;
      active = false;
      hoverNav.reset();
      updateHoverBox(null);
      renderControls();
    }
    if (changed) onActiveChange?.(active);
    toolbarPosition.reclamp();
    requestAnimationFrame(() => toolbarPosition.reclamp());
  }

  function clearAllPins() {
    if (activePinId) closePopover(true);
    if (pins.length === 0) return;
    const cleared = pins.slice();
    const clearedPageKey = draftSync.getPageKey();
    activePinId = null;
    popover.classList.remove("visible");
    pins = [];
    markersHidden = false;
    void draftSync.saveNow(pins, null);
    renderPins();
    notesPanel.showUndoToast(cleared.length, () => {
      if (draftSync.getPageKey() !== clearedPageKey) return;
      pins = mergeActivePins(cleared, pins);
      void draftSync.saveNow(pins, liveDraftSnapshot());
      renderPins();
    });
  }

  function toggleMarkers() {
    if (pins.length === 0 && submittedEls.size === 0) return;
    if (!markersHidden && activePinId) closePopover(true);
    markersHidden = !markersHidden;
    renderControls();
  }

  function gatherReadyPins(): ActivePin[] {
    if (activePinId) closePopover(true);
    return pins.filter((p) => p.note.trim().length > 0);
  }

  async function copyMarkdown() {
    const ready = gatherReadyPins();
    if (ready.length === 0) return;
    const md = formatCuePrompt(buildCuePayload(ready, projectRoot));
    if (!(await copyToClipboard(md))) return;
    const defaultCopyTip = connected
      ? "Copy Markdown · C"
      : `Copy Markdown · C / ${modEnterLabel}`;
    feedback.flashCopied(`Copied ${ready.length} Pin(s) ✓`, defaultCopyTip);
  }

  function runPrimaryAction(triggerEvent?: Event) {
    if (connected) void dispatchCue(triggerEvent);
    else void copyMarkdown();
  }

  function restoreFailedBatch(
    batch: ActivePin[],
    reason: string,
    originPageKey: string,
    originPageUrl: string,
    originPageTitle: string
  ) {
    feedback.cancelSendCollapse();
    if (draftSync.getPageKey() === originPageKey) {
      pins = mergeActivePins(pins, batch);
      void draftSync.saveNow(pins, liveDraftSnapshot());
      setActive(true);
      renderPins();
    } else {
      void draftSync.restorePinsToPage(
        originPageKey,
        originPageUrl,
        originPageTitle,
        batch
      );
    }
    feedback.setSendFeedback("error", `Failed · ${reason}`, 3200);
  }

  async function dispatchCue(triggerEvent?: Event, forceQueue = false) {
    if (requireTrustedSend && !triggerEvent?.isTrusted) return;
    const ready = gatherReadyPins();
    if (ready.length === 0) return;

    if (!connected) {
      await copyMarkdown();
      return;
    }

    if (!forceQueue && !hasActiveWatchers(serverState)) {
      if (!active) setActive(true);
      notesPanel.open({ tab: "draft", noAgentConfirm: true });
      return;
    }

    let targetChannel: string | undefined;
    let targetProjectRoot = projectRoot;
    const resolved = channelPicker.resolveForSend((ev) => {
      void dispatchCue(ev ?? triggerEvent, forceQueue);
    });
    if (!resolved.ready) {
      feedback.setSendFeedback("error", "Select target Agent first", 1800);
      return;
    }
    targetChannel = resolved.channel;
    if (!targetProjectRoot && resolved.projectRoot) {
      targetProjectRoot = resolved.projectRoot;
    }

    const sentPageKey = draftSync.getPageKey();
    const sentPageUrl = window.location.href;
    const sentPageTitle = document.title;
    const payload = buildCuePayload(ready, targetProjectRoot, targetChannel);
    feedback.cancelSendCollapse();
    notesPanel.clearUndoToast();
    const snapshot = [...ready];
    pins = [];
    void draftSync.saveNow(pins, null);
    renderPins();
    feedback.setSendFeedback("sent", `Submitted ${snapshot.length} Pin(s) ✓`, 900);
    if (!forceQueue) {
      feedback.scheduleSendCollapse(700, () => setActive(false));
    }

    try {
      const data = await transport.sendCue(payload);
      if (!data.ok || !data.cueId) {
        restoreFailedBatch(
          snapshot,
          data.error || `HTTP ${data.status}`,
          sentPageKey,
          sentPageUrl,
          sentPageTitle
        );
        return;
      }
      if (data.cue) {
        submittedCues = upsertSubmittedCue(submittedCues, data.cue);
        renderPins();
      }
    } catch (err) {
      restoreFailedBatch(
        snapshot,
        err instanceof Error ? err.message : "Network error",
        sentPageKey,
        sentPageUrl,
        sentPageTitle
      );
    }
  }

  async function deleteSubmittedCue(cueId: string) {
    if (!transport.deleteCue) return;
    const res = await transport.deleteCue(cueId);
    if (res.ok) {
      submittedCues = submittedCues.filter((c) => c.id !== cueId);
      renderPins();
      renderStatus();
    }
  }

  function reopenCueAsDrafts(cue: StoredCue) {
    pins = [...pins, ...buildDraftPinsFromCue(cue)];
    void draftSync.saveNow(pins, null);
    renderPins();
  }

  async function handleSyncOffline() {
    if (!transport.syncOfflineCues) return;
    const res = await transport.syncOfflineCues();
    offlineQueueCount = res.remaining;
    renderStatus();
    if (res.synced > 0) {
      feedback.flashLauncherDone(`Synced ${res.synced} offline Cue(s) ✓`);
    }
  }

  launcherBtn.addEventListener("click", () => setActive(true));
  collapseBtn.addEventListener("click", () => setActive(false));
  pickBtn.addEventListener("click", () => setPickMode(!pickMode));
  hideBtn.addEventListener("click", () => toggleMarkers());
  copyBtn.addEventListener("click", () => void copyMarkdown());
  clearBtn.addEventListener("click", () => clearAllPins());
  sendBtn.addEventListener("click", (e) => void dispatchCue(e));
  syncBtn.addEventListener("click", () => void handleSyncOffline());
  notesBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    notesPanel.toggle(pins.length > 0 ? "draft" : "submitted");
  });
  statusPill.addEventListener("click", (e) => {
    e.stopPropagation();
    const hasOpen =
      (serverState?.pendingCount ?? 0) > 0 ||
      (serverState?.acknowledgedCount ?? 0) > 0;
    notesPanel.toggle(hasOpen && pins.length === 0 ? "submitted" : "draft");
  });

  bindPopoverInputEvents(popover, popInput, {
    onInput: () => {
      draftSync.scheduleSave(pins, liveDraftSnapshot());
      renderControls();
    },
    onPrimaryAction: (e) => runPrimaryAction(e),
    onCommit: () => closePopover(true),
    onCancel: () => closePopover(false),
  });
  popSave.addEventListener("click", () => closePopover(true));
  popSend.addEventListener("click", (e) => runPrimaryAction(e));
  popDelete.addEventListener("click", () => {
    if (!activePinId) return;
    pins = pins.filter((p) => p.id !== activePinId);
    activePinId = null;
    popover.classList.remove("visible");
    popInput.blur();
    void draftSync.saveNow(pins, null);
    renderPins();
  });

  const unbindWindowEvents = bindOverlayWindowEvents({
    host,
    hoverNav,
    requireTrustedSend,
    resolveFrameworkHints,
    isActive: () => active,
    isPickMode: () => pickMode,
    isConnected: () => connected,
    isDragging: () => toolbarPosition.isDragging(),
    hasActivePin: () => activePinId !== null,
    hasAnyPins: () => pins.length > 0 || submittedEls.size > 0,
    hasReadyPins: () => pins.some((p) => p.note.trim().length > 0),
    getHoveredEl: () => hoveredEl,
    updateHoverBox,
    setActive,
    setPickMode,
    closePopover,
    closePanel: () => {
      if (!notesPanel.isOpen()) return false;
      notesPanel.close();
      return true;
    },
    onPinPicked: (newPin) => {
      pins.push(newPin);
      openPopover(newPin.id);
    },
    primaryAction: runPrimaryAction,
    dispatchCue: (evt) => void dispatchCue(evt),
    copyMarkdown: () => void copyMarkdown(),
    clearAllPins,
    toggleMarkers,
    reposition: () => {
      toolbarPosition.reclamp();
      if (pins.length > 0 || submittedEls.size > 0) renderPins(false);
      if (active && pickMode && hoveredEl) updateHoverBox(hoveredEl);
    },
    onFocusOrVisible: () => transport.requestHealthCheck?.(),
    onUnload: () => void draftSync.saveNow(pins, liveDraftSnapshot()),
  });

  void draftSync.loadCurrentPage().then((loaded) => applyLoadedDrafts(loaded));

  renderControls();
  renderStatus();
  const unsubscribeTransport = subscribeOverlayTransport(transport, {
    onOpen: () => {
      connected = true;
      renderStatus();
    },
    onEvent: (event: ServerEvent) => {
      const res = applyServerEvent({ serverState, submittedCues }, event);
      serverState = res.snapshot.serverState;
      submittedCues = res.snapshot.submittedCues;
      if (res.pinsChanged) renderPins();
      if (res.statusChanged) renderStatus();
      if (res.resolvedSummary) {
        feedback.flashLauncherDone(res.resolvedSummary);
      }
    },
    onError: () => {
      connected = false;
      renderStatus();
    },
    onOfflineCount: (count) => {
      offlineQueueCount = count;
      renderStatus();
    },
  });
  if (options?.startActive) setActive(true);

  return {
    togglePickMode: () => setActive(!active),
    setActive,
    isActive: () => active,
    setHideLauncherWhenIdle: (next: boolean) => {
      hideLauncherWhenIdle = next;
      renderControls();
    },
    handleUrlChange: () => draftSync.checkUrlChange(),
    syncSiteState: () => renderPanelSnapshot(),
    destroy: () => {
      feedback.dispose();
      notesPanel.dispose();
      draftSync.dispose();
      channelPicker.dispose();
      toolbarPosition.dispose();
      unsubscribeTransport();
      unbindWindowEvents();
      const wasActive = active;
      active = false;
      pickMode = false;
      document.documentElement.style.cursor = "";
      host.remove();
      if (wasActive) onActiveChange?.(false);
    },
  };
}
