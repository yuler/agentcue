import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { STORAGE_DRAFTS_KEY } from "../src/protocol.ts";
import { createExtensionHarness, makeEvent } from "./mock-extension-dom.ts";

const sampleOnlineStateNoWatcher = {
  version: "0.0.1",
  port: 4318,
  sessions: [],
  watchers: [],
  cues: [],
  pendingCount: 0,
  acknowledgedCount: 0,
};

describe("@agentcue/extension site scope, No-Agent guardrail & draft persistence", () => {
  it("stays quiet on non-localhost by default, activates temporarily on Cmd/Ctrl+Shift+F, supports per-site allowlist, and blocks cross-origin allowlist tampering", async () => {
    const h = await createExtensionHarness({
      tabUrl: "https://staging.example.com/pricing",
    });

    try {
      await h.triggerContentLoad();
      assert.equal(
        h.doc.querySelector("agentcue-root"),
        null,
        "Non-localhost site should not mount floating bar or open SSE by default"
      );
      assert.equal(h.getActivePort(), null);

      h.win.dispatchEvent(
        makeEvent("keydown", {
          isTrusted: true,
          ctrlKey: true,
          shiftKey: true,
          code: "KeyF",
          key: "F",
          path: [h.doc.body],
        })
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        h.doc.querySelector("agentcue-root"),
        "Shortcut should temporarily mount overlay on non-localhost site"
      );

      const spoofed = (await h.mockChrome.runtime.sendMessage(
        {
          type: "ext:set-site-enabled",
          origin: "https://other.example.com",
          allowed: true,
        },
        {
          id: "agentcue-test-ext-id",
          tab: { id: 1, url: "https://staging.example.com/pricing" },
        }
      )) as { ok?: boolean };
      assert.equal(spoofed.ok, false);

      const allowedState = (await h.mockChrome.runtime.sendMessage(
        {
          type: "ext:set-site-enabled",
          origin: "https://staging.example.com",
          allowed: true,
          tabId: 1,
          tabUrl: "https://staging.example.com/pricing",
        },
        { id: "agentcue-test-ext-id" }
      )) as { siteAllowed: boolean };
      assert.equal(allowedState.siteAllowed, true);
    } finally {
      h.cleanup();
    }
  });

  it("prompts for confirmation when sending in No-Agent state, persists drafts in chrome.storage.local, and supports cancel/delete of pending Cues", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/pricing",
    });

    try {
      await h.triggerContentLoad();
      const host = h.doc.querySelector("agentcue-root")!;
      const shadow = host.getInternalShadowForTest()!;
      const launcherBtn = shadow.getElementById("launcherBtn")!;
      const statusLabel = shadow.getElementById("statusLabel")!;
      const notesPanel = shadow.getElementById("notesPanel")!;

      h.getActivePort()?.postMessage({
        type: "sse:open",
        bridgeOrigin: "http://localhost:4318",
      });
      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: { type: "state", state: sampleOnlineStateNoWatcher },
      });
      assert.equal(statusLabel.textContent, "No Agent");

      launcherBtn.dispatchEvent(makeEvent("click", { isTrusted: true }));
      h.win.dispatchEvent(
        makeEvent("click", {
          isTrusted: true,
          clientX: 60,
          clientY: 60,
          path: [h.targetButton, h.doc.body],
        })
      );
      const popInput = shadow.getElementById("popInput")!;
      const popSend = shadow.getElementById("popSend")!;
      popInput.value = "Adjust button contrast";
      popSend.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(h.postedCues.length, 0);
      assert.equal(notesPanel.classList.contains("open"), true);

      const stored = await h.mockChrome.storage.local.get(STORAGE_DRAFTS_KEY);
      const draftsMap = stored[STORAGE_DRAFTS_KEY] as Record<
        string,
        { pins: Array<{ note: string }> }
      >;
      assert.ok(draftsMap["http://localhost:5173/pricing"]);
      assert.equal(
        draftsMap["http://localhost:5173/pricing"].pins[0].note,
        "Adjust button contrast"
      );

      const delRes = (await h.mockChrome.runtime.sendMessage(
        { type: "ext:delete-cue", cueId: "cue_stuck_1" },
        { id: "agentcue-test-ext-id" }
      )) as { ok: boolean };
      assert.equal(delRes.ok, true);
      assert.deepEqual(h.deletedCueIds, ["cue_stuck_1"]);
    } finally {
      h.cleanup();
    }
  });
});
