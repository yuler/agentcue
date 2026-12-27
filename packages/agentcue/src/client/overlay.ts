import {
  buildCuePayload,
  createOverlayDom,
  createPinFromPoint,
  ICON_EYE,
  ICON_EYE_OFF,
  ICON_PAUSE,
  ICON_PICK,
  isMacPlatform,
  positionPopoverEl,
  renderHoverElements,
  syncBadgeDom,
  syncSubmittedPinBadges,
  type ActivePin,
} from "./dom.ts";
import { createChannelPicker } from "./channel-picker.ts";
import { computeStatusView, createOverlayFeedback } from "./feedback.ts";
import { createHoverNav, handleHoverWheelEvent } from "./hover-nav.ts";
import { bindPopoverInputEvents, handleOverlayKeydown } from "./shortcuts.ts";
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

  const {
    host,
    hoverBox,
    hoverTag,
    pinsLayer,
    popover,
    popNum,
    popSel,
    popDelete,
    popInput,
    popSave,
    popSend,
    launcherBtn,
    launcherDot,
    launcherText,
    launcherCount,
    capsuleWrap,
    dragGrip,
    capsule,
    statusPill,
    statusDot,
    statusLabel,
    syncBtn,
    pickBtn,
    hideBtn,
    copyBtn,
    clearBtn,
    sendBtn,
    sendCount,
    channelWrap,
    channelPill,
    channelDot,
    channelLabel,
    channelMenu,
    collapseBtn,
  } = createOverlayDom(
    modEnterLabel,
    activateKeyLabel,
    options?.shadowMode ?? "open"
  );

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

  function renderStatus() {
    const { dotClass, label, statusTip, compactText } = computeStatusView(
      connected,
      serverState,
      offlineQueueCount
    );
    statusDot.className = dotClass;
    launcherDot.className = dotClass;
    statusLabel.textContent = label;
    statusPill.setAttribute("data-tip", statusTip);
    launcherText.textContent = compactText;
    syncBtn.hidden = !(connected && offlineQueueCount > 0 && transport.syncOfflineCues);
    syncBtn.textContent = `Sync ${offlineQueueCount}`;
    channelPicker.update(connected, serverState?.watchers ?? []);
    renderControls();
    toolbarPosition.reclamp();
  }

  function renderControls() {
    const hasOpenSubmitted =
      (serverState?.pendingCount ?? 0) > 0 ||
      (serverState?.acknowledgedCount ?? 0) > 0;
    const hideLauncher =
      active ||
      (hideLauncherWhenIdle &&
        pins.length === 0 &&
        offlineQueueCount === 0 &&
        !hasOpenSubmitted &&
        !feedback.isLauncherDoneActive());
    launcherBtn.classList.toggle("hidden", hideLauncher);
    capsule.classList.toggle("expanded", active);
    pinsLayer.classList.toggle("hidden", markersHidden);

    const picking = active && pickMode;
    pickBtn.classList.toggle("pick-active", picking);
    pickBtn.innerHTML = picking ? ICON_PAUSE : ICON_PICK;
    pickBtn.setAttribute(
      "data-tip",
      picking ? "Pause Pick · P" : "Resume Pick · P"
    );
    document.documentElement.style.cursor = picking ? "crosshair" : "";

    const committedCount = pins.filter((p) => p.note.trim().length > 0).length;
    const draftHasText =
      activePinId !== null && popInput.value.trim().length > 0;
    const effectiveCount = draftHasText
      ? pins.filter((p) => p.id !== activePinId && p.note.trim().length > 0)
          .length + 1
      : committedCount;

    const launcherBadgeNum = committedCount || offlineQueueCount;
    launcherCount.textContent = String(launcherBadgeNum);
    launcherCount.classList.toggle("visible", !active && launcherBadgeNum > 0);

    const hasAnyVisiblePins = pins.length > 0 || submittedEls.size > 0;
    hideBtn.innerHTML = markersHidden ? ICON_EYE_OFF : ICON_EYE;
    hideBtn.classList.toggle("hide-active", markersHidden);
    hideBtn.setAttribute(
      "data-tip",
      markersHidden ? "Show Pins · H" : "Hide Pins · H"
    );
    hideBtn.disabled = !hasAnyVisiblePins;

    sendCount.textContent = effectiveCount > 0 ? String(effectiveCount) : "";
    sendBtn.hidden = !connected;
    sendBtn.disabled = effectiveCount === 0;
    copyBtn.disabled = effectiveCount === 0;
    clearBtn.disabled = pins.length === 0;
    popSend.textContent = connected
      ? `Send ${modEnterLabel}`
      : `Copy ${modEnterLabel}`;
    if (!copyBtn.classList.contains("copied")) {
      copyBtn.setAttribute(
        "data-tip",
        connected
          ? "Copy Markdown · C"
          : `Copy Markdown · C / ${modEnterLabel}`
      );
    }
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
      window.location.href
    );
    if (activePinId) {
      const current = pins.find((p) => p.id === activePinId);
      if (current) positionPopoverEl(popover, current, glidePopover);
    }
    renderControls();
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
      if (commitText) {
        pin.note = popInput.value.trim();
      }
      if (!pin.note.trim()) {
        pins = pins.filter((p) => p.id !== pin.id);
      }
    }
    activePinId = null;
    popover.classList.remove("visible");
    popInput.blur();
    renderPins();
  }

  function setPickMode(next: boolean) {
    if (!next && activePinId) {
      closePopover(true);
    }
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
    activePinId = null;
    popover.classList.remove("visible");
    pins = [];
    markersHidden = false;
    renderPins();
  }

  function toggleMarkers() {
    if (pins.length === 0 && submittedEls.size === 0) return;
    if (!markersHidden && activePinId) closePopover(true);
    markersHidden = !markersHidden;
    renderControls();
  }

  function gatherReadyPins(): ActivePin[] {
    if (activePinId) {
      closePopover(true);
    }
    return pins.filter((p) => p.note.trim().length > 0);
  }

  async function copyMarkdown() {
    const ready = gatherReadyPins();
    if (ready.length === 0) return;
    const md = formatCuePrompt(buildCuePayload(ready, projectRoot));
    try {
      await navigator.clipboard.writeText(md);
    } catch {
      return;
    }
    feedback.cancelSendCollapse();
    pins = [];
    renderPins();
    const defaultCopyTip = connected
      ? "Copy Markdown · C"
      : `Copy Markdown · C / ${modEnterLabel}`;
    feedback.flashCopied(`Copied ${ready.length} Pin(s) ✓`, defaultCopyTip);
    feedback.scheduleSendCollapse(700, () => setActive(false));
  }

  function runPrimaryAction(triggerEvent?: Event) {
    if (connected) {
      void dispatchCue(triggerEvent);
    } else {
      void copyMarkdown();
    }
  }

  function restoreFailedBatch(batch: ActivePin[], reason: string) {
    feedback.cancelSendCollapse();
    const existingIds = new Set(pins.map((p) => p.id));
    for (const item of batch) {
      if (!existingIds.has(item.id)) pins.push(item);
    }
    setActive(true);
    renderPins();
    feedback.setSendFeedback("error", `Failed · ${reason}`, 3200);
  }

  async function dispatchCue(triggerEvent?: Event) {
    if (requireTrustedSend && !triggerEvent?.isTrusted) return;
    const ready = gatherReadyPins();
    if (ready.length === 0) return;

    let targetChannel: string | undefined;
    let targetProjectRoot = projectRoot;
    if (connected) {
      const resolved = channelPicker.resolveForSend((ev) => {
        void dispatchCue(ev ?? triggerEvent);
      });
      if (!resolved.ready) {
        feedback.setSendFeedback("error", "Select target Agent first", 1800);
        return;
      }
      targetChannel = resolved.channel;
      if (!targetProjectRoot && resolved.projectRoot) {
        targetProjectRoot = resolved.projectRoot;
      }
    }

    const payload = buildCuePayload(ready, targetProjectRoot, targetChannel);

    if (!connected) {
      await copyMarkdown();
      return;
    }

    feedback.cancelSendCollapse();
    const snapshot = [...ready];
    pins = [];
    renderPins();
    feedback.setSendFeedback("sent", `Submitted ${snapshot.length} Pin(s) ✓`, 900);
    feedback.scheduleSendCollapse(700, () => setActive(false));

    try {
      const data = await transport.sendCue(payload);
      if (!data.ok || !data.cueId) {
        restoreFailedBatch(snapshot, data.error || `HTTP ${data.status}`);
        return;
      }
      if (data.cue) {
        submittedCues = upsertSubmittedCue(submittedCues, data.cue);
        renderPins();
      }
    } catch (err) {
      restoreFailedBatch(
        snapshot,
        err instanceof Error ? err.message : "Network error"
      );
    }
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

  bindPopoverInputEvents(popover, popInput, {
    onInput: () => renderControls(),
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
    renderPins();
  });

  function isOverlayEvent(e: Event): boolean {
    return e.composedPath().includes(host);
  }

  const windowCleanups: Array<() => void> = [];
  function onWindow<K extends keyof WindowEventMap>(
    type: K,
    listener: (ev: WindowEventMap[K]) => void,
    opts?: AddEventListenerOptions
  ) {
    window.addEventListener(type, listener as EventListener, opts);
    windowCleanups.push(() =>
      window.removeEventListener(type, listener as EventListener, opts)
    );
  }

  onWindow(
    "mousemove",
    (e) => {
      if (
        !active ||
        !pickMode ||
        activePinId !== null ||
        toolbarPosition.isDragging() ||
        isOverlayEvent(e)
      ) {
        if (isOverlayEvent(e) || toolbarPosition.isDragging()) {
          hoverNav.reset();
          updateHoverBox(null);
        }
        return;
      }
      const raw = document.elementFromPoint(e.clientX, e.clientY);
      const target =
        raw === document.documentElement ? document.body || raw : raw;
      const next = hoverNav.setFromPointer(target && target !== host ? target : null);
      if (next !== hoveredEl) updateHoverBox(next);
    },
    { passive: true }
  );

  for (const evtName of [
    "pointerdown",
    "mousedown",
    "mouseup",
    "click",
  ] as const) {
    onWindow(
      evtName,
      (e) => {
        if (requireTrustedSend && !e.isTrusted) return;
        if (
          !active ||
          !pickMode ||
          toolbarPosition.isDragging() ||
          isOverlayEvent(e)
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (evtName !== "click") return;

        if (activePinId !== null) {
          closePopover(true);
        }
        const mouseEvt = e as MouseEvent;
        const hitRaw = document.elementFromPoint(
          mouseEvt.clientX,
          mouseEvt.clientY
        );
        const hit =
          hitRaw === document.documentElement ? document.body || hitRaw : hitRaw;
        const newPin = createPinFromPoint(
          mouseEvt.clientX,
          mouseEvt.clientY,
          host,
          resolveFrameworkHints,
          hoverNav.resolveForClick(hit && hit !== host ? hit : null)
        );
        hoverNav.reset();
        if (!newPin) return;
        pins.push(newPin);
        openPopover(newPin.id);
      },
      { capture: true }
    );
  }

  onWindow(
    "wheel",
    (e) =>
      handleHoverWheelEvent(
        e,
        hoverNav,
        () =>
          active &&
          pickMode &&
          activePinId === null &&
          !toolbarPosition.isDragging() &&
          !isOverlayEvent(e),
        updateHoverBox
      ),
    { passive: false, capture: true }
  );

  onWindow(
    "keydown",
    (e) =>
      handleOverlayKeydown(e, {
        requireTrustedSend,
        isActive: () => active,
        isPickMode: () => pickMode,
        isConnected: () => connected,
        hasActivePin: () => activePinId !== null,
        hasAnyPins: () => pins.length > 0 || submittedEls.size > 0,
        hasReadyPins: () => pins.some((p) => p.note.trim().length > 0),
        setActive,
        setPickMode,
        closePopover,
        primaryAction: runPrimaryAction,
        dispatchCue: (evt) => void dispatchCue(evt),
        copyMarkdown: () => void copyMarkdown(),
        clearAllPins,
        toggleMarkers,
        stepHover: (dir) => {
          const next =
            dir === "parent" ? hoverNav.stepParent() : hoverNav.stepChild();
          if (!next) return false;
          updateHoverBox(next);
          return true;
        },
      }),
    { capture: true }
  );

  let rafPending = false;
  const scheduleReposition = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      toolbarPosition.reclamp();
      if (pins.length > 0 || submittedEls.size > 0) renderPins(false);
      if (active && pickMode && hoveredEl) updateHoverBox(hoveredEl);
    });
  };
  onWindow("scroll", scheduleReposition, { capture: true, passive: true });
  onWindow("resize", scheduleReposition, { passive: true });

  // Server event state reducer lives in ./transport.ts
  function connectSSE(): () => void {
    return transport.subscribeEvents({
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
    });
  }

  let unsubscribeOffline: (() => void) | null = null;
  if (transport.getOfflineQueueCount) {
    void transport.getOfflineQueueCount().then((count) => {
      offlineQueueCount = count;
      renderStatus();
    });
  }
  if (transport.subscribeOfflineQueue) {
    unsubscribeOffline = transport.subscribeOfflineQueue((count) => {
      offlineQueueCount = count;
      renderStatus();
    });
  }

  renderControls();
  renderStatus();
  const unsubscribeEvents = connectSSE();
  if (options?.startActive) {
    setActive(true);
  }

  return {
    togglePickMode: () => setActive(!active),
    setActive,
    isActive: () => active,
    setHideLauncherWhenIdle: (next: boolean) => {
      hideLauncherWhenIdle = next;
      renderControls();
    },
    destroy: () => {
      feedback.dispose();
      channelPicker.dispose();
      toolbarPosition.dispose();
      unsubscribeEvents();
      unsubscribeOffline?.();
      for (const cleanup of windowCleanups) cleanup();
      windowCleanups.length = 0;
      const wasActive = active;
      active = false;
      pickMode = false;
      document.documentElement.style.cursor = "";
      host.remove();
      if (wasActive) onActiveChange?.(false);
    },
  };
}
