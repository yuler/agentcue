import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import agentcue, { agentcue as namedAgentcue } from "../src/vite.ts";
import { createCueStore } from "../src/server/store.ts";
import { startServer } from "../src/server/server.ts";
import type { CuePayload } from "../src/shared/types.ts";

const sampleViteCue: CuePayload = {
  pageUrl: "http://localhost:5173/pricing",
  pageTitle: "PulseCloud",
  pins: [
    {
      index: 1,
      note: "Make Pro card border emerald",
      context: {
        tagName: "article",
        selector: 'article[data-testid="plan-pro"]',
        breadcrumb:
          "body > div.page-shell > section#pricing > article.plan-card",
        outerHTML: '<article data-testid="plan-pro">Pro Team</article>',
        textExcerpt: "Pro Team",
        computedStyles: { "border-radius": "14px" },
        boundingBox: { x: 24, y: 180, width: 300, height: 340 },
        sourceHint: "src/components/PricingSection.tsx:70",
        componentStack: "<App> > <PricingSection> > <PlanCard>",
      },
    },
  ],
};

describe("agentcue/vite plugin", () => {
  it("exports both default and named plugin factory and applies only in serve mode", () => {
    assert.equal(agentcue, namedAgentcue);
    const plugin = agentcue();
    assert.equal(plugin.name, "vite-plugin-agentcue");
    assert.equal(plugin.apply, "serve");

    assert.deepEqual(plugin.transformIndexHtml(), [
      {
        tag: "script",
        attrs: { src: "/__agentcue/client.js", defer: true },
        injectTo: "body",
      },
    ]);
  });

  it("respects Vite base path and enabled: false option", () => {
    const subAppPlugin = agentcue({ basePath: "/__cue" });
    subAppPlugin.configResolved({ root: "/tmp/app", base: "/dashboard/" });
    assert.deepEqual(subAppPlugin.transformIndexHtml(), [
      {
        tag: "script",
        attrs: { src: "/dashboard/__cue/client.js", defer: true },
        injectTo: "body",
      },
    ]);

    const disabled = agentcue({ enabled: false });
    assert.deepEqual(disabled.transformIndexHtml(), []);
  });

  it("mounts /__agentcue middleware, tags Cues with projectRoot, proxies to daemon, and passes non-plugin routes through", async () => {
    const daemon = await startServer({ port: 0, stateFile: null });
    const loggedLines: string[] = [];

    const plugin = agentcue({
      daemonHost: daemon.host,
      daemonPort: daemon.port,
      autoStartDaemon: false,
      clientScript: "window.__TEST_CLIENT_LOADED__ = true;",
    });

    const middlewares: Array<
      (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
        next: () => void
      ) => void
    > = [];

    const httpServer = createServer((req, res) => {
      let idx = 0;
      const next = () => {
        const fn = middlewares[idx++];
        if (fn) {
          fn(req, res, next);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`vite-passthrough:${req.method}:${req.url}`);
      };
      next();
    });

    plugin.configResolved({ root: "/tmp/vite-react-app", base: "/" });
    const mockViteServer = {
      config: {
        root: "/tmp/vite-react-app",
        base: "/",
        logger: {
          info(msg: string) {
            loggedLines.push(msg);
          },
        },
      },
      middlewares: {
        use(fn: (typeof middlewares)[number]) {
          middlewares.push(fn);
        },
      },
      httpServer,
      printUrls() {
        loggedLines.push("vite:urls");
      },
    };

    plugin.configureServer(mockViteServer);
    mockViteServer.printUrls();
    assert.equal(loggedLines.length, 2);
    assert.match(loggedLines[1], /agentcue/);

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");
    const origin = `http://127.0.0.1:${addr.port}`;

    try {
      const appRes = await fetch(`${origin}/src/App.tsx`);
      assert.equal(await appRes.text(), "vite-passthrough:GET:/src/App.tsx");

      const clientRes = await fetch(`${origin}/__agentcue/client.js`);
      assert.equal(clientRes.status, 200);
      const clientJs = await clientRes.text();
      assert.match(clientJs, /window\.__AGENTCUE_ORIGIN__="\/__agentcue"/);
      assert.match(
        clientJs,
        /window\.__AGENTCUE_PROJECT_ROOT__="\/tmp\/vite-react-app"/
      );

      // Submit Cue through Vite proxy -> lands in shared daemon store
      const cueRes = await fetch(`${origin}/__agentcue/api/cues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...sampleViteCue,
          projectRoot: "/tmp/vite-react-app",
        }),
      });
      assert.equal(cueRes.status, 201);
      const cues = daemon.store.listCues();
      assert.equal(cues.length, 1);
      assert.equal(cues[0].projectRoot, "/tmp/vite-react-app");
    } finally {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      await daemon.close();
    }
  });

  it("closes active SSE streams on closeBundle when Vite runs in middlewareMode (httpServer: null)", async () => {
    const store = createCueStore({ stateFile: null });
    const plugin = agentcue({
      store,
      clientScript: "window.__TEST_CLIENT_LOADED__ = true;",
    });

    const middlewares: Array<
      (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
        next: () => void
      ) => void
    > = [];

    const httpServer = createServer((req, res) => {
      let idx = 0;
      const next = () => {
        const fn = middlewares[idx++];
        if (fn) {
          fn(req, res, next);
          return;
        }
        res.writeHead(404);
        res.end();
      };
      next();
    });

    plugin.configResolved({ root: "/tmp/vite-react-app", base: "/vite-react/" });
    plugin.configureServer({
      config: {
        root: "/tmp/vite-react-app",
        base: "/vite-react/",
        logger: { info() {} },
      },
      middlewares: {
        use(fn) {
          middlewares.push(fn);
        },
      },
      httpServer: null,
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");

    const sseRes = await fetch(
      `http://127.0.0.1:${addr.port}/vite-react/__agentcue/api/events`
    );
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);

    plugin.closeBundle();

    const ended = await Promise.race([
      reader.read().then((chunk) => chunk.done),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ]);
    assert.equal(ended, true, "Expected SSE stream to close on closeBundle()");

    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
      httpServer.closeAllConnections?.();
    });
  });

  it("never exposes bridge token in real Vite HTML/client responses across loopback origins while paired clients authenticate", async () => {
    const { createServer: createViteServer } = await import("vite");
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { createHttpBridgeTransport } = await import(
      "../src/client/transport.ts"
    );

    const tmpRoot = mkdtempSync(join(tmpdir(), "agentcue-vite-sec-"));
    writeFileSync(
      join(tmpRoot, "index.html"),
      '<!doctype html><html><head><title>Vite App</title></head><body><div id="app">Hello</div></body></html>',
      "utf-8"
    );

    const secretToken = "real-vite-token-9988776655";
    const store = createCueStore({ stateFile: null });

    const viteServer = await createViteServer({
      root: tmpRoot,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [
        agentcue({
          store,
          token: secretToken,
          clientScript: "window.__VITE_CLIENT_OK__ = true;",
        }),
      ],
    });

    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    assert.ok(addr && typeof addr === "object");
    const viteOrigin = `http://127.0.0.1:${addr.port}`;
    const otherLoopbackOrigin = "http://localhost:49999";

    try {
      const sameOriginHtmlRes = await fetch(`${viteOrigin}/`);
      const sameOriginHtml = await sameOriginHtmlRes.text();
      assert.ok(sameOriginHtml.includes("/__agentcue/client.js"));
      assert.equal(sameOriginHtml.includes(secretToken), false);

      const crossLoopbackHtmlRes = await fetch(`${viteOrigin}/`, {
        headers: {
          Origin: otherLoopbackOrigin,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.equal(crossLoopbackHtmlRes.status, 403);

      const unauthCue = await fetch(`${viteOrigin}/__agentcue/api/cues`, {
        method: "POST",
        headers: {
          Origin: otherLoopbackOrigin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(sampleViteCue),
      });
      assert.equal(unauthCue.status, 401);
      assert.equal(store.listCues().length, 0);

      const pairedTransport = createHttpBridgeTransport(
        `${viteOrigin}/__agentcue`,
        secretToken
      );
      const dispatchRes = await pairedTransport.sendCue(sampleViteCue);
      assert.equal(dispatchRes.ok, true);
      assert.equal(dispatchRes.status, 201);
      assert.equal(store.listCues().length, 1);
    } finally {
      await viteServer.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
