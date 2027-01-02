import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EXTENSION_SETTINGS,
  STORAGE_SETTINGS_KEY,
} from "../src/protocol.ts";
import { createSharedSseHub } from "../src/background.ts";
import { createExtensionBridgeTransport } from "../src/content.ts";

type StorageListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  area: string
) => void;

interface MockPort {
  name: string;
  postMessage: (msg: unknown) => void;
  disconnect: () => void;
  onMessage: { addListener: (fn: (msg: unknown) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
}

function createMockPort(name = "agentcue-sse"): MockPort {
  const disconnectListeners: Array<() => void> = [];
  return {
    name,
    postMessage: () => {},
    disconnect: () => {
      for (const fn of [...disconnectListeners]) fn();
    },
    onMessage: { addListener: () => {} },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function installDeferredHubMocks() {
  const settings = { ...DEFAULT_EXTENSION_SETTINGS };
  const pendingGets: Array<() => void> = [];
  const storageListeners = new Set<StorageListener>();
  const upstreams: Array<{
    url: string;
    headers?: HeadersInit;
    signal: AbortSignal;
  }> = [];

  const prevChrome = (globalThis as Record<string, unknown>).chrome;
  const prevFetch = globalThis.fetch;

  const chrome = {
    storage: {
      local: {
        get: (key?: string | string[] | null) =>
          new Promise<Record<string, unknown>>((resolve) => {
            pendingGets.push(() => {
              const value = { ...settings };
              if (Array.isArray(key)) {
                const out: Record<string, unknown> = {};
                for (const k of key) {
                  if (k === STORAGE_SETTINGS_KEY) out[k] = value;
                }
                resolve(out);
                return;
              }
              resolve(key ? { [key]: value } : { [STORAGE_SETTINGS_KEY]: value });
            });
          }),
      },
      onChanged: {
        addListener: (fn: StorageListener) => storageListeners.add(fn),
      },
    },
  };

  const fetchImpl = async (input: string | URL, init?: RequestInit) => {
    const signal = init?.signal;
    if (!signal) {
      throw new Error("Expected upstream fetch to provide an AbortSignal");
    }
    upstreams.push({ url: String(input), headers: init?.headers, signal });
    return new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          });
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  };

  (globalThis as Record<string, unknown>).chrome = chrome;
  globalThis.fetch = fetchImpl as typeof fetch;

  return {
    pendingGets,
    upstreams,
    liveUpstreams: () => upstreams.filter((u) => !u.signal.aborted),
    resolvePendingGets: async () => {
      const resolvers = pendingGets.splice(0, pendingGets.length);
      for (const resolve of resolvers) resolve();
      await flush();
    },
    changeBridgeOrigin: (bridgeOrigin: string) => {
      const oldValue = { ...settings };
      settings.bridgeOrigin = bridgeOrigin;
      for (const fn of [...storageListeners]) {
        fn(
          {
            [STORAGE_SETTINGS_KEY]: {
              oldValue,
              newValue: { ...settings },
            },
          },
          "local"
        );
      }
    },
    changeBridgeToken: (bridgeToken: string) => {
      const oldValue = { ...settings };
      settings.bridgeToken = bridgeToken;
      for (const fn of [...storageListeners]) {
        fn(
          {
            [STORAGE_SETTINGS_KEY]: {
              oldValue,
              newValue: { ...settings },
            },
          },
          "local"
        );
      }
    },
    restore: () => {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      globalThis.fetch = prevFetch;
    },
  };
}

describe("@agentcue/extension shared SSE hub lifecycle", () => {
  it("aborts stale upstreams after a pending-load disconnect/reconnect and after the last subscriber leaves", async () => {
    const mocks = installDeferredHubMocks();

    try {
      const hub = createSharedSseHub();

      const portA = createMockPort();
      hub.attach(portA as unknown as chrome.runtime.Port);
      assert.equal(mocks.pendingGets.length, 1);
      assert.equal(mocks.upstreams.length, 0);

      portA.disconnect();
      const portB = createMockPort();
      hub.attach(portB as unknown as chrome.runtime.Port);
      assert.equal(mocks.pendingGets.length, 2);

      await mocks.resolvePendingGets();

      assert.equal(mocks.upstreams.length, 1);
      assert.equal(mocks.liveUpstreams().length, 1);
      assert.equal(
        mocks.liveUpstreams()[0].url,
        `${DEFAULT_EXTENSION_SETTINGS.bridgeOrigin}/api/events`
      );

      portB.disconnect();
      await flush();

      assert.equal(mocks.upstreams.length, 1);
      assert.equal(mocks.liveUpstreams().length, 0);
      assert.equal(mocks.upstreams[0].signal.aborted, true);
    } finally {
      mocks.restore();
    }
  });

  it("keeps a single live upstream when the Bridge origin changes during a pending connect", async () => {
    const mocks = installDeferredHubMocks();

    try {
      const hub = createSharedSseHub();
      const port = createMockPort();
      hub.attach(port as unknown as chrome.runtime.Port);
      assert.equal(mocks.pendingGets.length, 1);

      mocks.changeBridgeOrigin("http://127.0.0.1:5000");
      assert.equal(mocks.pendingGets.length, 2);

      await mocks.resolvePendingGets();

      const live = mocks.liveUpstreams();
      assert.equal(mocks.upstreams.length, 1);
      assert.equal(live.length, 1);
      assert.equal(live[0].url, "http://127.0.0.1:5000/api/events");

      port.disconnect();
      await flush();
      assert.equal(mocks.liveUpstreams().length, 0);
    } finally {
      mocks.restore();
    }
  });

  it("reconnects upstream with auth headers when bridgeToken changes in extension settings", async () => {
    const mocks = installDeferredHubMocks();

    try {
      const hub = createSharedSseHub();
      const port = createMockPort();
      hub.attach(port as unknown as chrome.runtime.Port);
      await mocks.resolvePendingGets();

      assert.equal(mocks.upstreams.length, 1);
      assert.equal(mocks.liveUpstreams().length, 1);

      mocks.changeBridgeToken("sse-token-xyz");
      await mocks.resolvePendingGets();

      assert.equal(mocks.upstreams.length, 2);
      assert.equal(mocks.upstreams[0].signal.aborted, true);
      const live = mocks.liveUpstreams();
      assert.equal(live.length, 1);
      assert.deepEqual(live[0].headers, {
        Accept: "text/event-stream",
        Authorization: "Bearer sse-token-xyz",
        "X-Agentcue-Token": "sse-token-xyz",
      });

      port.disconnect();
      await flush();
      assert.equal(mocks.liveUpstreams().length, 0);
    } finally {
      mocks.restore();
    }
  });

  it("consumes chrome.runtime.lastError when a port disconnects due to bfcache", async () => {
    const mocks = installDeferredHubMocks();
    let lastErrorReads = 0;
    const chromeObj = (globalThis as Record<string, unknown>).chrome as Record<
      string,
      unknown
    >;
    chromeObj.runtime = {
      get lastError() {
        lastErrorReads += 1;
        return {
          message:
            "The page keeping the extension port is moved into back/forward cache, so the message channel is closed.",
        };
      },
    };

    try {
      const hub = createSharedSseHub();
      const port = createMockPort();
      hub.attach(port as unknown as chrome.runtime.Port);
      await mocks.resolvePendingGets();

      port.disconnect();
      await flush();

      assert.equal(lastErrorReads, 1);
      assert.equal(mocks.liveUpstreams().length, 0);
    } finally {
      mocks.restore();
    }
  });

  it("aborts and reconnects stalled SSE streams when heartbeat timeout expires, and stays alive when : ping arrives", async () => {
    const mocks = installDeferredHubMocks();
    const receivedMsgs: Array<{ type: string }> = [];
    const controllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    const encoder = new TextEncoder();

    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const signal = init!.signal!;
      mocks.upstreams.push({ url: String(input), headers: init?.headers, signal });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
            signal.addEventListener("abort", () => {
              try {
                controller.close();
              } catch {
                // ignore
              }
            });
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    }) as typeof fetch;

    try {
      const hub = createSharedSseHub({
        heartbeatTimeoutMs: 60,
        retryDelayMs: 20,
      });
      const port = createMockPort();
      port.postMessage = (msg) => {
        receivedMsgs.push(msg as { type: string });
      };
      hub.attach(port as unknown as chrome.runtime.Port);
      await mocks.resolvePendingGets();
      assert.equal(mocks.upstreams.length, 1);

      // Send : ping before timeout -> keeps first stream alive
      await new Promise((r) => setTimeout(r, 35));
      controllers[0].enqueue(encoder.encode(": ping\n\n"));
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(mocks.upstreams[0].signal.aborted, false);

      // Now go silent past 60ms -> watchdog aborts and opens a fresh upstream
      await new Promise((r) => setTimeout(r, 85));
      await mocks.resolvePendingGets();
      assert.equal(mocks.upstreams[0].signal.aborted, true);
      assert.ok(receivedMsgs.some((m) => m.type === "sse:error"));
      assert.ok(mocks.upstreams.length >= 2);

      port.disconnect();
      await flush();
    } finally {
      globalThis.fetch = prevFetch;
      mocks.restore();
    }
  });
});

describe("@agentcue/extension content SSE transport bfcache lifecycle", () => {
  it("silently disconnects on pagehide, reconnects on pageshow, and consumes runtime.lastError", () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevWindow = (globalThis as Record<string, unknown>).window;

    const windowListeners = new Map<string, Set<() => void>>();
    const mockWindow = {
      addEventListener(type: string, fn: () => void) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        windowListeners.get(type)?.delete(fn);
      },
      dispatch(type: string) {
        for (const fn of [...(windowListeners.get(type) ?? [])]) fn();
      },
    };

    let lastErrorReads = 0;
    const createdPorts: Array<{
      disconnected: boolean;
      triggerRemoteDisconnect: () => void;
    }> = [];

    (globalThis as Record<string, unknown>).window = mockWindow;
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        get lastError() {
          lastErrorReads += 1;
          return {
            message:
              "The page keeping the extension port is moved into back/forward cache, so the message channel is closed.",
          };
        },
        connect() {
          const disconnectListeners: Array<() => void> = [];
          const record = {
            disconnected: false,
            triggerRemoteDisconnect: () => {
              for (const fn of [...disconnectListeners]) fn();
            },
          };
          createdPorts.push(record);
          return {
            name: "agentcue-sse",
            postMessage: () => {},
            disconnect: () => {
              record.disconnected = true;
            },
            onMessage: { addListener: () => {} },
            onDisconnect: {
              addListener: (fn: () => void) => disconnectListeners.push(fn),
            },
          };
        },
      },
    };

    try {
      const transport = createExtensionBridgeTransport();
      let errorCalls = 0;
      const unsubscribe = transport.subscribeEvents({
        onOpen: () => {},
        onEvent: () => {},
        onError: () => {
          errorCalls += 1;
        },
      });

      assert.equal(createdPorts.length, 1);

      // Entering bfcache: proactively disconnects without flashing error state
      mockWindow.dispatch("pagehide");
      assert.equal(createdPorts[0].disconnected, true);
      assert.equal(errorCalls, 0);

      // Restoring from bfcache: immediately reconnects
      mockWindow.dispatch("pageshow");
      assert.equal(createdPorts.length, 2);

      // Remote disconnect (e.g. bfcache race or SW sleep): reads lastError and reports error
      createdPorts[1].triggerRemoteDisconnect();
      assert.equal(lastErrorReads, 1);
      assert.equal(errorCalls, 1);

      // Cleanup removes pagehide/pageshow listeners
      unsubscribe();
      mockWindow.dispatch("pagehide");
      mockWindow.dispatch("pageshow");
      assert.equal(createdPorts.length, 2);
      assert.equal(windowListeners.get("pagehide")?.size ?? 0, 0);
      assert.equal(windowListeners.get("pageshow")?.size ?? 0, 0);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });
});
