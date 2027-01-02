import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadDraftMap, savePageDraft } from "../src/draft-storage.ts";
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

function findNodesByText(
  node: { textContent?: string; children?: Array<{ textContent?: string; children?: unknown[] }> },
  text: string
): Array<{ dispatchEvent: (evt: unknown) => void; textContent?: string }> {
  const out: Array<{ dispatchEvent: (evt: unknown) => void; textContent?: string }> = [];
  if (node.textContent === text) {
    out.push(node as unknown as { dispatchEvent: (evt: unknown) => void; textContent?: string });
  }
  for (const child of node.children ?? []) {
    out.push(
      ...findNodesByText(
        child as { textContent?: string; children?: Array<{ textContent?: string; children?: unknown[] }> },
        text
      )
    );
  }
  return out;
}

function installMockHistory(win: { location: { href: string; origin: string; pathname: string } }) {
  const prevHistory = (globalThis as Record<string, unknown>).history;
  let current = new URL(win.location.href);
  (globalThis as Record<string, unknown>).history = {
    pushState(_data: unknown, _unused: string, url?: string | URL | null) {
      if (url) {
        current = new URL(String(url), current);
        win.location = {
          href: current.href,
          origin: current.origin,
          pathname: current.pathname,
        };
      }
    },
    replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
      if (url) {
        current = new URL(String(url), current);
        win.location = {
          href: current.href,
          origin: current.origin,
          pathname: current.pathname,
        };
      }
    },
  };
  return () => {
    (globalThis as Record<string, unknown>).history = prevHistory;
  };
}

describe("@agentcue/extension draft persistence & SPA regression fixes", () => {
  const sampleCtx = {
    tagName: "button",
    selector: "button",
    breadcrumb: "body > button",
    outerHTML: "<button>Upgrade</button>",
    textExcerpt: "Upgrade",
    computedStyles: {},
    boundingBox: { x: 24, y: 48, width: 200, height: 48 },
  };

  it("serializes concurrent savePageDraft calls without losing updates and blocks cross-origin draft writes", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/page-a",
    });
    try {
      await Promise.all([
        savePageDraft({
          pageKey: "http://localhost:5173/page-a",
          pageUrl: "http://localhost:5173/page-a",
          pageTitle: "A",
          updatedAt: Date.now(),
          pins: [{ id: "pa", relX: 0.5, relY: 0.5, note: "Draft A", context: sampleCtx }],
        }),
        savePageDraft({
          pageKey: "http://localhost:5173/page-b",
          pageUrl: "http://localhost:5173/page-b",
          pageTitle: "B",
          updatedAt: Date.now(),
          pins: [{ id: "pb", relX: 0.5, relY: 0.5, note: "Draft B", context: sampleCtx }],
        }),
      ]);
      const map = await loadDraftMap();
      assert.equal(map["http://localhost:5173/page-a"]?.pins[0]?.note, "Draft A");
      assert.equal(map["http://localhost:5173/page-b"]?.pins[0]?.note, "Draft B");

      const spoofed = (await h.mockChrome.runtime.sendMessage(
        {
          type: "ext:save-page-draft",
          record: {
            pageKey: "https://other.example.com/secret",
            pageUrl: "https://other.example.com/secret",
            pageTitle: "Other",
            updatedAt: Date.now(),
            pins: [{ id: "px", relX: 0.5, relY: 0.5, note: "Spoof", context: sampleCtx }],
          },
        },
        { id: "agentcue-test-ext-id", tab: { id: 1, url: "http://localhost:5173/page-a" } }
      )) as { ok: boolean };
      assert.equal(spoofed.ok, false);
    } finally {
      h.cleanup();
    }
  });

  it("handles SPA route clear, Undo merge/scoping, external popup delete sync, and dispose flush safely", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/a",
    });
    const restoreHistory = installMockHistory(h.win);
    try {
      await savePageDraft({
        pageKey: "http://localhost:5173/b",
        pageUrl: "http://localhost:5173/b",
        pageTitle: "B",
        updatedAt: Date.now(),
        pins: [{ id: "pb", relX: 0.5, relY: 0.5, note: "Saved B", context: sampleCtx }],
      });
      await h.triggerContentLoad();
      const shadow = h.doc.querySelector("agentcue-root")!.getInternalShadowForTest()!;
      const addPin = (note: string) => {
        if (!shadow.getElementById("capsule")!.classList.contains("expanded")) {
          shadow.getElementById("launcherBtn")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
        }
        h.win.dispatchEvent(
          makeEvent("click", { isTrusted: true, clientX: 60, clientY: 60, path: [h.targetButton, h.doc.body] })
        );
        const input = shadow.getElementById("popInput")!;
        input.value = note;
        input.dispatchEvent(makeEvent("input", { isTrusted: true }));
      };

      // 1. Create draft on /a, clear it, create new draft, Undo must merge both
      addPin("First A");
      shadow.getElementById("popSave")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));
      shadow.getElementById("clearBtn")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));
      addPin("Second A");
      shadow.getElementById("popSave")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));
      const undoBtns = findNodesByText(shadow.getElementById("undoToast")!, "Undo");
      assert.equal(undoBtns.length, 1);
      undoBtns[0].dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));
      let map = await loadDraftMap();
      assert.deepEqual(
        map["http://localhost:5173/a"]?.pins.map((p) => p.note),
        ["First A", "Second A"]
      );

      // 2. Navigate /a -> /b and click Clear immediately during transition: /b's saved draft must survive
      (globalThis as unknown as { history: History }).history.pushState({}, "", "/b");
      shadow.getElementById("clearBtn")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 35));
      map = await loadDraftMap();
      assert.deepEqual(
        map["http://localhost:5173/b"]?.pins.map((p) => p.note),
        ["Saved B"]
      );
      assert.equal(shadow.getElementById("undoToast")!.classList.contains("visible"), false);

      // 3. Delete /b draft from popup -> open overlay syncs and navigating away does not resurrect /b
      await h.mockChrome.runtime.sendMessage(
        { type: "ext:delete-page-draft", pageKey: "http://localhost:5173/b" },
        { id: "agentcue-test-ext-id" }
      );
      await new Promise((r) => setTimeout(r, 25));
      (globalThis as unknown as { history: History }).history.pushState({}, "", "/c");
      await new Promise((r) => setTimeout(r, 25));
      map = await loadDraftMap();
      assert.equal(map["http://localhost:5173/b"], undefined);

      // 4. Typing a draft on /c then disabling extension flushes pending debounced save
      addPin("Pending before disable");
      await h.updateSettingsFromPopup({ enabled: false });
      await new Promise((r) => setTimeout(r, 35));
      map = await loadDraftMap();
      assert.equal(
        map["http://localhost:5173/c"]?.pins[0]?.note,
        "Pending before disable"
      );
    } finally {
      restoreHistory();
      h.cleanup();
    }
  });

  it("restores failed Cue send to originating page after SPA navigation and renders No-Agent confirm during Working state", async () => {
    const h = await createExtensionHarness({
      tabUrl: "http://localhost:5173/a",
    });
    const restoreHistory = installMockHistory(h.win);
    const prevFetch = globalThis.fetch;
    try {
      await savePageDraft({
        pageKey: "http://localhost:5173/b",
        pageUrl: "http://localhost:5173/b",
        pageTitle: "B",
        updatedAt: Date.now(),
        pins: [{ id: "pb", relX: 0.5, relY: 0.5, note: "B original", context: sampleCtx }],
      });
      await h.triggerContentLoad();
      const shadow = h.doc.querySelector("agentcue-root")!.getInternalShadowForTest()!;

      // Working state (acknowledgedCount: 1) with 0 watchers must still render #noAgentConfirm
      h.getActivePort()?.postMessage({
        type: "sse:open",
        bridgeOrigin: "http://localhost:4318",
      });
      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: {
          type: "state",
          state: {
            ...sampleOnlineStateNoWatcher,
            acknowledgedCount: 1,
          },
        },
      });
      shadow.getElementById("launcherBtn")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      h.win.dispatchEvent(
        makeEvent("click", { isTrusted: true, clientX: 60, clientY: 60, path: [h.targetButton, h.doc.body] })
      );
      shadow.getElementById("popInput")!.value = "Confirm in working state";
      shadow.getElementById("popSend")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));
      const notesPanel = shadow.getElementById("notesPanel")!;
      assert.equal(notesPanel.classList.contains("open"), true);
      assert.equal(findNodesByText(notesPanel, "Queue Anyway").length, 1);

      // Now attach a watcher, intercept POST /api/cues to fail after navigating /a -> /b
      const failGate = { release: () => {} };
      globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
        if (String(input).endsWith("/api/cues") && init?.method === "POST") {
          await new Promise<void>((r) => {
            failGate.release = r;
          });
          return new Response(JSON.stringify({ ok: false, error: "Boom" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return prevFetch(input, init);
      }) as typeof fetch;

      h.getActivePort()?.postMessage({
        type: "sse:event",
        event: {
          type: "state",
          state: {
            ...sampleOnlineStateNoWatcher,
            watchers: [{ id: "w1", channel: "web", label: "web", connectedAt: Date.now() }],
          },
        },
      });
      shadow.getElementById("sendBtn")!.dispatchEvent(makeEvent("click", { isTrusted: true }));
      await new Promise((r) => setTimeout(r, 25));

      (globalThis as unknown as { history: History }).history.pushState({}, "", "/b");
      await new Promise((r) => setTimeout(r, 25));
      failGate.release();
      await new Promise((r) => setTimeout(r, 35));

      const map = await loadDraftMap();
      assert.deepEqual(
        map["http://localhost:5173/a"]?.pins.map((p) => p.note),
        ["Confirm in working state"]
      );
      assert.deepEqual(
        map["http://localhost:5173/b"]?.pins.map((p) => p.note),
        ["B original"]
      );
    } finally {
      globalThis.fetch = prevFetch;
      restoreHistory();
      h.cleanup();
    }
  });
});
