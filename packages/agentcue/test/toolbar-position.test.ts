import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeToolbarLayout,
  DEFAULT_TOOLBAR_POSITION,
  normalizeSavedPosition,
  positionFromViewportCoords,
  readSavedToolbarPosition,
  STORAGE_TOOLBAR_POSITION_KEY,
  VIEWPORT_MARGIN,
  writeSavedToolbarPosition,
} from "../src/client/toolbar-position.ts";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("toolbar-position math and persistence", () => {
  it("anchors to nearest horizontal and vertical edges from viewport coords", () => {
    const bottomRight = positionFromViewportCoords(1200, 740, 42, 42, 1280, 800);
    assert.deepEqual(bottomRight, {
      edgeX: "right",
      offsetX: 38,
      edgeY: "bottom",
      offsetY: 18,
    });

    const topLeft = positionFromViewportCoords(20, 24, 42, 42, 1280, 800);
    assert.deepEqual(topLeft, {
      edgeX: "left",
      offsetX: 20,
      edgeY: "top",
      offsetY: 24,
    });

    const topRight = positionFromViewportCoords(900, 12, 300, 42, 1280, 800);
    assert.deepEqual(topRight, {
      edgeX: "right",
      offsetX: 80,
      edgeY: "top",
      offsetY: 12,
    });
  });

  it("clamps out-of-bounds drag coordinates within viewport safe margin", () => {
    const clampedTopLeft = positionFromViewportCoords(-50, -30, 42, 42, 1000, 700);
    assert.deepEqual(clampedTopLeft, {
      edgeX: "left",
      offsetX: VIEWPORT_MARGIN,
      edgeY: "top",
      offsetY: VIEWPORT_MARGIN,
    });

    const clampedBottomRight = positionFromViewportCoords(
      2000,
      1500,
      42,
      42,
      1000,
      700
    );
    assert.deepEqual(clampedBottomRight, {
      edgeX: "right",
      offsetX: VIEWPORT_MARGIN,
      edgeY: "bottom",
      offsetY: VIEWPORT_MARGIN,
    });
  });

  it("keeps edge-anchored toolbar pinned on resize and temporarily clamps on tiny viewports", () => {
    const saved = {
      edgeX: "right" as const,
      offsetX: 300,
      edgeY: "bottom" as const,
      offsetY: 20,
    };

    const wide = computeToolbarLayout(saved, 360, 42, 1200, 800);
    assert.equal(wide.offsetX, 300);
    assert.equal(wide.left, 1200 - 300 - 360);
    assert.equal(wide.tipsBelow, false);
    assert.equal(wide.menuBelow, false);

    // Narrow viewport (e.g. DevTools opened) clamps offsetX so expanded capsule stays visible
    const narrow = computeToolbarLayout(saved, 360, 42, 500, 800);
    assert.equal(narrow.offsetX, 500 - 360 - VIEWPORT_MARGIN);
    assert.equal(narrow.left, VIEWPORT_MARGIN);
  });

  it("flips tooltips and channel menu downward near the top edge", () => {
    const nearTop = computeToolbarLayout(
      { edgeX: "left", offsetX: 16, edgeY: "top", offsetY: 16 },
      360,
      42,
      1200,
      800
    );
    assert.equal(nearTop.tipsBelow, true);
    assert.equal(nearTop.menuBelow, true);

    const midUpper = computeToolbarLayout(
      { edgeX: "left", offsetX: 16, edgeY: "top", offsetY: 120 },
      360,
      42,
      1200,
      800
    );
    assert.equal(midUpper.tipsBelow, false);
    assert.equal(midUpper.menuBelow, true);

    const bottomDefault = computeToolbarLayout(
      DEFAULT_TOOLBAR_POSITION,
      360,
      42,
      1200,
      800
    );
    assert.equal(bottomDefault.tipsBelow, false);
    assert.equal(bottomDefault.menuBelow, false);
  });

  it("persists, validates, and clears saved positions in storage safely", () => {
    const storage = createMemoryStorage();
    assert.equal(readSavedToolbarPosition(storage), null);

    const pos = {
      edgeX: "left" as const,
      offsetX: 24,
      edgeY: "top" as const,
      offsetY: 48,
    };
    writeSavedToolbarPosition(pos, storage);
    assert.deepEqual(readSavedToolbarPosition(storage), pos);

    // Invalid payloads are rejected gracefully
    storage.setItem(STORAGE_TOOLBAR_POSITION_KEY, "{bad-json");
    assert.equal(readSavedToolbarPosition(storage), null);
    assert.equal(
      normalizeSavedPosition({ edgeX: "center", offsetX: 10, edgeY: "top", offsetY: 10 }),
      null
    );
    assert.equal(
      normalizeSavedPosition({ edgeX: "left", offsetX: -5, edgeY: "top", offsetY: 10 }),
      null
    );

    // Reset removes the key
    writeSavedToolbarPosition(pos, storage);
    writeSavedToolbarPosition(null, storage);
    assert.equal(storage.getItem(STORAGE_TOOLBAR_POSITION_KEY), null);
  });
});
