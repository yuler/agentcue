import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeStatusView, hasActiveWatchers } from "../src/client/feedback.ts";
import {
  MAX_DRAFT_AGE_MS,
  normalizePageKey,
  pruneDraftMap,
  rehydrateDraftPins,
  serializeActivePins,
} from "../src/client/draft-store.ts";
import type { DaemonState, PinContext } from "../src/shared/types.ts";
import type { PageDraftRecord } from "../src/client/transport.ts";

const sampleContext: PinContext = {
  tagName: "button",
  selector: "#cta",
  breadcrumb: "body > button#cta",
  outerHTML: '<button id="cta">Buy</button>',
  textExcerpt: "Buy",
  computedStyles: {},
  boundingBox: { x: 10, y: 20, width: 100, height: 36 },
};

function makeState(overrides: Partial<DaemonState> = {}): DaemonState {
  return {
    version: "0.1.0",
    port: 4318,
    sessions: [],
    watchers: [],
    cues: [],
    pendingCount: 0,
    acknowledgedCount: 0,
    ...overrides,
  };
}

describe("3-state daemon & watcher status semantics", () => {
  it("distinguishes offline Solo, No Agent (0 watchers), Ready (active watcher), and Working", () => {
    const offline = computeStatusView(false, null, 0);
    assert.equal(offline.stage, "offline");
    assert.equal(offline.label, "Solo");
    assert.equal(offline.dotClass, "status-dot offline");

    const noAgent = computeStatusView(true, makeState({ watchers: [] }), 0);
    assert.equal(noAgent.stage, "no-agent");
    assert.equal(noAgent.label, "No Agent");
    assert.equal(noAgent.dotClass, "status-dot warn");
    assert.equal(hasActiveWatchers(makeState({ watchers: [] })), false);

    const pendingNoAgent = computeStatusView(
      true,
      makeState({ watchers: [], pendingCount: 2 }),
      0
    );
    assert.equal(pendingNoAgent.stage, "no-agent");
    assert.equal(pendingNoAgent.dotClass, "status-dot warn");
    assert.match(pendingNoAgent.statusTip, /No Agent watching/);

    const withWatcher = makeState({
      watchers: [
        { id: "w1", channel: "web", label: "web", connectedAt: Date.now() },
      ],
    });
    const ready = computeStatusView(true, withWatcher, 0);
    assert.equal(ready.stage, "ready");
    assert.equal(ready.label, "Ready");
    assert.equal(ready.dotClass, "status-dot");
    assert.equal(hasActiveWatchers(withWatcher), true);

    const working = computeStatusView(
      true,
      makeState({ acknowledgedCount: 1, pendingCount: 2 }),
      0
    );
    assert.equal(working.stage, "working");
    assert.equal(working.label, "Working (1 +2)");
    assert.equal(working.dotClass, "status-dot running");
  });
});

describe("local draft persistence helpers", () => {
  it("normalizes page keys to origin + pathname and prunes expired or excess pages", () => {
    assert.equal(
      normalizePageKey("http://localhost:5173/settings?tab=billing#top"),
      "http://localhost:5173/settings"
    );

    const now = 1_700_000_000_000;
    const raw: Record<string, PageDraftRecord> = {
      expired: {
        pageKey: "http://localhost:5173/old",
        pageUrl: "http://localhost:5173/old",
        pageTitle: "Old",
        pins: [
          {
            id: "p-old",
            relX: 0.5,
            relY: 0.5,
            note: "Old note",
            context: sampleContext,
          },
        ],
        updatedAt: now - MAX_DRAFT_AGE_MS - 1000,
      },
      empty: {
        pageKey: "http://localhost:5173/empty",
        pageUrl: "http://localhost:5173/empty",
        pageTitle: "Empty",
        pins: [
          {
            id: "p-empty",
            relX: 0.5,
            relY: 0.5,
            note: "   ",
            context: sampleContext,
          },
        ],
        updatedAt: now,
      },
    };

    for (let i = 0; i < 55; i++) {
      const key = `http://localhost:5173/page-${i}`;
      raw[key] = {
        pageKey: key,
        pageUrl: key,
        pageTitle: `Page ${i}`,
        pins: [
          {
            id: `pin-${i}`,
            relX: 0.5,
            relY: 0.5,
            note: `Note ${i}`,
            context: sampleContext,
          },
        ],
        updatedAt: now - (55 - i) * 1000,
      };
    }

    const pruned = pruneDraftMap(raw, { maxPages: 50, now });
    assert.equal(Object.keys(pruned).length, 50);
    assert.equal(pruned["http://localhost:5173/old"], undefined);
    assert.equal(pruned["http://localhost:5173/empty"], undefined);
    assert.equal(pruned["http://localhost:5173/page-0"], undefined);
    assert.ok(pruned["http://localhost:5173/page-54"]);
  });

  it("serializes live in-progress drafts and marks missing selectors as detached on rehydrate", () => {
    const serialized = serializeActivePins(
      [
        {
          id: "pin-1",
          el: null,
          relX: 0.3,
          relY: 0.7,
          note: "",
          context: sampleContext,
        },
        {
          id: "pin-2",
          el: null,
          relX: 0.5,
          relY: 0.5,
          note: "Already saved",
          context: sampleContext,
        },
      ],
      { pinId: "pin-1", note: "Typing in progress" }
    );
    assert.equal(serialized.length, 2);
    assert.equal(serialized[0].note, "Typing in progress");
    assert.equal(serialized[1].note, "Already saved");

    // In Node/Bun without DOM, document is undefined -> rehydrated pins gracefully mark detached
    const rehydrated = rehydrateDraftPins(serialized);
    assert.equal(rehydrated.length, 2);
    assert.equal(rehydrated[0].el, null);
    assert.equal(rehydrated[0].detached, true);
  });
});
