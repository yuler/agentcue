import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dedupeWatchers } from "../src/client/channel-picker.ts";
import { createDaemonClient, watchUntilCues } from "../src/server/daemon.ts";
import { startServer } from "../src/server/server.ts";
import { createCueStore, deriveDefaultChannel } from "../src/server/store.ts";
import type { CuePayload } from "../src/shared/types.ts";

function makeCue(
  note: string,
  overrides: Partial<CuePayload> = {}
): CuePayload {
  return {
    pageUrl: "http://localhost:3000/",
    pageTitle: "Test Page",
    pins: [
      {
        index: 1,
        note,
        context: {
          tagName: "button",
          selector: "button.cta",
          breadcrumb: "body > button.cta",
          outerHTML: '<button class="cta">Save</button>',
          textExcerpt: "Save",
          computedStyles: {},
          boundingBox: { x: 10, y: 10, width: 80, height: 32 },
        },
      },
    ],
    ...overrides,
  };
}

describe("Multi-project channel routing & watcher presence", () => {
  it("isolates parallel watchers by channel on a single shared daemon", async () => {
    const store = createCueStore({ stateFile: null });
    const shopWatch = store.watchCues({
      channel: "shop-web",
      watcherId: "w_shop",
      timeoutMs: 1_500,
    });
    const adminWatch = store.watchCues({
      channel: "admin-ui",
      watcherId: "w_admin",
      timeoutMs: 1_500,
    });

    const watchers = store.listWatchers();
    assert.equal(watchers.length, 2);
    assert.deepEqual(
      watchers.map((w) => w.label),
      ["shop-web", "admin-ui"]
    );

    store.createCue(makeCue("Fix admin table", { channel: "admin-ui" }));
    const adminResult = await adminWatch;
    assert.equal(adminResult.length, 1);
    assert.equal(adminResult[0].channel, "admin-ui");
    assert.equal(adminResult[0].pins[0].note, "Fix admin table");

    store.createCue(makeCue("Fix shop cart", { channel: "shop-web" }));
    const shopResult = await shopWatch;
    assert.equal(shopResult.length, 1);
    assert.equal(shopResult[0].channel, "shop-web");
    assert.equal(shopResult[0].pins[0].note, "Fix shop cart");
  });

  it("disambiguates duplicate directory names with parent/dir labels and routes accurately", async () => {
    const store = createCueStore({ stateFile: null });
    const watchA = store.watchCues({
      channel: "web",
      watcherId: "w_a",
      watcherProjectRoot: "/work/alpha/web",
      explicitChannel: false,
      timeoutMs: 1_500,
    });
    const watchB = store.watchCues({
      channel: "web",
      watcherId: "w_b",
      watcherProjectRoot: "/work/beta/web",
      explicitChannel: false,
      timeoutMs: 1_500,
    });

    const watchers = store.listWatchers();
    assert.deepEqual(
      watchers.map((w) => w.label),
      ["alpha/web", "beta/web"]
    );

    store.createCue(
      makeCue("Update beta header", {
        channel: "web",
        projectRoot: "/work/beta/web",
      })
    );
    const resB = await watchB;
    assert.equal(resB.length, 1);
    assert.equal(resB[0].pins[0].note, "Update beta header");

    store.createCue(
      makeCue("Update alpha footer", {
        channel: "web",
        projectRoot: "/work/alpha/web",
      })
    );
    const resA = await watchA;
    assert.equal(resA.length, 1);
    assert.equal(resA[0].pins[0].note, "Update alpha footer");
  });

  it("falls back to single active watcher for untargeted Cues, but blocks untargeted grabs when 2+ channels are active", async () => {
    const store = createCueStore({ stateFile: null });

    // Single watcher accepts untargeted Cue
    const soloWatch = store.watchCues({
      channel: "solo-app",
      watcherId: "w_solo",
      timeoutMs: 1_000,
    });
    store.createCue(makeCue("Untargeted solo edit"));
    const soloRes = await soloWatch;
    assert.equal(soloRes.length, 1);
    assert.equal(soloRes[0].pins[0].note, "Untargeted solo edit");
    store.resolveCue(soloRes[0].id);

    // Two distinct channels do not steal an untargeted Cue without origin match
    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    const w1 = store.watchCues({
      channel: "app-one",
      watcherId: "w_1",
      timeoutMs: 180,
      signal: ctrl1.signal,
    });
    const w2 = store.watchCues({
      channel: "app-two",
      watcherId: "w_2",
      timeoutMs: 180,
      signal: ctrl2.signal,
    });
    store.createCue(makeCue("Ambiguous untargeted edit"));
    const [r1, r2] = await Promise.all([w1, w2]);
    assert.deepEqual(r1, []);
    assert.deepEqual(r2, []);
  });

  it("claims Cues exclusively when multiple watchers share the same channel", async () => {
    const store = createCueStore({ stateFile: null });
    const w1 = store.watchCues({
      channel: "shared-proj",
      watcherId: "w_one",
      timeoutMs: 200,
    });
    const w2 = store.watchCues({
      channel: "shared-proj",
      watcherId: "w_two",
      timeoutMs: 200,
    });

    store.createCue(makeCue("Only one agent should receive this", { channel: "shared-proj" }));
    const [r1, r2] = await Promise.all([w1, w2]);
    const totalDelivered = r1.length + r2.length;
    assert.equal(totalDelivered, 1);
  });

  it("queues Cues for an offline channel and delivers them once that channel comes online", async () => {
    const store = createCueStore({ stateFile: null });
    store.createCue(makeCue("Queued for offline worker", { channel: "later-app" }));

    const wrongChannel = await store.watchCues({
      channel: "other-app",
      timeoutMs: 120,
    });
    assert.deepEqual(wrongChannel, []);

    const rightChannel = await store.watchCues({
      channel: "later-app",
      timeoutMs: 200,
    });
    assert.equal(rightChannel.length, 1);
    assert.equal(rightChannel[0].pins[0].note, "Queued for offline worker");
  });

  it("exposes /api/watchers and routes over HTTP daemon client", async () => {
    const running = await startServer({ port: 0, stateFile: null });
    try {
      const client = createDaemonClient(running.origin);
      const controller = new AbortController();
      const watchPromise = watchUntilCues(client, {
        channel: "http-app",
        origin: "http://localhost:5173",
        timeoutMs: 0,
        chunkTimeoutMs: 1_500,
        signal: controller.signal,
      });

      // Wait briefly for watcher registration
      await new Promise((r) => setTimeout(r, 80));
      const watchers = await client.listWatchers();
      assert.equal(watchers.length, 1);
      assert.equal(watchers[0].channel, "http-app");
      assert.equal(watchers[0].origin, "http://localhost:5173");

      const postRes = await fetch(`${running.origin}/api/cues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          makeCue("From localhost 5173", {
            pageUrl: "http://localhost:5173/settings",
            channel: "http-app",
          })
        ),
      });
      assert.equal(postRes.status, 201);

      const delivered = await watchPromise;
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].channel, "http-app");

      const filtered = await client.listCues({ channel: "http-app" });
      assert.equal(filtered.length, 1);
      const emptyFiltered = await client.listCues({ channel: "non-existent" });
      assert.equal(emptyFiltered.length, 0);
    } finally {
      await running.close();
    }
  });

  it("derives default channel from cwd and deduplicates watchers for overlay UI", () => {
    assert.equal(deriveDefaultChannel("/tmp/projects/my-shop"), "my-shop");
    const deduped = dedupeWatchers([
      {
        id: "w1",
        channel: "shop",
        label: "shop",
        projectRoot: "/work/shop",
        connectedAt: 1,
      },
      {
        id: "w2",
        channel: "shop",
        label: "shop",
        origin: "http://localhost:3000",
        projectRoot: "/work/shop",
        connectedAt: 2,
      },
      {
        id: "w3",
        channel: "admin",
        label: "admin",
        projectRoot: "/work/admin",
        connectedAt: 3,
      },
    ]);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0].count, 2);
    assert.equal(deduped[0].origin, "http://localhost:3000");
    assert.equal(deduped[1].label, "admin");
  });
});
