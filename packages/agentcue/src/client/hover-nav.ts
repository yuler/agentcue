export interface HoverNavController {
  getCurrent: () => Element | null;
  resolveForClick: (hit: Element | null) => Element | null;
  setFromPointer: (el: Element | null) => Element | null;
  stepParent: () => Element | null;
  stepChild: () => Element | null;
  reset: () => void;
}

function isSelectableElement(el: Element | null, host: Element): el is Element {
  if (!el || el === host) return false;
  if (typeof document !== "undefined" && el === document.documentElement) {
    return false;
  }
  return true;
}

function findFirstVisibleChild(parent: Element, host: Element): Element | null {
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (!isSelectableElement(child, host)) continue;
    const rect =
      typeof child.getBoundingClientRect === "function"
        ? child.getBoundingClientRect()
        : { width: 1, height: 1 };
    if (rect.width > 0 && rect.height > 0) {
      return child;
    }
  }
  return null;
}

export function createHoverNav(host: Element): HoverNavController {
  let pointerEl: Element | null = null;
  let current: Element | null = null;
  let childStack: Element[] = [];

  return {
    getCurrent: () => current,

    // The adjusted hover target is only valid while the click still lands on
    // the element the pointer was over. After a scroll or a stale hover left
    // behind by an open popover, fall back to the element under the click.
    resolveForClick(hit) {
      if (!current || !pointerEl || !hit) return null;
      if (current.isConnected === false) return null;
      // Require the same deepest element. A descendant match would keep a
      // stale body/container adjustment after scroll moves a child under the pointer.
      return hit === pointerEl ? current : null;
    },

    setFromPointer(el) {
      if (!isSelectableElement(el, host)) {
        pointerEl = null;
        current = null;
        childStack = [];
        return null;
      }
      if (el !== pointerEl) {
        pointerEl = el;
        current = el;
        childStack = [];
      }
      return current;
    },

    stepParent() {
      if (!current) return null;
      const parent = current.parentElement;
      if (!isSelectableElement(parent, host)) return null;
      childStack.push(current);
      current = parent;
      return current;
    },

    stepChild() {
      if (!current) return null;
      while (childStack.length > 0) {
        const next = childStack.pop()!;
        if (
          isSelectableElement(next, host) &&
          (next.isConnected === undefined || next.isConnected)
        ) {
          current = next;
          return current;
        }
      }
      const firstChild = findFirstVisibleChild(current, host);
      if (!firstChild) return null;
      current = firstChild;
      return current;
    },

    reset() {
      pointerEl = null;
      current = null;
      childStack = [];
    },
  };
}

export function handleHoverWheelEvent(
  e: WheelEvent,
  hoverNav: HoverNavController,
  canStep: () => boolean,
  onSelect: (el: Element) => void
): boolean {
  if (!e.altKey || !canStep() || !hoverNav.getCurrent()) return false;
  const next =
    e.deltaY < 0
      ? hoverNav.stepParent()
      : e.deltaY > 0
        ? hoverNav.stepChild()
        : null;
  if (!next) return false;
  e.preventDefault();
  e.stopPropagation();
  onSelect(next);
  return true;
}

export interface PickPointerContext {
  host: Element;
  hoverNav: HoverNavController;
  requireTrustedSend: boolean;
  isOverlayEvent: (e: Event) => boolean;
  isPicking: () => boolean;
  hasActivePin: () => boolean;
  isDragging: () => boolean;
  getHoveredEl: () => Element | null;
  updateHoverBox: (el: Element | null) => void;
  onPickClick: (clientX: number, clientY: number, hit: Element | null) => void;
}

export function bindPickPointerListeners(
  onWindow: <K extends keyof WindowEventMap>(
    type: K,
    listener: (ev: WindowEventMap[K]) => void,
    opts?: AddEventListenerOptions
  ) => void,
  ctx: PickPointerContext
): void {
  const resolveTarget = (clientX: number, clientY: number): Element | null => {
    const raw = document.elementFromPoint(clientX, clientY);
    const target =
      raw === document.documentElement ? document.body || raw : raw;
    return target && target !== ctx.host ? target : null;
  };

  onWindow(
    "mousemove",
    (e) => {
      if (
        !ctx.isPicking() ||
        ctx.hasActivePin() ||
        ctx.isDragging() ||
        ctx.isOverlayEvent(e)
      ) {
        if (ctx.isOverlayEvent(e) || ctx.isDragging()) {
          ctx.hoverNav.reset();
          ctx.updateHoverBox(null);
        }
        return;
      }
      const next = ctx.hoverNav.setFromPointer(
        resolveTarget(e.clientX, e.clientY)
      );
      if (next !== ctx.getHoveredEl()) ctx.updateHoverBox(next);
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
        if (ctx.requireTrustedSend && !e.isTrusted) return;
        if (!ctx.isPicking() || ctx.isDragging() || ctx.isOverlayEvent(e)) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (evtName !== "click") return;
        const mouseEvt = e as MouseEvent;
        ctx.onPickClick(
          mouseEvt.clientX,
          mouseEvt.clientY,
          resolveTarget(mouseEvt.clientX, mouseEvt.clientY)
        );
      },
      { capture: true }
    );
  }

  onWindow(
    "wheel",
    (e) =>
      handleHoverWheelEvent(
        e,
        ctx.hoverNav,
        () =>
          ctx.isPicking() &&
          !ctx.hasActivePin() &&
          !ctx.isDragging() &&
          !ctx.isOverlayEvent(e),
        ctx.updateHoverBox
      ),
    { passive: false, capture: true }
  );
}
