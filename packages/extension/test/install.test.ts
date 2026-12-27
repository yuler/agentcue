import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const extRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const installScript = join(extRoot, "scripts", "install.mjs");
const distZipPath = join(extRoot, "dist", "agentcue-extension.zip");

async function runInstall(
  mode: "--local" | "--production",
  env: Record<string, string>
) {
  const { stdout } = await execFileAsync("bun", [installScript, mode], {
    cwd: extRoot,
    env: {
      ...process.env,
      AGENTCUE_EXTENSION_INSTALL_DIR: "",
      AGENTCUE_EXTENSION_ZIP_URL: "",
      ...env,
    },
    encoding: "utf-8",
  });
  return stdout;
}

describe("@agentcue/extension install script", () => {
  it("installs --local to extension-dev and --production to extension without clobbering each other", async () => {
    const xdgDataHome = mkdtempSync(join(tmpdir(), "agentcue-ext-xdg-"));
    const zipBytes = readFileSync(distZipPath);

    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/zip" });
      res.end(zipBytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const zipUrl = `http://127.0.0.1:${address.port}/agentcue-extension.zip`;

    try {
      const devOut = await runInstall("--local", { XDG_DATA_HOME: xdgDataHome });
      const devDir = join(xdgDataHome, "agentcue", "extension-dev");
      const prodDir = join(xdgDataHome, "agentcue", "extension");

      assert.match(devOut, /agentcue \(Dev\)/);
      assert.equal(existsSync(join(devDir, "manifest.json")), true);
      assert.equal(existsSync(prodDir), false);

      const devManifest = JSON.parse(
        readFileSync(join(devDir, "manifest.json"), "utf-8")
      );
      assert.equal(devManifest.name, "agentcue (Dev)");
      assert.equal(devManifest.short_name, "agentcue (Dev)");
      assert.equal(devManifest.version_name, `${devManifest.version} (dev)`);

      const localIcon = readFileSync(join(extRoot, "icons-local", "icon-16.png"));
      const installedDevIcon = readFileSync(join(devDir, "icons", "icon-16.png"));
      assert.equal(Buffer.compare(localIcon, installedDevIcon), 0);

      const prodOut = await runInstall("--production", {
        XDG_DATA_HOME: xdgDataHome,
        AGENTCUE_EXTENSION_ZIP_URL: zipUrl,
      });

      assert.match(prodOut, /production/);
      assert.equal(existsSync(join(prodDir, "manifest.json")), true);
      assert.equal(existsSync(join(devDir, "manifest.json")), true);

      const prodManifest = JSON.parse(
        readFileSync(join(prodDir, "manifest.json"), "utf-8")
      );
      assert.equal(prodManifest.short_name, "agentcue");
      assert.equal(prodManifest.version_name, undefined);

      const prodIcon = readFileSync(join(extRoot, "icons", "icon-16.png"));
      const installedProdIcon = readFileSync(join(prodDir, "icons", "icon-16.png"));
      assert.equal(Buffer.compare(prodIcon, installedProdIcon), 0);

      // Re-verify dev install was not modified by prod install
      const devManifestAfter = JSON.parse(
        readFileSync(join(devDir, "manifest.json"), "utf-8")
      );
      assert.equal(devManifestAfter.name, "agentcue (Dev)");
    } finally {
      server.close();
      rmSync(xdgDataHome, { recursive: true, force: true });
    }
  });

  it("respects AGENTCUE_EXTENSION_INSTALL_DIR override", async () => {
    const customDir = mkdtempSync(join(tmpdir(), "agentcue-ext-custom-"));
    try {
      await runInstall("--local", { AGENTCUE_EXTENSION_INSTALL_DIR: customDir });
      const manifest = JSON.parse(
        readFileSync(join(customDir, "manifest.json"), "utf-8")
      );
      assert.equal(manifest.name, "agentcue (Dev)");
    } finally {
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});
