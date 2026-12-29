import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pinCoords, type ActivePin } from "../src/client/dom.ts";
import {
  clearDraftPins,
  createDraftPinsController,
  DRAFT_TTL_MS,
  readDraftPins,
  STORAGE_DRAFT_PINS_KEY,
  writeDraftPins,
  type DraftStorage,
} from "../src/client/draft-pins.ts";

function createMemoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

function makeContext(
  overrides: Partial<ActivePin["context"]> = {}
): ActivePin["context"] {
  return {
    selector: "#submit-btn",
    tagName: "button",
    breadcrumb: "main > button#submit-btn",
    outerHTML: '<button id="submit-btn">Submit</button>',
    textExcerpt: "Submit",
    boundingBox: { x: 100, y: 200, width: 120, height: 40 },
    computedStyles: {},
    ...overrides,
  };
}

function makePin(overrides: Partial<ActivePin> = {}): ActivePin {
  return {
    id: overrides.id ?? "pin-1",
    el: overrides.el ?? null,
    relX: overrides.relX ?? 0.5,
    relY: overrides.relY ?? 0.5,
    note: overrides.note ?? "Fix button spacing",
    context: overrides.context ?? makeContext(),
  };
}

describe("draft-pins persistence", () => {
  it("persists committed pins and live popover draft text, then restores activePinId", () => {
    const storage = createMemoryStorage();
    const fakeBtn = { id: "submit-btn" } as unknown as Element;
    const fakeDoc = {
      querySelector: (sel: string) => (sel === "#submit-btn" ? fakeBtn : null),
    };

    const p1 = makePin({ id: "pin-1", note: "Existing note" });
    const p2 = makePin({
      id: "pin-2",
      note: "",
      context: makeContext({
        selector: ".card > h2",
        tagName: "h2",
        boundingBox: { x: 40, y: 80, width: 200, height: 32 },
      }),
    });

    writeDraftPins(
      "/dashboard",
      {
        pins: [p1, p2],
        activePinId: "pin-2",
        liveDraftText: "写了30个字还没发 ",
      },
      { storage, now: 1000 }
    );

    const restored = readDraftPins("/dashboard", {
      storage,
      now: 2000,
      doc: fakeDoc,
    });
    assert.equal(restored.pins.length, 2);
    assert.equal(restored.pins[0].id, "pin-1");
    assert.equal(restored.pins[0].note, "Existing note");
    assert.equal(restored.pins[0].el, fakeBtn);
    assert.equal(restored.pins[1].id, "pin-2");
    assert.equal(restored.pins[1].note, "写了30个字还没发 ");
    assert.equal(restored.pins[1].el, null);
    assert.equal(restored.activePinId, "pin-2");
  });

  it("ignores completely empty pins and removes the storage key when empty", () => {
    const storage = createMemoryStorage();
    const emptyPin = makePin({ id: "pin-empty", note: "" });

    writeDraftPins(
      "/settings",
      {
        pins: [emptyPin],
        activePinId: "pin-empty",
        liveDraftText: "   ",
      },
      { storage, now: 1000 }
    );

    assert.equal(storage.getItem(STORAGE_DRAFT_PINS_KEY), null);
    const restored = readDraftPins("/settings", { storage, now: 1000, doc: null });
    assert.deepEqual(restored, { pins: [], activePinId: null });
  });

  it("isolates drafts by pathname and clears only the target pathname", () => {
    const storage = createMemoryStorage();
    writeDraftPins(
      "/page-a",
      { pins: [makePin({ id: "a1", note: "Note A" })], activePinId: null },
      { storage, now: 1000 }
    );
    writeDraftPins(
      "/page-b",
      { pins: [makePin({ id: "b1", note: "Note B" })], activePinId: "b1" },
      { storage, now: 1000 }
    );

    assert.equal(
      readDraftPins("/page-a", { storage, now: 1500, doc: null }).pins[0]?.note,
      "Note A"
    );
    assert.equal(
      readDraftPins("/page-b", { storage, now: 1500, doc: null }).activePinId,
      "b1"
    );

    clearDraftPins("/page-a", { storage, now: 2000 });
    assert.equal(
      readDraftPins("/page-a", { storage, now: 2000, doc: null }).pins.length,
      0
    );
    assert.equal(
      readDraftPins("/page-b", { storage, now: 2000, doc: null }).pins[0]?.note,
      "Note B"
    );
  });

  it("prunes entries older than 24h while keeping fresh paths", () => {
    const storage = createMemoryStorage();
    const t0 = 1_700_000_000_000;
    writeDraftPins(
      "/old",
      { pins: [makePin({ id: "old-1", note: "Stale" })], activePinId: null },
      { storage, now: t0 }
    );
    writeDraftPins(
      "/fresh",
      { pins: [makePin({ id: "fresh-1", note: "Recent" })], activePinId: null },
      { storage, now: t0 + DRAFT_TTL_MS - 1000 }
    );

    const checkNow = t0 + DRAFT_TTL_MS + 1;
    const oldRestored = readDraftPins("/old", {
      storage,
      now: checkNow,
      doc: null,
    });
    assert.deepEqual(oldRestored, { pins: [], activePinId: null });

    const rawAfterPrune = JSON.parse(
      storage.getItem(STORAGE_DRAFT_PINS_KEY) || "{}"
    ) as Record<string, unknown>;
    assert.equal("/old" in rawAfterPrune, false);
    assert.equal("/fresh" in rawAfterPrune, true);
  });

  it("handles corrupted JSON and throwing storage safely without throwing", () => {
    const storage = createMemoryStorage();
    storage.setItem(STORAGE_DRAFT_PINS_KEY, "{not-valid-json");
    assert.deepEqual(
      readDraftPins("/", { storage, now: 1000, doc: null }),
      { pins: [], activePinId: null }
    );
    assert.equal(storage.getItem(STORAGE_DRAFT_PINS_KEY), null);

    const brokenStorage: DraftStorage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
      removeItem() {
        throw new Error("denied");
      },
    };
    assert.doesNotThrow(() => {
      writeDraftPins(
        "/",
        { pins: [makePin()], activePinId: null },
        { storage: brokenStorage, now: 1000 }
      );
      readDraftPins("/", { storage: brokenStorage, now: 1000, doc: null });
    });
  });

  it("debounces scheduleSave and flushes immediately on saveNow", async () => {
    const storage = createMemoryStorage();
    let liveText = "Draft";
    const pin = makePin({ id: "p-live", note: "" });
    const ctrl = createDraftPinsController({
      getPathname: () => "/editor",
      getSnapshot: () => ({
        pins: [pin],
        activePinId: "p-live",
        liveDraftText: liveText,
      }),
      storage,
      doc: null,
      debounceMs: 30,
      now: () => 5000,
    });

    ctrl.scheduleSave();
    assert.equal(storage.getItem(STORAGE_DRAFT_PINS_KEY), null);

    liveText = "Draft updated";
    ctrl.scheduleSave();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctrl.restore().pins[0]?.note, "Draft updated");

    liveText = "Draft before unload";
    ctrl.scheduleSave();
    ctrl.saveNow();
    assert.equal(ctrl.restore().pins[0]?.note, "Draft before unload");

    ctrl.clear();
    assert.deepEqual(ctrl.restore(), { pins: [], activePinId: null });
    ctrl.dispose();
  });
});

describe("draft-pins controller cross-tab safety", () => {
  it("does not let an unchanged instance overwrite or resurrect drafts changed by another tab", () => {
    const storage = createMemoryStorage();
    const makeCtrl = (pins: ActivePin[]) =>
      createDraftPinsController({
        getPathname: () => "/shared",
        getSnapshot: () => ({ pins, activePinId: null }),
        storage,
        doc: null,
        now: () => 5000,
      });

    // Tab B loads before any draft exists.
    const tabBPins: ActivePin[] = [];
    const tabB = makeCtrl(tabBPins);
    tabB.restore();

    // Tab A writes drafts afterwards.
    writeDraftPins(
      "/shared",
      { pins: [makePin({ id: "a1", note: "From tab A" })], activePinId: null },
      { storage, now: 5000 }
    );

    // Tab B unloads without edits: must not delete tab A's drafts.
    tabB.saveNow();
    assert.equal(
      readDraftPins("/shared", { storage, now: 5000, doc: null }).pins[0]?.note,
      "From tab A"
    );

    // Tab B edits: its own change is written.
    tabBPins.push(makePin({ id: "b1", note: "From tab B" }));
    tabB.saveNow();
    assert.equal(
      readDraftPins("/shared", { storage, now: 5000, doc: null }).pins[0]?.note,
      "From tab B"
    );

    // Tab C restored tab B's draft; tab B then clears explicitly.
    const tabCPins = readDraftPins("/shared", {
      storage,
      now: 5000,
      doc: null,
    }).pins;
    const tabC = makeCtrl(tabCPins);
    tabC.restore();
    tabB.clear();
    // Tab C unloads without edits: must not resurrect the cleared draft.
    tabC.saveNow();
    assert.deepEqual(
      readDraftPins("/shared", { storage, now: 5000, doc: null }),
      { pins: [], activePinId: null }
    );
  });

  it("flushes a pending debounced save on dispose", async () => {
    const storage = createMemoryStorage();
    const pin = makePin({ id: "p-dispose", note: "" });
    const ctrl = createDraftPinsController({
      getPathname: () => "/dispose",
      getSnapshot: () => ({
        pins: [pin],
        activePinId: "p-dispose",
        liveDraftText: "Typed before unmount",
      }),
      storage,
      doc: null,
      debounceMs: 30,
      now: () => 5000,
    });
    ctrl.restore();
    ctrl.scheduleSave();
    ctrl.dispose();
    assert.equal(
      readDraftPins("/dispose", { storage, now: 5000, doc: null }).pins[0]
        ?.note,
      "Typed before unmount"
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      readDraftPins("/dispose", { storage, now: 5000, doc: null }).pins.length,
      1
    );
  });
});

describe("pinCoords lazy DOM re-attachment and boundingBox fallback", () => {
  it("falls back to boundingBox + relX/relY when element is missing, then lazily re-attaches when mounted", () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    let mountedEl: Element | null = null;

    globalThis.window = {
      innerWidth: 1200,
      innerHeight: 800,
    } as unknown as Window & typeof globalThis;
    globalThis.document = {
      querySelector: (sel: string) => (sel === "#lazy-target" ? mountedEl : null),
    } as unknown as Document;

    try {
      const pin = makePin({
        el: null,
        relX: 0.25,
        relY: 0.5,
        context: makeContext({
          selector: "#lazy-target",
          tagName: "div",
          boundingBox: { x: 100, y: 200, width: 200, height: 80 },
        }),
      });

      // Not in DOM yet -> uses saved boundingBox * relX/relY
      const fallback = pinCoords(pin);
      assert.deepEqual(fallback, { x: 150, y: 240 });
      assert.equal(pin.el, null);

      // SPA mounts the element later at a new position -> lazily re-attaches
      mountedEl = {
        isConnected: true,
        getBoundingClientRect: () => ({
          left: 300,
          top: 400,
          width: 100,
          height: 60,
        }),
      } as unknown as Element;

      const attached = pinCoords(pin);
      assert.deepEqual(attached, { x: 325, y: 430 });
      assert.equal(pin.el, mountedEl);
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });
});
