import { isTypingInField } from "./dom.ts";

export interface OverlayShortcutContext {
  requireTrustedSend: boolean;
  isActive: () => boolean;
  isPickMode: () => boolean;
  isConnected: () => boolean;
  hasActivePin: () => boolean;
  hasAnyPins: () => boolean;
  hasReadyPins: () => boolean;
  setActive: (next: boolean) => void;
  setPickMode: (next: boolean) => void;
  closePopover: (commit: boolean) => void;
  closePanel?: () => boolean;
  primaryAction: (e: Event) => void;
  dispatchCue: (e: Event) => void;
  copyMarkdown: () => void;
  clearAllPins: () => void;
  toggleMarkers: () => void;
  stepHover: (direction: "parent" | "child") => boolean;
}

export function isComposingKeyEvent(e: KeyboardEvent): boolean {
  return Boolean(e.isComposing || e.keyCode === 229);
}

export interface PopoverInputHandlers {
  onInput: () => void;
  onPrimaryAction: (e: KeyboardEvent) => void;
  onCommit: () => void;
  onCancel: () => void;
}

/**
 * Isolate popover textarea keyboard/focus events from host-page listeners
 * (prevents closed Shadow DOM retargeting from letting host hotkeys hijack
 * Backspace/Space/arrows on macOS, and guards IME composition Enter/Escape).
 */
export function bindPopoverInputEvents(
  popover: HTMLElement,
  popInput: HTMLTextAreaElement,
  handlers: PopoverInputHandlers
): void {
  popInput.addEventListener("input", (e) => {
    e.stopPropagation();
    handlers.onInput();
  });
  for (const evtName of ["keyup", "keypress", "beforeinput"] as const) {
    popInput.addEventListener(evtName, (e) => e.stopPropagation());
  }
  popover.addEventListener("focusin", (e) => e.stopPropagation());
  popInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (isComposingKeyEvent(e)) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handlers.onPrimaryAction(e);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handlers.onCommit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      handlers.onCancel();
    }
  });
}

export function handleOverlayKeydown(
  e: KeyboardEvent,
  ctx: OverlayShortcutContext
): void {
  if (ctx.requireTrustedSend && !e.isTrusted) return;
  if (isComposingKeyEvent(e)) return;

  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyF") {
    e.preventDefault();
    e.stopPropagation();
    ctx.setActive(!ctx.isActive());
    return;
  }
  if (!ctx.isActive()) return;

  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    if (ctx.hasActivePin() || ctx.hasReadyPins()) {
      e.preventDefault();
      e.stopPropagation();
      ctx.primaryAction(e);
    }
    return;
  }

  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    if (ctx.hasActivePin()) {
      ctx.closePopover(false);
    } else if (ctx.closePanel?.()) {
      return;
    } else {
      ctx.setActive(false);
    }
    return;
  }

  if (
    e.metaKey ||
    e.ctrlKey ||
    e.altKey ||
    ctx.hasActivePin() ||
    isTypingInField(e)
  ) {
    return;
  }

  if (
    ctx.isPickMode() &&
    (e.key === "ArrowUp" || e.key === "ArrowDown")
  ) {
    if (ctx.stepHover(e.key === "ArrowUp" ? "parent" : "child")) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }

  if (e.code === "KeyP") {
    e.preventDefault();
    ctx.setPickMode(!ctx.isPickMode());
  } else if (e.code === "KeyS" && ctx.isConnected() && ctx.hasReadyPins()) {
    e.preventDefault();
    ctx.dispatchCue(e);
  } else if (e.code === "KeyC" && ctx.hasReadyPins()) {
    e.preventDefault();
    ctx.copyMarkdown();
  } else if (e.code === "KeyX" && ctx.hasAnyPins()) {
    e.preventDefault();
    ctx.clearAllPins();
  } else if (e.code === "KeyH" && ctx.hasAnyPins()) {
    e.preventDefault();
    ctx.toggleMarkers();
  }
}
