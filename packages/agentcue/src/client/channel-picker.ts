import type { ActiveWatcher } from "../shared/types.ts";

export interface ChannelTarget {
  key: string;
  channel: string;
  label: string;
  origin?: string;
  projectRoot?: string;
  count: number;
}

export interface SavedChannelBinding {
  channel: string;
  label: string;
  projectRoot?: string;
}

export const STORAGE_CHANNEL_BINDING_KEY = "agentcue:channel-binding";

export const CHANNEL_PICKER_CSS = `
.channel-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.channel-wrap[hidden] {
  display: none !important;
}
.channel-pill {
  height: 28px;
  max-width: 138px;
  padding: 0 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  color: rgba(255, 255, 255, 0.9);
  font: 500 11px/1 ui-sans-serif, system-ui, -apple-system, sans-serif;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.channel-pill:hover {
  background: rgba(255, 255, 255, 0.12);
  border-color: rgba(255, 255, 255, 0.24);
}
.channel-pill.needs-selection {
  border-color: rgba(245, 158, 11, 0.7);
  background: rgba(245, 158, 11, 0.16);
  color: #fde68a;
}
.channel-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: #22c55e;
}
.channel-dot.offline {
  background: #94a3b8;
}
.channel-dot.warn {
  background: #f59e0b;
}
.channel-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.channel-caret {
  font-size: 9px;
  opacity: 0.7;
  flex-shrink: 0;
}
.channel-menu {
  position: absolute;
  bottom: calc(100% + 10px);
  right: 0;
  min-width: 196px;
  max-width: 260px;
  padding: 6px;
  border-radius: 12px;
  background: rgba(20, 22, 28, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(14px);
  display: none;
  flex-direction: column;
  gap: 2px;
  z-index: 2147483647;
  color: #f8fafc;
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
}
.channel-menu.open {
  display: flex;
}
.capsule-wrap.anchor-left .channel-menu {
  left: 0;
  right: auto;
}
.capsule-wrap.menu-below .channel-menu {
  bottom: auto;
  top: calc(100% + 10px);
}
.channel-menu-title {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: rgba(255, 255, 255, 0.48);
  padding: 4px 8px 6px;
}
.channel-item {
  width: 100%;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #f8fafc;
  padding: 7px 8px;
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  cursor: pointer;
  font-size: 12px;
  transition: background 100ms ease;
}
.channel-item:hover {
  background: rgba(255, 255, 255, 0.1);
}
.channel-item.selected {
  background: rgba(59, 130, 246, 0.22);
}
.channel-item-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
.channel-item-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.channel-item-meta {
  font-size: 10px;
  color: rgba(255, 255, 255, 0.5);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.channel-check {
  font-size: 11px;
  color: #60a5fa;
  flex-shrink: 0;
}
`;

export function dedupeWatchers(watchers: ActiveWatcher[]): ChannelTarget[] {
  const map = new Map<string, ChannelTarget>();
  for (const w of watchers) {
    const key = `${w.channel}::${w.label}::${w.projectRoot ?? ""}`;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      if (!existing.origin && w.origin) existing.origin = w.origin;
    } else {
      map.set(key, {
        key,
        channel: w.channel,
        label: w.label || w.channel,
        origin: w.origin,
        projectRoot: w.projectRoot,
        count: 1,
      });
    }
  }
  return Array.from(map.values());
}

export function readSavedChannelBinding(): SavedChannelBinding | null {
  try {
    const raw = localStorage.getItem(STORAGE_CHANNEL_BINDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedChannelBinding>;
    if (typeof parsed.channel === "string" && parsed.channel.trim()) {
      return {
        channel: parsed.channel.trim(),
        label:
          typeof parsed.label === "string" && parsed.label.trim()
            ? parsed.label.trim()
            : parsed.channel.trim(),
        ...(typeof parsed.projectRoot === "string" && parsed.projectRoot.trim()
          ? { projectRoot: parsed.projectRoot.trim() }
          : {}),
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function writeSavedChannelBinding(
  binding: SavedChannelBinding | null
): void {
  try {
    if (!binding) {
      localStorage.removeItem(STORAGE_CHANNEL_BINDING_KEY);
    } else {
      localStorage.setItem(
        STORAGE_CHANNEL_BINDING_KEY,
        JSON.stringify(binding)
      );
    }
  } catch {
    // ignore storage errors
  }
}

export interface ChannelSelectionResult {
  ready: boolean;
  channel?: string;
  projectRoot?: string;
}

export interface ChannelPickerController {
  update: (connected: boolean, watchers: ActiveWatcher[]) => void;
  resolveForSend: (
    onSelectedAfterPrompt: (triggerEvent?: Event) => void
  ) => ChannelSelectionResult;
  closeMenu: () => void;
  isMenuOpen: () => boolean;
  dispose: () => void;
}

export interface ChannelPickerElements {
  wrap: HTMLDivElement;
  pillBtn: HTMLButtonElement;
  dotEl: HTMLSpanElement;
  labelEl: HTMLSpanElement;
  menuEl: HTMLDivElement;
}

export function createChannelPicker(opts: {
  elements: ChannelPickerElements;
  pageOrigin: string;
}): ChannelPickerController {
  const { wrap, pillBtn, dotEl, labelEl, menuEl } = opts.elements;

  let connected = false;
  let targets: ChannelTarget[] = [];
  let savedBinding: SavedChannelBinding | null = readSavedChannelBinding();
  let menuOpen = false;
  let pendingSendCallback: ((triggerEvent?: Event) => void) | null = null;

  function findMatchingOnline(
    binding: SavedChannelBinding | null
  ): ChannelTarget | undefined {
    if (!binding) return undefined;
    if (binding.projectRoot) {
      const exact = targets.find(
        (t) =>
          t.channel === binding.channel && t.projectRoot === binding.projectRoot
      );
      if (exact) return exact;
    }
    return targets.find(
      (t) => t.label === binding.label || t.channel === binding.channel
    );
  }

  function getEffectiveTarget(): {
    binding: SavedChannelBinding | null;
    online: boolean;
    needsSelection: boolean;
  } {
    const matchedSaved = findMatchingOnline(savedBinding);
    if (matchedSaved) {
      return {
        binding: {
          channel: matchedSaved.channel,
          label: matchedSaved.label,
          projectRoot: matchedSaved.projectRoot,
        },
        online: true,
        needsSelection: false,
      };
    }

    if (savedBinding) {
      return { binding: savedBinding, online: false, needsSelection: false };
    }

    const originMatched = targets.find((t) => t.origin === opts.pageOrigin);
    if (originMatched) {
      return {
        binding: {
          channel: originMatched.channel,
          label: originMatched.label,
          projectRoot: originMatched.projectRoot,
        },
        online: true,
        needsSelection: false,
      };
    }

    if (targets.length === 1) {
      const only = targets[0];
      return {
        binding: {
          channel: only.channel,
          label: only.label,
          projectRoot: only.projectRoot,
        },
        online: true,
        needsSelection: false,
      };
    }

    if (targets.length >= 2) {
      return { binding: null, online: false, needsSelection: true };
    }

    return { binding: null, online: false, needsSelection: false };
  }

  function selectTarget(target: ChannelTarget, triggerEvent?: Event) {
    savedBinding = {
      channel: target.channel,
      label: target.label,
      projectRoot: target.projectRoot,
    };
    writeSavedChannelBinding(savedBinding);
    const cb = pendingSendCallback;
    pendingSendCallback = null;
    closeMenu();
    render();
    cb?.(triggerEvent);
  }

  function renderMenu() {
    menuEl.textContent = "";
    const title = document.createElement("div");
    title.className = "channel-menu-title";
    title.textContent = pendingSendCallback
      ? "Select target Agent to send"
      : "Target Agent";
    menuEl.appendChild(title);

    const effective = getEffectiveTarget();
    for (const t of targets) {
      const item = document.createElement("button");
      item.type = "button";
      const isSelected =
        effective.binding?.channel === t.channel &&
        (!effective.binding.projectRoot ||
          effective.binding.projectRoot === t.projectRoot);
      item.className = `channel-item${isSelected ? " selected" : ""}`;

      const dot = document.createElement("span");
      dot.className = "channel-dot";
      item.appendChild(dot);

      const textWrap = document.createElement("span");
      textWrap.className = "channel-item-text";
      const nameEl = document.createElement("span");
      nameEl.className = "channel-item-name";
      nameEl.textContent = t.label;
      textWrap.appendChild(nameEl);

      const meta = t.origin || t.projectRoot;
      if (meta) {
        const metaEl = document.createElement("span");
        metaEl.className = "channel-item-meta";
        metaEl.textContent = meta;
        textWrap.appendChild(metaEl);
      }
      item.appendChild(textWrap);

      if (isSelected) {
        const check = document.createElement("span");
        check.className = "channel-check";
        check.textContent = "✓";
        item.appendChild(check);
      }

      item.addEventListener("click", (e) => {
        e.stopPropagation();
        selectTarget(t, e);
      });
      menuEl.appendChild(item);
    }

    if (savedBinding && !findMatchingOnline(savedBinding)) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "channel-item selected";
      const dot = document.createElement("span");
      dot.className = "channel-dot offline";
      item.appendChild(dot);

      const textWrap = document.createElement("span");
      textWrap.className = "channel-item-text";
      const nameEl = document.createElement("span");
      nameEl.className = "channel-item-name";
      nameEl.textContent = savedBinding.label;
      const metaEl = document.createElement("span");
      metaEl.className = "channel-item-meta";
      metaEl.textContent = "Offline (queues until online)";
      textWrap.appendChild(nameEl);
      textWrap.appendChild(metaEl);
      item.appendChild(textWrap);
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMenu();
      });
      menuEl.appendChild(item);
    }
  }

  function render() {
    const effective = getEffectiveTarget();
    const shouldShow =
      connected && (targets.length > 0 || Boolean(savedBinding));
    wrap.hidden = !shouldShow;
    if (!shouldShow) {
      closeMenu();
      return;
    }

    pillBtn.classList.toggle("needs-selection", effective.needsSelection);
    if (effective.needsSelection) {
      dotEl.className = "channel-dot warn";
      labelEl.textContent = "Select agent";
      pillBtn.setAttribute(
        "data-tip",
        `${targets.length} Agents online · Choose target for this site`
      );
    } else if (effective.binding) {
      dotEl.className = effective.online
        ? "channel-dot"
        : "channel-dot offline";
      labelEl.textContent = effective.binding.label;
      pillBtn.setAttribute(
        "data-tip",
        effective.online
          ? `Sending to ${effective.binding.label} · Click to switch`
          : `Bound to ${effective.binding.label} (offline · queues until online)`
      );
    }

    if (menuOpen) renderMenu();
  }

  function openMenu() {
    menuOpen = true;
    renderMenu();
    menuEl.classList.add("open");
  }

  function closeMenu() {
    menuOpen = false;
    pendingSendCallback = null;
    menuEl.classList.remove("open");
  }

  pillBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menuOpen) closeMenu();
    else openMenu();
  });

  const onDocClick = (e: MouseEvent) => {
    if (!menuOpen) return;
    if (!e.composedPath().includes(wrap)) {
      closeMenu();
    }
  };
  window.addEventListener("click", onDocClick, true);

  return {
    update(nextConnected: boolean, watchers: ActiveWatcher[]) {
      connected = nextConnected;
      targets = dedupeWatchers(watchers);
      render();
    },
    resolveForSend(
      onSelectedAfterPrompt: (triggerEvent?: Event) => void
    ): ChannelSelectionResult {
      const effective = getEffectiveTarget();
      if (effective.needsSelection) {
        pendingSendCallback = onSelectedAfterPrompt;
        openMenu();
        return { ready: false };
      }
      if (!effective.binding) {
        return { ready: true };
      }
      return {
        ready: true,
        channel: effective.binding.channel,
        projectRoot: effective.binding.projectRoot,
      };
    },
    closeMenu,
    isMenuOpen: () => menuOpen,
    dispose() {
      window.removeEventListener("click", onDocClick, true);
    },
  };
}
