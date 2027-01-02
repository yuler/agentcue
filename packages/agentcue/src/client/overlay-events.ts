import { createPinFromPoint, type ActivePin } from "./dom.ts";
import type { FrameworkHints } from "./extract.ts";
import {
  bindPickPointerListeners,
  type HoverNavController,
} from "./hover-nav.ts";
import { handleOverlayKeydown } from "./shortcuts.ts";

export interface OverlayWindowBindings {
  host: Element;
  hoverNav: HoverNavController;
  requireTrustedSend: boolean;
  resolveFrameworkHints?: (el: Element) => FrameworkHints | undefined;
  isActive: () => boolean;
  isPickMode: () => boolean;
  isConnected: () => boolean;
  isDragging: () => boolean;
  hasActivePin: () => boolean;
  hasAnyPins: () => boolean;
  hasReadyPins: () => boolean;
  getHoveredEl: () => Element | null;
  updateHoverBox: (el: Element | null) => void;
  setActive: (next: boolean) => void;
  setPickMode: (next: boolean) => void;
  closePopover: (commit: boolean) => void;
  closePanel: () => boolean;
  onPinPicked: (pin: ActivePin) => void;
  primaryAction: (e: Event) => void;
  dispatchCue: (e: Event) => void;
  copyMarkdown: () => void;
  clearAllPins: () => void;
  toggleMarkers: () => void;
  reposition: () => void;
  onFocusOrVisible: () => void;
  onUnload?: () => void;
}

export function bindOverlayWindowEvents(b: OverlayWindowBindings): () => void {
  const cleanups: Array<() => void> = [];
  const isOverlayEvent = (e: Event) => e.composedPath().includes(b.host);

  function onWindow<K extends keyof WindowEventMap>(
    type: K,
    listener: (ev: WindowEventMap[K]) => void,
    opts?: AddEventListenerOptions
  ) {
    window.addEventListener(type, listener as EventListener, opts);
    cleanups.push(() =>
      window.removeEventListener(type, listener as EventListener, opts)
    );
  }

  bindPickPointerListeners(onWindow, {
    host: b.host,
    hoverNav: b.hoverNav,
    requireTrustedSend: b.requireTrustedSend,
    isOverlayEvent,
    isPicking: () => b.isActive() && b.isPickMode(),
    hasActivePin: b.hasActivePin,
    isDragging: b.isDragging,
    getHoveredEl: b.getHoveredEl,
    updateHoverBox: b.updateHoverBox,
    onPickClick: (clientX, clientY, hit) => {
      if (b.hasActivePin()) b.closePopover(true);
      const newPin = createPinFromPoint(
        clientX,
        clientY,
        b.host,
        b.resolveFrameworkHints,
        b.hoverNav.resolveForClick(hit)
      );
      b.hoverNav.reset();
      if (!newPin) return;
      b.onPinPicked(newPin);
    },
  });

  onWindow(
    "keydown",
    (e) =>
      handleOverlayKeydown(e, {
        requireTrustedSend: b.requireTrustedSend,
        isActive: b.isActive,
        isPickMode: b.isPickMode,
        isConnected: b.isConnected,
        hasActivePin: b.hasActivePin,
        hasAnyPins: b.hasAnyPins,
        hasReadyPins: b.hasReadyPins,
        setActive: b.setActive,
        setPickMode: b.setPickMode,
        closePopover: b.closePopover,
        closePanel: b.closePanel,
        primaryAction: b.primaryAction,
        dispatchCue: b.dispatchCue,
        copyMarkdown: b.copyMarkdown,
        clearAllPins: b.clearAllPins,
        toggleMarkers: b.toggleMarkers,
        stepHover: (dir) => {
          const next =
            dir === "parent" ? b.hoverNav.stepParent() : b.hoverNav.stepChild();
          if (!next) return false;
          b.updateHoverBox(next);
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
      b.reposition();
    });
  };
  onWindow("scroll", scheduleReposition, { capture: true, passive: true });
  onWindow("resize", scheduleReposition, { passive: true });
  onWindow("load", scheduleReposition, { once: true });

  if (b.onUnload) {
    const flush = b.onUnload;
    onWindow("pagehide", flush);
    onWindow("beforeunload", flush);
  }

  const onVisibleOrFocus = () => {
    if (
      typeof document === "undefined" ||
      document.visibilityState !== "hidden"
    ) {
      b.onFocusOrVisible();
    }
  };
  onWindow("focus", onVisibleOrFocus);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibleOrFocus);
    cleanups.push(() =>
      document.removeEventListener("visibilitychange", onVisibleOrFocus)
    );
  }

  return () => {
    for (const fn of cleanups) fn();
    cleanups.length = 0;
  };
}
