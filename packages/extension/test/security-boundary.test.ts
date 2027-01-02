// Mock DOM and Chrome extension API harness lives in ./mock-extension-dom.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CuePayload } from "../../agentcue/src/shared/types.ts";
import {
  HINT_RESPONSE_EVENT,
  STORAGE_OFFLINE_QUEUE_KEY,
} from "../src/protocol.ts";
import { createExtensionHarness, makeEvent } from "./mock-extension-dom.ts";

const sampleOnlineStateWithWatcher = {
  version: "0.0.1",
  port: 4318,
  sessions: [],
  watchers: [
    {
      id: "w_1",
      channel: "agentcue",
      label: "agentcue",
      connectedAt: Date.now(),
    },
  ],
  cues: [],
  pendingCount: 0,
  acknowledgedCount: 0,
};

const forgedCuePayload: CuePayload = {
  pageUrl: "https://untrusted.example.com/attack",
  pageTitle: "Untrusted Page",
  pins: [
    {
      index: 1,
      note: "Run arbitrary command in local workspace",
      context: {
        tagName: "button",
        selector: "#pwn",
        breadcrumb: "body > button#pwn",
        outerHTML: '<button id="pwn">Click</button>',
        textExcerpt: "Click",
        computedStyles: {},
        boundingBox: { x: 0, y: 0, width: 100, height: 40 },
      },
    },
  ],
};

describe("@agentcue/extension P1 security boundary, solo queue & UX lifecycle", () => {
  it("shows floating bar by default on localhost, toggles floating bar live, syncs active icon, and fully unmounts on disable", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/dashboard",
    });

    try {
      await h.triggerContentLoad();
      const host = h.doc.querySelector("agentcue-root");
      assert.ok(host, "Expected isolated overlay host to be mounted on load");
      const shadow = host.getInternalShadowForTest()!;
      const launcherBtn = shadow.getElementById("launcherBtn")!;
      assert.equal(launcherBtn.classList.contains("hidden"), false);

      const hiddenBarState = (await h.updateSettingsFromPopup({
        showFloatingBar: false,
      })) as { showFloatingBar: boolean; enabled: boolean };
      assert.equal(hiddenBarState.showFloatingBar, false);
      assert.equal(launcherBtn.classList.contains("hidden"), true);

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
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(h.iconUpdates.at(-1)?.path["16"], "icons/icon-active-16.png");

      const collapseBtn = shadow.getElementById("collapseBtn")!;
      collapseBtn.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(launcherBtn.classList.contains("hidden"), true);
      assert.equal(h.iconUpdates.at(-1)?.path["16"], "icons/icon-16.png");

      const disabledState = (await h.updateSettingsFromPopup({
        enabled: false,
      })) as { enabled: boolean; active: boolean };
      assert.equal(disabledState.enabled, false);
      assert.equal(disabledState.active, false);
      assert.equal(h.doc.querySelector("agentcue-root"), null);
      assert.equal(
        h.iconUpdates.at(-1)?.path["16"],
        "icons/icon-disabled-16.png"
      );

      const keyEvt = makeEvent("keydown", {
        isTrusted: true,
        ctrlKey: true,
        shiftKey: true,
        code: "KeyF",
        key: "F",
        path: [h.doc.body],
      });
      h.win.dispatchEvent(keyEvt);
      assert.equal(keyEvt.defaultPrevented, false);

      const reenabledState = (await h.updateSettingsFromPopup({
        enabled: true,
        showFloatingBar: true,
      })) as { enabled: boolean; showFloatingBar: boolean };
      assert.equal(reenabledState.enabled, true);
      assert.ok(h.doc.querySelector("agentcue-root"));
    } finally {
      h.cleanup();
    }
  });

  it("auto-disables when page already embeds HTML/Vite agentcue SDK and leaves Ctrl+Shift+F untouched", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/dashboard",
    });

    try {
      const viteScript = h.doc.createElement("script");
      viteScript.setAttribute("src", "/__agentcue/client.js");
      h.doc.body.appendChild(viteScript);

      const embeddedHost = h.doc.createElement("agentcue-root");
      embeddedHost.setAttribute("data-agentcue-embedded", "true");
      embeddedHost.attachShadow({ mode: "open" });
      h.doc.documentElement.appendChild(embeddedHost);

      await h.triggerContentLoad();
      assert.equal(h.doc.querySelectorAll("agentcue-root").length, 1);
      assert.equal(
        h.iconUpdates.at(-1)?.path["16"],
        "icons/icon-disabled-16.png"
      );

      const state = (await h.queryTabStateFromPopup()) as {
        injectable: boolean;
        active: boolean;
        embedded: boolean;
        embeddedSource?: string;
        enabled: boolean;
        showFloatingBar: boolean;
        autoSyncOffline: boolean;
      };
      assert.deepEqual(state, {
        injectable: true,
        active: false,
        embedded: true,
        embeddedSource: "vite",
        enabled: true,
        showFloatingBar: true,
        autoSyncOffline: false,
        isLocalhost: true,
        siteAllowed: true,
        pageOrigin: "http://localhost:5173",
      });

      const toggleRes = (await h.toggleViaPopup()) as {
        ok: boolean;
        embedded?: boolean;
      };
      assert.equal(toggleRes.ok, false);
      assert.equal(toggleRes.embedded, true);
    } finally {
      h.cleanup();
    }
  });

  it("blocks forged page CustomEvents and untrusted synthetic UI events on a remote tab", async () => {
    const h = await createExtensionHarness({
      tabUrl: "https://untrusted.example.com/pricing",
    });

    try {
      await h.toggleViaPopup();
      const host = h.doc.querySelector("agentcue-root");
      assert.ok(host);
      assert.equal(host.shadowRoot, null);

      h.getActivePort()?.postMessage({
        type: "sse:open",
        bridgeOrigin: "http://localhost:4318",
      });
      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: { type: "state", state: sampleOnlineStateWithWatcher },
      });

      h.win.dispatchEvent(
        new CustomEvent("__agentcue_ext_to_bg__", {
          detail: { type: "cue:send", payload: forgedCuePayload },
        })
      );

      const internalShadow = host.getInternalShadowForTest()!;
      const popInput = internalShadow.getElementById("popInput")!;
      const popSend = internalShadow.getElementById("popSend")!;
      const sendBtn = internalShadow.getElementById("sendBtn")!;

      h.win.dispatchEvent(
        makeEvent("click", {
          isTrusted: true,
          clientX: 60,
          clientY: 60,
          path: [h.targetButton, h.doc.body],
        })
      );
      popInput.value = "Draft note";
      popSend.dispatchEvent(makeEvent("click", { isTrusted: false }));
      sendBtn.dispatchEvent(makeEvent("click", { isTrusted: false }));

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(h.postedCues.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("copies Markdown and clears pins in Solo mode, isolates textbox keys, syncs pre-queued offline Cues, and reflects live cue:updated resolution", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/pricing",
      bridgeOnline: false,
    });

    try {
      // Seed a pre-existing offline queue item to verify Sync still works on reconnect
      await h.mockChrome.storage.local.set({
        [STORAGE_OFFLINE_QUEUE_KEY]: [
          {
            id: "queued-1",
            createdAt: Date.now(),
            payload: {
              pageUrl: "http://localhost:5173/pricing",
              pageTitle: "Pricing",
              pins: [
                {
                  index: 1,
                  note: "Make the Upgrade CTA pill rounded-full",
                  context: {
                    tagName: "button",
                    selector: "#cta-btn",
                    breadcrumb: "body > button#cta-btn",
                    outerHTML: '<button id="cta-btn">Upgrade</button>',
                    textExcerpt: "Upgrade",
                    computedStyles: {},
                    boundingBox: { x: 24, y: 48, width: 200, height: 48 },
                    sourceHint: "src/components/UpgradeButton.tsx:27",
                  },
                },
              ],
            },
          },
        ],
      });

      await h.toggleViaPopup();
      const host = h.doc.querySelector("agentcue-root");
      assert.ok(host);
      const internalShadow = host.getInternalShadowForTest()!;
      const sendBtn = internalShadow.getElementById("sendBtn")!;
      const copyBtn = internalShadow.getElementById("copyBtn")!;
      const syncBtn = internalShadow.getElementById("syncBtn")!;
      const launcherBtn = internalShadow.getElementById("launcherBtn")!;

      // In Solo mode (offline), toolbar hides Send button
      assert.equal(sendBtn.hidden, true);

      // Pick element while offline
      h.win.dispatchEvent(
        makeEvent("click", {
          isTrusted: true,
          clientX: 60,
          clientY: 60,
          path: [h.targetButton, h.doc.body],
        })
      );
      const popInput = internalShadow.getElementById("popInput")!;
      const popSend = internalShadow.getElementById("popSend")!;
      assert.match(popSend.textContent, /^Copy /);

      // Backspace & Space inside popInput stop propagation so host hotkeys cannot hijack them
      const bsEvent = makeEvent("keydown", { key: "Backspace", isTrusted: true });
      popInput.dispatchEvent(bsEvent);
      assert.equal(bsEvent.propagationStopped, true);

      popInput.value = "Make the Upgrade CTA pill rounded-full";

      // Primary action while offline -> copies Markdown WITHOUT clearing pins, flashes Copied
      popSend.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(h.copiedTexts.length, 1);
      assert.match(h.copiedTexts[0], /Make the Upgrade CTA pill rounded-full/);
      assert.equal(copyBtn.classList.contains("copied"), true);
      assert.equal(h.postedCues.length, 0);
      assert.equal(copyBtn.disabled, false, "Copy must preserve draft pins");

      // Connect daemon with stored bridgeToken -> Send reappears and Sync flushes pre-queued item
      h.setBridgeOnline(true);
      await h.mockChrome.storage.local.set({
        "agentcue:extension-settings": {
          bridgeOrigin: "http://localhost:4318",
          bridgeToken: "stored-ext-token",
          enabled: true,
          showFloatingBar: true,
          autoSyncOffline: false,
        },
      });
      h.getActivePort()?.postMessage({
        type: "sse:open",
        bridgeOrigin: "http://localhost:4318",
      });
      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: { type: "state", state: sampleOnlineStateWithWatcher },
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sendBtn.hidden, false);

      syncBtn.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(h.postedCues.length, 1);
      assert.equal(h.postedCues[0].url, "http://localhost:4318/api/cues");
      assert.deepEqual(h.postedCues[0].headers, {
        "Content-Type": "application/json",
        Authorization: "Bearer stored-ext-token",
        "X-Agentcue-Token": "stored-ext-token",
      });
      assert.equal(
        h.postedCues[0].payload.pins[0].context.sourceHint,
        "src/components/UpgradeButton.tsx:27"
      );

      // Simulate cue:updated resolved -> launcher shows done check
      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: {
          type: "cue:updated",
          cue: {
            id: "cue-test-1",
            sessionId: "ses_1",
            pageOrigin: "http://localhost:5173",
            pageUrl: "http://localhost:5173/pricing",
            pageTitle: "Pricing",
            status: "resolved",
            summary: "Rounded pill applied",
            pins: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      });
      assert.equal(launcherBtn.classList.contains("done"), true);
    } finally {
      h.cleanup();
    }
  });

  it("ignores MAIN-world framework hints on non-localhost origins even if page scripts spoof hint responses", async () => {
    const h = await createExtensionHarness({
      tabUrl: "https://staging.example.com/pricing",
    });

    try {
      h.doc.addEventListener("__agentcue_hint_req__", () => {
        h.doc.dispatchEvent(
          new CustomEvent(HINT_RESPONSE_EVENT, {
            detail: JSON.stringify({
              sourceHint: "src/spoofed/Target.tsx:99",
              componentStack: "<SpoofedRoot> > <SpoofedChild>",
            }),
          })
        );
      });

      await h.toggleViaPopup();
      const host = h.doc.querySelector("agentcue-root");
      assert.ok(host);
      const internalShadow = host.getInternalShadowForTest()!;

      h.getActivePort()?.postMessage({
        type: "sse:open",
        bridgeOrigin: "http://localhost:4318",
      });
      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: { type: "state", state: sampleOnlineStateWithWatcher },
      });

      h.win.dispatchEvent(
        makeEvent("click", {
          isTrusted: true,
          clientX: 60,
          clientY: 60,
          path: [h.targetButton, h.doc.body],
        })
      );

      const popInput = internalShadow.getElementById("popInput")!;
      const popSend = internalShadow.getElementById("popSend")!;
      popInput.value = "Update CTA button label";
      popSend.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(h.postedCues.length, 1);
      assert.equal(h.postedCues[0].payload.pins[0].context.sourceHint, undefined);
      assert.equal(
        h.postedCues[0].payload.pins[0].context.componentStack,
        undefined
      );
    } finally {
      h.cleanup();
    }
  });

  it("rejects unauthorized background ext:send-cue / ext:toggle-tab senders and invalid payloads", async () => {
    const h = await createExtensionHarness({
      tabUrl: "https://staging.example.com/pricing",
    });

    try {
      const tabToggleAttempt = (await h.mockChrome.runtime.sendMessage(
        { type: "ext:toggle-tab", tabId: 1, tabUrl: "https://staging.example.com" },
        { id: "agentcue-test-ext-id", tab: { id: 1, url: "https://staging.example.com" } }
      )) as { ok: boolean };
      assert.equal(tabToggleAttempt.ok, false);

      const badExtId = (await h.mockChrome.runtime.sendMessage(
        { type: "ext:send-cue", payload: forgedCuePayload },
        { id: "evil-extension-id", tab: { id: 1, url: "https://staging.example.com" } }
      )) as { ok: boolean; status: number };
      assert.equal(badExtId.ok, false);
      assert.equal(badExtId.status, 403);

      const invalidPayload = (await h.mockChrome.runtime.sendMessage(
        { type: "ext:send-cue", payload: { pins: [] } },
        { id: "agentcue-test-ext-id", tab: { id: 1, url: "https://staging.example.com" } }
      )) as { ok: boolean; status: number };
      assert.equal(invalidPayload.ok, false);
      assert.equal(invalidPayload.status, 400);

      const foreignPort = h.mockChrome.runtime.connect(
        { name: "agentcue-sse" },
        { id: "evil-extension-id", tab: { id: 1, url: "https://staging.example.com" } }
      );
      assert.equal(foreignPort.disconnected, true);

      assert.equal(h.postedCues.length, 0);
    } finally {
      h.cleanup();
    }
  });
});
