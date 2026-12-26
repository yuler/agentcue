import { clamp } from "./dom.ts";

export type HorizontalEdge = "left" | "right";
export type VerticalEdge = "top" | "bottom";

export interface SavedToolbarPosition {
  edgeX: HorizontalEdge;
  offsetX: number;
  edgeY: VerticalEdge;
  offsetY: number;
}

export const STORAGE_TOOLBAR_POSITION_KEY = "agentcue:toolbar-position";

export const TOOLBAR_POSITION_CSS = `
.capsule-wrap.anchor-left {
  align-items: flex-start;
}
.capsule-wrap.anchor-left .toolbar-stage {
  justify-content: flex-start;
}
.capsule-wrap.anchor-left .launcher {
  left: 0; right: auto;
}
.capsule-wrap.anchor-left .capsule {
  transform-origin: 21px 50%;
}
.capsule-wrap.anchor-left .capsule-inner {
  transform: translateX(-8px) scale(0.95);
}
.capsule-wrap.anchor-left .capsule.expanded .capsule-inner {
  transform: translateX(0) scale(1);
}
.capsule-wrap.dragging .launcher,
.capsule-wrap.dragging .capsule,
.capsule-wrap.dragging .tool-btn,
.capsule-wrap.dragging .drag-grip,
.capsule-wrap.dragging .channel-pill {
  cursor: grabbing !important;
}
.capsule-wrap.dragging .launcher:hover {
  transform: scale(1);
}
.capsule-wrap.dragging [data-tip]::after {
  opacity: 0 !important;
  visibility: hidden !important;
}
.drag-grip {
  position: relative;
  display: inline-flex; align-items: center; justify-content: center;
  width: 18px; height: 28px; margin-left: -2px; margin-right: 1px;
  border-radius: 6px; color: rgba(244, 244, 246, 0.34);
  cursor: grab; flex-shrink: 0;
  transition: color 130ms ease, background 130ms ease;
}
.drag-grip svg { width: 10px; height: 15px; display: block; }
.drag-grip:hover {
  color: rgba(244, 244, 246, 0.78);
  background: rgba(255, 255, 255, 0.07);
}
.capsule-wrap.tips-below .tool-btn[data-tip]::after,
.capsule-wrap.tips-below .drag-grip[data-tip]::after {
  bottom: auto; top: calc(100% + 9px);
  transform: translateX(-50%) translateY(-4px) scale(0.95);
}
.capsule-wrap.tips-below .tool-btn[data-tip]:hover::after,
.capsule-wrap.tips-below .drag-grip[data-tip]:hover::after {
  transform: translateX(-50%) translateY(0) scale(1);
}
`;
export const VIEWPORT_MARGIN = 8;
export const DRAG_THRESHOLD_PX = 4;
const TIPS_BELOW_THRESHOLD_PX = 56;
const MENU_BELOW_THRESHOLD_PX = 220;

export const DEFAULT_TOOLBAR_POSITION: SavedToolbarPosition = {
  edgeX: "right",
  offsetX: 16,
  edgeY: "bottom",
  offsetY: 16,
};

export interface ComputedToolbarLayout {
  edgeX: HorizontalEdge;
  edgeY: VerticalEdge;
  offsetX: number;
  offsetY: number;
  left: number;
  top: number;
  tipsBelow: boolean;
  menuBelow: boolean;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function normalizeSavedPosition(
  raw: unknown
): SavedToolbarPosition | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.edgeX !== "left" && obj.edgeX !== "right") return null;
  if (obj.edgeY !== "top" && obj.edgeY !== "bottom") return null;
  if (!isFiniteNonNegative(obj.offsetX) || !isFiniteNonNegative(obj.offsetY)) {
    return null;
  }
  return {
    edgeX: obj.edgeX,
    offsetX: Math.round(obj.offsetX),
    edgeY: obj.edgeY,
    offsetY: Math.round(obj.offsetY),
  };
}

export function readSavedToolbarPosition(
  storage: Pick<Storage, "getItem"> | undefined = typeof localStorage !==
  "undefined"
    ? localStorage
    : undefined
): SavedToolbarPosition | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_TOOLBAR_POSITION_KEY);
    if (!raw) return null;
    return normalizeSavedPosition(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeSavedToolbarPosition(
  pos: SavedToolbarPosition | null,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = typeof localStorage !==
  "undefined"
    ? localStorage
    : undefined
): void {
  if (!storage) return;
  try {
    if (!pos) {
      storage.removeItem(STORAGE_TOOLBAR_POSITION_KEY);
    } else {
      storage.setItem(STORAGE_TOOLBAR_POSITION_KEY, JSON.stringify(pos));
    }
  } catch {
    // ignore storage errors (e.g. sandboxed iframe or quota exceeded)
  }
}

export function positionFromViewportCoords(
  left: number,
  top: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN
): SavedToolbarPosition {
  const maxLeft = Math.max(margin, viewportWidth - width - margin);
  const maxTop = Math.max(margin, viewportHeight - height - margin);
  const clampedLeft = clamp(left, margin, maxLeft);
  const clampedTop = clamp(top, margin, maxTop);

  const centerX = clampedLeft + width / 2;
  const centerY = clampedTop + height / 2;

  const edgeX: HorizontalEdge =
    centerX < viewportWidth / 2 ? "left" : "right";
  const edgeY: VerticalEdge =
    centerY < viewportHeight / 2 ? "top" : "bottom";

  const offsetX =
    edgeX === "left"
      ? Math.round(clampedLeft)
      : Math.round(Math.max(margin, viewportWidth - (clampedLeft + width)));
  const offsetY =
    edgeY === "top"
      ? Math.round(clampedTop)
      : Math.round(Math.max(margin, viewportHeight - (clampedTop + height)));

  return { edgeX, offsetX, edgeY, offsetY };
}

export function computeToolbarLayout(
  pos: SavedToolbarPosition,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN
): ComputedToolbarLayout {
  const maxOffsetX = Math.max(margin, viewportWidth - width - margin);
  const maxOffsetY = Math.max(margin, viewportHeight - height - margin);
  const offsetX = Math.round(clamp(pos.offsetX, margin, maxOffsetX));
  const offsetY = Math.round(clamp(pos.offsetY, margin, maxOffsetY));

  const left =
    pos.edgeX === "left" ? offsetX : viewportWidth - offsetX - width;
  const top =
    pos.edgeY === "top" ? offsetY : viewportHeight - offsetY - height;

  const spaceAbove = top;
  const spaceBelow = viewportHeight - (top + height);

  return {
    edgeX: pos.edgeX,
    edgeY: pos.edgeY,
    offsetX,
    offsetY,
    left,
    top,
    tipsBelow: spaceAbove < TIPS_BELOW_THRESHOLD_PX,
    menuBelow: spaceAbove < MENU_BELOW_THRESHOLD_PX && spaceBelow > spaceAbove,
  };
}

export interface ToolbarPositionController {
  reclamp: () => void;
  reset: () => void;
  isDragging: () => boolean;
  dispose: () => void;
}

export interface ToolbarPositionOptions {
  capsuleWrap: HTMLDivElement;
  launcherBtn: HTMLButtonElement;
  capsule: HTMLDivElement;
  dragGrip: HTMLDivElement;
  channelMenu: HTMLDivElement;
  isActive: () => boolean;
  onDragStart?: () => void;
}

export function createToolbarPositionController(
  opts: ToolbarPositionOptions
): ToolbarPositionController {
  const {
    capsuleWrap,
    launcherBtn,
    capsule,
    dragGrip,
    channelMenu,
    isActive,
    onDragStart,
  } = opts;

  let savedPos: SavedToolbarPosition =
    readSavedToolbarPosition() ?? { ...DEFAULT_TOOLBAR_POSITION };
  let dragging = false;
  let suppressNextClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;
  let activePointerId: number | null = null;
  let pointerCaptureTarget: HTMLElement | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginLeft = 0;
  let dragOriginTop = 0;
  let dragElWidth = 42;
  let dragElHeight = 42;
  let livePos: SavedToolbarPosition = savedPos;

  function measureActiveSize(): { width: number; height: number } {
    if (isActive()) {
      const rect = capsule.getBoundingClientRect();
      const measuredW = Math.max(rect.width, capsule.scrollWidth);
      return {
        width: measuredW > 42 ? measuredW : 360,
        height: rect.height > 0 ? rect.height : 42,
      };
    }
    const rect = launcherBtn.getBoundingClientRect();
    return {
      width: rect.width > 0 ? rect.width : 42,
      height: rect.height > 0 ? rect.height : 42,
    };
  }

  function applyPosition(
    pos: SavedToolbarPosition,
    explicitSize?: { width: number; height: number }
  ) {
    const { width, height } = explicitSize ?? measureActiveSize();
    const layout = computeToolbarLayout(
      pos,
      width,
      height,
      window.innerWidth,
      window.innerHeight
    );

    if (layout.edgeX === "left") {
      capsuleWrap.style.left = `${layout.offsetX}px`;
      capsuleWrap.style.right = "auto";
    } else {
      capsuleWrap.style.right = `${layout.offsetX}px`;
      capsuleWrap.style.left = "auto";
    }

    if (layout.edgeY === "top") {
      capsuleWrap.style.top = `${layout.offsetY}px`;
      capsuleWrap.style.bottom = "auto";
    } else {
      capsuleWrap.style.bottom = `${layout.offsetY}px`;
      capsuleWrap.style.top = "auto";
    }

    capsuleWrap.classList.toggle("anchor-left", layout.edgeX === "left");
    capsuleWrap.classList.toggle("tips-below", layout.tipsBelow);
    capsuleWrap.classList.toggle("menu-below", layout.menuBelow);
  }

  function scheduleClearSuppressClick() {
    if (suppressClickTimer) clearTimeout(suppressClickTimer);
    suppressClickTimer = setTimeout(() => {
      suppressNextClick = false;
      suppressClickTimer = null;
    }, 0);
  }

  function finishDrag(commit: boolean) {
    if (
      pointerCaptureTarget &&
      activePointerId !== null &&
      typeof pointerCaptureTarget.releasePointerCapture === "function"
    ) {
      try {
        if (pointerCaptureTarget.hasPointerCapture?.(activePointerId)) {
          pointerCaptureTarget.releasePointerCapture(activePointerId);
        }
      } catch {
        // ignore pointer capture release errors
      }
    }
    const wasDragging = dragging;
    dragging = false;
    activePointerId = null;
    pointerCaptureTarget = null;
    capsuleWrap.classList.remove("dragging");

    if (wasDragging) {
      if (commit) {
        savedPos = livePos;
        writeSavedToolbarPosition(savedPos);
      } else {
        applyPosition(savedPos);
      }
      suppressNextClick = true;
      scheduleClearSuppressClick();
    }
  }

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    if (e.composedPath().includes(channelMenu)) return;

    const activeEl = isActive() ? capsule : launcherBtn;
    const rect = activeEl.getBoundingClientRect();
    activePointerId = e.pointerId;
    pointerCaptureTarget = activeEl;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOriginLeft = rect.left;
    dragOriginTop = rect.top;
    dragElWidth = rect.width > 0 ? rect.width : 42;
    dragElHeight = rect.height > 0 ? rect.height : 42;
    livePos = savedPos;
    dragging = false;
  }

  function onPointerMove(e: PointerEvent) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;

    if (!dragging) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      dragging = true;
      capsuleWrap.classList.add("dragging");
      onDragStart?.();
      if (
        pointerCaptureTarget &&
        typeof pointerCaptureTarget.setPointerCapture === "function"
      ) {
        try {
          pointerCaptureTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore pointer capture errors
        }
      }
    }

    e.preventDefault();
    livePos = positionFromViewportCoords(
      dragOriginLeft + dx,
      dragOriginTop + dy,
      dragElWidth,
      dragElHeight,
      window.innerWidth,
      window.innerHeight
    );
    applyPosition(livePos, { width: dragElWidth, height: dragElHeight });
  }

  function onPointerUp(e: PointerEvent) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    finishDrag(true);
  }

  function onPointerCancel(e: PointerEvent) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    finishDrag(false);
  }

  function onWrapClickCapture(e: MouseEvent) {
    if (!suppressNextClick) return;
    e.preventDefault();
    e.stopPropagation();
    suppressNextClick = false;
    if (suppressClickTimer) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
  }

  function onGripDoubleClick(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    reset();
  }

  function reset() {
    savedPos = { ...DEFAULT_TOOLBAR_POSITION };
    livePos = savedPos;
    writeSavedToolbarPosition(null);
    applyPosition(savedPos);
  }

  launcherBtn.addEventListener("pointerdown", onPointerDown);
  capsule.addEventListener("pointerdown", onPointerDown);
  dragGrip.addEventListener("dblclick", onGripDoubleClick);
  capsuleWrap.addEventListener("click", onWrapClickCapture, true);
  window.addEventListener("pointermove", onPointerMove, { passive: false });
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);

  applyPosition(savedPos);

  return {
    reclamp: () => {
      if (!dragging) applyPosition(savedPos);
    },
    reset,
    isDragging: () => dragging,
    dispose: () => {
      finishDrag(false);
      if (suppressClickTimer) {
        clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
      launcherBtn.removeEventListener("pointerdown", onPointerDown);
      capsule.removeEventListener("pointerdown", onPointerDown);
      dragGrip.removeEventListener("dblclick", onGripDoubleClick);
      capsuleWrap.removeEventListener("click", onWrapClickCapture, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    },
  };
}
