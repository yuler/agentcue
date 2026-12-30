import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { normalizeNonZeroVersion } from "../src/shared/version.ts";

const execFileAsync = promisify(execFile);

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const installScript = join(pkgRoot, "scripts", "install.mjs");

function createMockTarball(workDir: string, version: string): Buffer {
  const pkgDir = join(workDir, "pkg-src", "package", "dist");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "cli.js"),
    `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`,
    { mode: 0o755 }
  );
  writeFileSync(join(pkgDir, "client.js"), "/* mock client */\n");
  const tgzPath = join(workDir, `agentcue-${version}.tgz`);
  execFileSync("tar", ["-czf", tgzPath, "-C", join(workDir, "pkg-src"), "package"]);
  return Buffer.from(
    execFileSync("cat", [tgzPath])
  );
}

describe("normalizeNonZeroVersion", () => {
  it("accepts pure semver and dev build metadata", () => {
    assert.equal(normalizeNonZeroVersion("0.4.2"), "0.4.2");
    assert.equal(normalizeNonZeroVersion("v1.2.3"), "1.2.3");
    assert.equal(
      normalizeNonZeroVersion("0.4.2-dev+main@a1b2c3d-dirty"),
      "0.4.2-dev+main@a1b2c3d-dirty"
    );
    assert.equal(
      normalizeNonZeroVersion("v0.4.2-dev+feat/cli-install@a1b2c3d"),
      "0.4.2-dev+feat/cli-install@a1b2c3d"
    );
  });

  it("rejects zero semver and invalid strings", () => {
    assert.equal(normalizeNonZeroVersion("0.0.0"), null);
    assert.equal(normalizeNonZeroVersion("0.0.0-dev+main@a1b2c3d"), null);
    assert.equal(normalizeNonZeroVersion("dev+main@a1b2c3d"), null);
    assert.equal(normalizeNonZeroVersion(""), null);
    assert.equal(normalizeNonZeroVersion(undefined), null);
  });
});

describe("CLI install script (local & prod)", () => {
  it("installs local dev CLI to cli-dev with dev version metadata and symlinks bin", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agentcue-install-local-test-"));
    try {
      const devDir = join(tmp, "cli-dev");
      const binDest = join(tmp, "bin", "agentcue");

      execFileSync("bun", [installScript, "--local"], {
        cwd: pkgRoot,
        env: {
          ...process.env,
          AGENTCUE_CLI_DEV_DIR: devDir,
          AGENTCUE_BIN_DEST: binDest,
          AGENTCUE_NO_DAEMON_RESTART: "1",
        },
        stdio: "pipe",
      });

      assert.ok(existsSync(join(devDir, "cli.js")));
      assert.ok(existsSync(join(devDir, "client.js")));
      assert.ok(lstatSync(binDest).isSymbolicLink());
      assert.equal(readlinkSync(binDest), join(devDir, "cli.js"));

      const localVersion = execFileSync(binDest, ["--version"], {
        encoding: "utf-8",
      }).trim();
      assert.match(
        localVersion,
        /^\d+\.\d+\.\d+-dev\+[^@]+@[0-9a-f]+(-dirty)?$/
      );

      // Standard dist/cli.js keeps pure semver
      const distVersion = execFileSync(join(pkgRoot, "dist", "cli.js"), ["--version"], {
        encoding: "utf-8",
      }).trim();
      assert.match(distVersion, /^\d+\.\d+\.\d+$/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("downloads production CLI from npm, reuses cache by default, and refreshes on --update", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agentcue-install-prod-test-"));
    let version = "9.8.7";
    let tarball = createMockTarball(tmp, version);
    let metaRequests = 0;

    const server = createServer((req, res) => {
      if (req.url === "/agentcue/latest") {
        metaRequests++;
        const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: "agentcue",
            version,
            dist: {
              tarball: `http://127.0.0.1:${port}/tarball.tgz`,
              integrity,
            },
          })
        );
        return;
      }
      if (req.url === "/tarball.tgz") {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(tarball);
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const prodDir = join(tmp, "cli-prod");
      const binDest = join(tmp, "bin", "agentcue");
      const env = {
        ...process.env,
        AGENTCUE_CLI_PROD_DIR: prodDir,
        AGENTCUE_BIN_DEST: binDest,
        AGENTCUE_NPM_REGISTRY: `http://127.0.0.1:${port}`,
        AGENTCUE_NO_DAEMON_RESTART: "1",
      };

      // 1. Initial download
      await execFileAsync("bun", [installScript, "--production"], {
        cwd: pkgRoot,
        env,
      });
      assert.equal(metaRequests, 1);
      assert.equal(readlinkSync(binDest), join(prodDir, "cli.js"));
      assert.equal(
        execFileSync(binDest, ["--version"], { encoding: "utf-8" }).trim(),
        "9.8.7"
      );

      // 2. Subsequent switch reuses cache without hitting registry
      await execFileAsync("bun", [installScript, "--production"], {
        cwd: pkgRoot,
        env,
      });
      assert.equal(metaRequests, 1);

      // 3. --update refreshes from registry
      version = "9.8.8";
      tarball = createMockTarball(tmp, version);
      await execFileAsync("bun", [installScript, "--production", "--update"], {
        cwd: pkgRoot,
        env,
      });
      assert.equal(metaRequests, 2);
      assert.equal(
        execFileSync(binDest, ["--version"], { encoding: "utf-8" }).trim(),
        "9.8.8"
      );
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
