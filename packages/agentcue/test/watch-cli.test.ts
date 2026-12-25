import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createDaemonClient, watchUntilCues } from "../src/server/daemon.ts";
import { startServer } from "../src/server/server.ts";
import { AGENTCUE_SKILL_MD } from "../src/server/skill.ts";

describe("watchUntilCues", () => {
  it("keeps waiting across chunk timeouts when timeoutMs is 0 until a Cue arrives", async () => {
    const running = await startServer({ port: 0, stateFile: null });
    try {
      const client = createDaemonClient(running.origin);
      const watchPromise = watchUntilCues(client, {
        timeoutMs: 0,
        chunkTimeoutMs: 60,
      });

      // Wait past at least two chunk timeouts before posting a Cue
      await new Promise((r) => setTimeout(r, 180));

      const postRes = await fetch(`${running.origin}/api/cues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pageUrl: "http://localhost:5173/demo",
          pageTitle: "Demo",
          pins: [
            {
              index: 1,
              note: "Center this heading",
              context: {
                tagName: "h1",
                selector: "h1.title",
                breadcrumb: "body > main > h1.title",
                outerHTML: '<h1 class="title">Hello</h1>',
                textExcerpt: "Hello",
                computedStyles: {},
                boundingBox: { x: 0, y: 0, width: 200, height: 32 },
              },
            },
          ],
        }),
      });
      assert.equal(postRes.status, 201);

      const cues = await watchPromise;
      assert.equal(cues.length, 1);
      assert.equal(cues[0].pins[0].note, "Center this heading");
    } finally {
      await running.close();
    }
  });

  it("stops cleanly when AbortSignal fires during indefinite watch", async () => {
    const running = await startServer({ port: 0, stateFile: null });
    try {
      const client = createDaemonClient(running.origin);
      const controller = new AbortController();
      const watchPromise = watchUntilCues(client, {
        timeoutMs: 0,
        chunkTimeoutMs: 2_000,
        signal: controller.signal,
      });

      await new Promise((r) => setTimeout(r, 80));
      controller.abort();

      const cues = await watchPromise;
      assert.deepEqual(cues, []);
    } finally {
      await running.close();
    }
  });

  it("returns empty array after bounded timeout when timeoutMs > 0", async () => {
    const running = await startServer({ port: 0, stateFile: null });
    try {
      const client = createDaemonClient(running.origin);
      const cues = await watchUntilCues(client, { timeoutMs: 80 });
      assert.deepEqual(cues, []);
    } finally {
      await running.close();
    }
  });
});

describe("AGENTCUE_SKILL_MD", () => {
  it("documents background watch loop with --timeout 0", () => {
    assert.match(AGENTCUE_SKILL_MD, /Auto-Listen Mode/);
    assert.match(AGENTCUE_SKILL_MD, /agentcue watch --timeout 0/);
  });
});
