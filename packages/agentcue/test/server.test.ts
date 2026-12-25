// Daemon CORS, Host, and token authentication tests live in ./server-security.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect } from "node:net";
import {
  createBridgeHandler,
  MAX_PINS,
  validateCuePayload,
} from "../src/server/handler.ts";
import { createCueStore, StoreLimitError } from "../src/server/store.ts";
import { startServer } from "../src/server/server.ts";
import type { CuePayload, ServerEvent, StoredCue } from "../src/shared/types.ts";
import { getAgentcueVersion } from "../src/shared/version.ts";

const sampleCue = (
  note = "Make primary button rounded",
  overrides: Partial<CuePayload> = {}
): CuePayload => ({
  pageUrl: "http://localhost:3000/dashboard?tab=overview",
  pageTitle: "Dashboard",
  pins: [
    {
      index: 1,
      note,
      context: {
        tagName: "button",
        selector: "#primary-cta",
        breadcrumb: "body > main > section.hero > button#primary-cta",
        outerHTML: '<button id="primary-cta" class="btn">Start</button>',
        textExcerpt: "Start",
        computedStyles: {
          "background-color": "rgb(37, 99, 235)",
          "border-radius": "8px",
        },
        boundingBox: { x: 40, y: 220, width: 140, height: 42 },
        sourceHint: "src/components/Hero.tsx:28",
        componentStack: "<App> > <Hero>",
      },
    },
  ],
  ...overrides,
});

describe("CueStore persistence, lifecycle & multi-project scoping", () => {
  it("persists Cues to JSON file, reloads cleanly, and rolls up per-Pin status transitions", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentcue-store-"));
    const stateFile = join(dir, "state.json");
    try {
      const store = createCueStore({ stateFile });
      const created = store.createCue({
        pageUrl: "http://localhost:5173/pricing",
        pageTitle: "Pricing",
        projectRoot: "/tmp/proj-a",
        pins: [
          sampleCue("First pin").pins[0],
          { ...sampleCue("Second pin").pins[0], index: 2, note: "Second pin" },
        ],
      });
      assert.equal(created.status, "pending");
      assert.equal(created.pins.length, 2);

      // Acknowledge first pin -> Cue transitions to acknowledged
      const afterAck = store.ackCue(created.id, [created.pins[0].id]);
      assert.equal(afterAck.status, "acknowledged");
      assert.equal(afterAck.pins[0].status, "acknowledged");
      assert.equal(afterAck.pins[1].status, "pending");

      // Resolve first pin -> Cue stays acknowledged until all pins are closed
      const afterPartial = store.resolveCue(created.id, {
        pinIds: [created.pins[0].id],
        summary: "Updated first button",
      });
      assert.equal(afterPartial.status, "acknowledged");
      assert.equal(afterPartial.pins[0].status, "resolved");

      // Dismiss second pin -> all pins closed, Cue rolls up to resolved
      const afterAllClosed = store.dismissCue(created.id, {
        pinIds: [created.pins[1].id],
        reason: "Out of scope",
      });
      assert.equal(afterAllClosed.status, "resolved");
      assert.equal(afterAllClosed.pins[1].status, "dismissed");
      assert.equal(afterAllClosed.pins[1].reason, "Out of scope");

      // Reload from disk in a fresh store instance
      const reloaded = createCueStore({ stateFile });
      const found = reloaded.getCue(created.id);
      assert.ok(found);
      assert.equal(found.status, "resolved");
      assert.equal(found.pins[1].reason, "Out of scope");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("groups sessions by pageOrigin + projectRoot and supports watchCues blocking delivery", async () => {
    const store = createCueStore({ stateFile: null });
    store.createCue(
      sampleCue("Project A edit", {
        pageUrl: "http://localhost:5173/",
        projectRoot: "/tmp/proj-a",
      })
    );

    const sessions = store.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].pageOrigin, "http://localhost:5173");
    assert.equal(sessions[0].projectRoot, "/tmp/proj-a");

    // Watch for a different origin that has no pending cues yet
    const watchPromise = store.watchCues({
      origin: "http://localhost:3000",
      timeoutMs: 2000,
    });
    setTimeout(() => {
      store.createCue(
        sampleCue("Project B edit", { pageUrl: "http://localhost:3000/home" })
      );
    }, 25);

    const arrived = await watchPromise;
    assert.equal(arrived.length, 1);
    assert.equal(arrived[0].pageOrigin, "http://localhost:3000");
    assert.equal(store.listSessions().length, 2);
  });
});

describe("Local Cue Daemon HTTP, SSE, and Streamable HTTP /mcp", () => {
  it("supports REST lifecycle, SSE broadcasts, and Streamable HTTP /mcp tool calls", async () => {
    const server = await startServer({
      port: 0,
      stateFile: null,
      clientScript: "/* mock client */",
    });

    try {
      const receivedEvents: ServerEvent[] = [];
      const unsubscribe = server.store.subscribe((evt) => {
        receivedEvents.push(evt);
      });

      // Health & /client.js
      const healthRes = await fetch(`${server.origin}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        service: string;
        port: number;
      };
      assert.equal(health.ok, true);
      assert.equal(health.service, "agentcue");

      const clientRes = await fetch(`${server.origin}/client.js`);
      const clientJs = await clientRes.text();
      assert.match(clientJs, new RegExp(server.origin));

      // Create Cue via POST /api/cues
      const createRes = await fetch(`${server.origin}/api/cues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sampleCue("Change CTA color")),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        ok: boolean;
        cueId: string;
        cue: StoredCue;
      };
      assert.equal(created.ok, true);
      assert.ok(created.cueId);

      // Call MCP Streamable HTTP /mcp -> tools/list
      const mcpListRes = await fetch(`${server.origin}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      assert.equal(mcpListRes.status, 200);
      const listBody = await mcpListRes.text();
      assert.match(listBody, /watch_cues/);
      assert.match(listBody, /resolve_cue/);

      // Call MCP resolve_cue via /mcp
      const mcpResolveRes = await fetch(`${server.origin}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "resolve_cue",
            arguments: {
              cueId: created.cueId,
              summary: "Updated CTA to emerald",
            },
          },
        }),
      });
      assert.equal(mcpResolveRes.status, 200);
      const updated = server.store.getCue(created.cueId);
      assert.equal(updated?.status, "resolved");
      assert.equal(updated?.summary, "Updated CTA to emerald");

      assert.ok(receivedEvents.some((e) => e.type === "cue:created"));
      assert.ok(receivedEvents.some((e) => e.type === "cue:updated"));

      unsubscribe();
    } finally {
      await server.close();
    }
  });

  it("rejects invalid Cue payloads with 400 and bounds store capacity with 429", async () => {
    const store = createCueStore({ stateFile: null, maxCues: 2 });
    store.createCue(sampleCue("One"));
    store.createCue(sampleCue("Two"));
    assert.throws(() => store.createCue(sampleCue("Overflow")), StoreLimitError);

    const server = await startServer({ port: 0, store });
    try {
      const badRes = await fetch(`${server.origin}/api/cues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pins: [] }),
      });
      assert.equal(badRes.status, 400);

      const fullRes = await fetch(`${server.origin}/api/cues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sampleCue("Overflow HTTP")),
      });
      assert.equal(fullRes.status, 429);
    } finally {
      await server.close();
    }
  });

  it("resolves non-zero version and serves daemon index page at root", async () => {
    const version = getAgentcueVersion();
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.notEqual(version, "0.0.0");

    const server = await startServer({ port: 0, stateFile: null });
    try {
      const res = await fetch(`${server.origin}/`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes(`v${version}`));
      assert.ok(html.includes(`${server.origin}/mcp`));
    } finally {
      await server.close();
    }
  });

  it("returns 400 Bad Request on malformed Host header or request URL without crashing", async () => {
    const server = await startServer({ port: 0, stateFile: null });

    function sendRawHttp(rawRequest: string): Promise<string> {
      return new Promise((resolveRaw, rejectRaw) => {
        const socket = connect(server.port, server.host, () => {
          socket.write(rawRequest);
        });
        let chunks = "";
        socket.setEncoding("utf-8");
        socket.on("data", (chunk) => {
          chunks += chunk;
        });
        socket.on("end", () => resolveRaw(chunks));
        socket.on("error", rejectRaw);
      });
    }

    try {
      const badHostRaw = await sendRawHttp(
        "GET /api/state HTTP/1.1\r\nHost: bad host:99999\r\nConnection: close\r\n\r\n"
      );
      assert.match(badHostRaw, /^HTTP\/1\.1 400 /);

      const bridge = createBridgeHandler({
        store: createCueStore({ stateFile: null }),
        clientOrigin: "http://localhost:4318",
      });
      let status = 0;
      let body = "";
      bridge.middleware(
        {
          method: "GET",
          url: "http://[invalid-ipv6",
          headers: { host: "bad::host" },
        } as unknown as IncomingMessage,
        {
          writeHead(code: number) {
            status = code;
          },
          end(chunk?: string) {
            body = chunk ?? "";
          },
        } as unknown as ServerResponse
      );
      assert.equal(status, 400);
      assert.deepEqual(JSON.parse(body), {
        ok: false,
        error: "Invalid request URL",
      });
    } finally {
      await server.close();
    }
  });

  it("validates PinContext schema fields and caps pins.length in validateCuePayload", () => {
    const valid = sampleCue();
    assert.equal(validateCuePayload(valid).pins.length, 1);

    const tooManyPins = {
      ...valid,
      pins: Array.from({ length: MAX_PINS + 1 }, (_, i) => ({
        ...valid.pins[0],
        index: i + 1,
      })),
    };
    assert.throws(
      () => validateCuePayload(tooManyPins),
      new RegExp(`more than ${MAX_PINS} Pins`)
    );

    const baseCtx = valid.pins[0].context;
    const withContext = (overrides: Record<string, unknown>) => ({
      ...valid,
      pins: [{ ...valid.pins[0], context: { ...baseCtx, ...overrides } }],
    });

    for (const field of [
      "tagName",
      "selector",
      "breadcrumb",
      "textExcerpt",
      "outerHTML",
    ]) {
      assert.throws(
        () => validateCuePayload(withContext({ [field]: undefined })),
        new RegExp(`requires string "${field}"`)
      );
    }

    assert.throws(
      () => validateCuePayload(withContext({ boundingBox: null })),
      /requires a boundingBox object/
    );
    assert.throws(
      () =>
        validateCuePayload(
          withContext({
            boundingBox: { x: Number.NaN, y: 20, width: 100, height: 30 },
          })
        ),
      /boundingBox\.x must be a finite number/
    );
    assert.throws(
      () => validateCuePayload(withContext({ computedStyles: [] })),
      /requires a computedStyles object/
    );

    const httpServer = createServer();
    httpServer.close();
  });
});
