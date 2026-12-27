import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createHoverNav,
  handleHoverWheelEvent,
} from "../src/client/hover-nav.ts";
import {
  bindPopoverInputEvents,
  handleOverlayKeydown,
  isComposingKeyEvent,
  type OverlayShortcutContext,
} from "../src/client/shortcuts.ts";

interface FakeEvent {
  type: string;
  key?: string;
  code?: string;
  keyCode?: number;
  isComposing?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isTrusted?: boolean;
  deltaY?: number;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
  composedPath: () => unknown[];
}

function makeFakeEvent(opts: Partial<FakeEvent> = {}): FakeEvent {
  const ev: FakeEvent = {
    type: opts.type ?? "keydown",
    key: opts.key,
    code: opts.code,
    keyCode: opts.keyCode ?? 0,
    isComposing: opts.isComposing ?? false,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    altKey: opts.altKey ?? false,
    isTrusted: opts.isTrusted ?? true,
    deltaY: opts.deltaY ?? 0,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.propagationStopped = true;
    },
    composedPath: () => [],
  };
  return ev;
}

class FakeTarget {
  listeners = new Map<string, Array<(e: FakeEvent) => void>>();
  addEventListener(type: string, fn: (e: FakeEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(e: FakeEvent) {
    for (const fn of this.listeners.get(e.type) ?? []) fn(e);
  }
}

interface FakeEl {
  tagName: string;
  parentElement: FakeEl | null;
  children: FakeEl[];
  isConnected: boolean;
  getBoundingClientRect: () => { width: number; height: number };
}

function makeEl(
  tag: string,
  parent: FakeEl | null = null,
  size = { width: 100, height: 40 }
): FakeEl {
  const el: FakeEl = {
    tagName: tag.toUpperCase(),
    parentElement: parent,
    children: [],
    isConnected: true,
    getBoundingClientRect: () => size,
  };
  if (parent) parent.children.push(el);
  return el;
}

describe("popover input isolation & macOS IME safety", () => {
  it("stops propagation of Backspace, Space, typing, and focusin events so host hotkeys cannot hijack them", () => {
    const popover = new FakeTarget();
    const popInput = new FakeTarget();
    let commits = 0;
    let cancels = 0;
    let primaries = 0;
    let inputs = 0;

    bindPopoverInputEvents(
      popover as unknown as HTMLElement,
      popInput as unknown as HTMLTextAreaElement,
      {
        onInput: () => inputs++,
        onPrimaryAction: () => primaries++,
        onCommit: () => commits++,
        onCancel: () => cancels++,
      }
    );

    for (const key of ["Backspace", "Delete", " ", "ArrowLeft", "a"]) {
      const kd = makeFakeEvent({ type: "keydown", key });
      popInput.dispatch(kd);
      assert.equal(kd.propagationStopped, true, `keydown(${key}) must stopPropagation`);
      assert.equal(kd.defaultPrevented, false, `keydown(${key}) must not preventDefault`);
    }

    for (const type of ["keyup", "keypress", "beforeinput", "input"]) {
      const ev = makeFakeEvent({ type });
      popInput.dispatch(ev);
      assert.equal(ev.propagationStopped, true, `${type} must stopPropagation`);
    }
    assert.equal(inputs, 1);

    const focusEv = makeFakeEvent({ type: "focusin" });
    popover.dispatch(focusEv);
    assert.equal(focusEv.propagationStopped, true);

    assert.equal(commits, 0);
    assert.equal(cancels, 0);
    assert.equal(primaries, 0);
  });

  it("does not commit or cancel during macOS IME composition (isComposing or keyCode 229)", () => {
    const popover = new FakeTarget();
    const popInput = new FakeTarget();
    let commits = 0;
    let cancels = 0;
    let primaries = 0;

    bindPopoverInputEvents(
      popover as unknown as HTMLElement,
      popInput as unknown as HTMLTextAreaElement,
      {
        onInput: () => {},
        onPrimaryAction: () => primaries++,
        onCommit: () => commits++,
        onCancel: () => cancels++,
      }
    );

    const imeEnter = makeFakeEvent({ key: "Enter", isComposing: true });
    popInput.dispatch(imeEnter);
    assert.equal(imeEnter.defaultPrevented, false);
    assert.equal(imeEnter.propagationStopped, true);
    assert.equal(commits, 0);

    const ime229Enter = makeFakeEvent({ key: "Enter", keyCode: 229 });
    popInput.dispatch(ime229Enter);
    assert.equal(ime229Enter.defaultPrevented, false);
    assert.equal(commits, 0);

    const imeEsc = makeFakeEvent({ key: "Escape", isComposing: true });
    popInput.dispatch(imeEsc);
    assert.equal(imeEsc.defaultPrevented, false);
    assert.equal(cancels, 0);

    // Non-composing Enter commits, Shift+Enter inserts newline, Cmd+Enter triggers primaryAction
    const plainEnter = makeFakeEvent({ key: "Enter" });
    popInput.dispatch(plainEnter);
    assert.equal(plainEnter.defaultPrevented, true);
    assert.equal(commits, 1);

    const shiftEnter = makeFakeEvent({ key: "Enter", shiftKey: true });
    popInput.dispatch(shiftEnter);
    assert.equal(shiftEnter.defaultPrevented, false);
    assert.equal(commits, 1);

    const cmdEnter = makeFakeEvent({ key: "Enter", metaKey: true });
    popInput.dispatch(cmdEnter);
    assert.equal(cmdEnter.defaultPrevented, true);
    assert.equal(primaries, 1);

    assert.equal(isComposingKeyEvent(imeEnter as unknown as KeyboardEvent), true);
    assert.equal(isComposingKeyEvent(ime229Enter as unknown as KeyboardEvent), true);
    assert.equal(isComposingKeyEvent(plainEnter as unknown as KeyboardEvent), false);
  });
});

describe("overlay shortcuts & Solo mode primary action", () => {
  function makeCtx(overrides: Partial<OverlayShortcutContext> = {}) {
    const calls: string[] = [];
    const ctx: OverlayShortcutContext = {
      requireTrustedSend: false,
      isActive: () => true,
      isPickMode: () => true,
      isConnected: () => false,
      hasActivePin: () => false,
      hasAnyPins: () => true,
      hasReadyPins: () => true,
      setActive: (v) => calls.push(`active:${v}`),
      setPickMode: (v) => calls.push(`pick:${v}`),
      closePopover: (v) => calls.push(`close:${v}`),
      primaryAction: () => calls.push("primary"),
      dispatchCue: () => calls.push("send"),
      copyMarkdown: () => calls.push("copy"),
      clearAllPins: () => calls.push("clear"),
      toggleMarkers: () => calls.push("toggleMarkers"),
      stepHover: (dir) => {
        calls.push(`step:${dir}`);
        return true;
      },
      ...overrides,
    };
    return { ctx, calls };
  }

  it("routes Cmd+Enter to primaryAction and disables KeyS in Solo mode", () => {
    const { ctx, calls } = makeCtx({ isConnected: () => false });

    const cmdEnter = makeFakeEvent({ key: "Enter", metaKey: true });
    handleOverlayKeydown(cmdEnter as unknown as KeyboardEvent, ctx);
    assert.equal(cmdEnter.defaultPrevented, true);
    assert.deepEqual(calls, ["primary"]);

    const keyS = makeFakeEvent({ code: "KeyS", key: "s" });
    handleOverlayKeydown(keyS as unknown as KeyboardEvent, ctx);
    assert.equal(keyS.defaultPrevented, false);
    assert.deepEqual(calls, ["primary"]);

    const keyC = makeFakeEvent({ code: "KeyC", key: "c" });
    handleOverlayKeydown(keyC as unknown as KeyboardEvent, ctx);
    assert.equal(keyC.defaultPrevented, true);
    assert.deepEqual(calls, ["primary", "copy"]);
  });

  it("handles ArrowUp / ArrowDown hover stepping in Pick mode and ignores IME events", () => {
    const { ctx, calls } = makeCtx();

    const up = makeFakeEvent({ key: "ArrowUp" });
    handleOverlayKeydown(up as unknown as KeyboardEvent, ctx);
    assert.equal(up.defaultPrevented, true);
    assert.equal(up.propagationStopped, true);

    const down = makeFakeEvent({ key: "ArrowDown" });
    handleOverlayKeydown(down as unknown as KeyboardEvent, ctx);
    assert.equal(down.defaultPrevented, true);

    const imeEsc = makeFakeEvent({ key: "Escape", isComposing: true });
    handleOverlayKeydown(imeEsc as unknown as KeyboardEvent, ctx);
    assert.equal(imeEsc.defaultPrevented, false);

    assert.deepEqual(calls, ["step:parent", "step:child"]);
  });
});

describe("hover parent/child navigation (ArrowUp/Down & Alt+Wheel)", () => {
  it("steps up to parent, steps back down stack, drills into visible child, and preserves adjustment until pointer moves", () => {
    const body = makeEl("body", null);
    const section = makeEl("section", body);
    const card = makeEl("div", section);
    const hiddenSpan = makeEl("span", card, { width: 0, height: 0 });
    const btn = makeEl("button", card);
    const host = makeEl("agentcue-root", null);
    assert.ok(hiddenSpan);

    const nav = createHoverNav(host as unknown as Element);
    assert.equal(nav.setFromPointer(btn as unknown as Element), btn);

    // Step up: btn -> card -> section -> body -> null
    assert.equal(nav.stepParent(), card);
    assert.equal(nav.stepParent(), section);
    // Same raw pointer element does not clobber manual parent adjustment
    assert.equal(nav.setFromPointer(btn as unknown as Element), section);
    assert.equal(nav.stepParent(), body);
    assert.equal(nav.stepParent(), null);

    // Step back down exact stack: body -> section -> card -> btn
    assert.equal(nav.stepChild(), section);
    assert.equal(nav.stepChild(), card);
    assert.equal(nav.stepChild(), btn);
    assert.equal(nav.stepChild(), null);

    // Moving pointer to card resets stack; stepping down skips zero-size hiddenSpan and selects btn
    assert.equal(nav.setFromPointer(card as unknown as Element), card);
    assert.equal(nav.stepChild(), btn);

    // Alt + wheel up steps parent, plain wheel is ignored
    const selected: Element[] = [];
    const plainWheel = makeFakeEvent({ type: "wheel", altKey: false, deltaY: -100 });
    assert.equal(
      handleHoverWheelEvent(
        plainWheel as unknown as WheelEvent,
        nav,
        () => true,
        (el) => selected.push(el)
      ),
      false
    );
    assert.equal(plainWheel.defaultPrevented, false);

    const altWheelUp = makeFakeEvent({ type: "wheel", altKey: true, deltaY: -100 });
    assert.equal(
      handleHoverWheelEvent(
        altWheelUp as unknown as WheelEvent,
        nav,
        () => true,
        (el) => selected.push(el)
      ),
      true
    );
    assert.equal(altWheelUp.defaultPrevented, true);
    assert.equal(altWheelUp.propagationStopped, true);
    assert.equal(selected[0], card);

    // Adjusted target applies only while the click still lands on the hovered element
    assert.equal(nav.setFromPointer(btn as unknown as Element), btn);
    assert.equal(nav.stepParent(), card);
    assert.equal(nav.resolveForClick(btn as unknown as Element), card);
    assert.equal(nav.resolveForClick(section as unknown as Element), null);
    assert.equal(nav.resolveForClick(null), null);
  });
});
