import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRepoVersion } from "../../../scripts/resolve-version.mjs";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(pkgRoot, "..", "..");
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 4318;

function resolveDataRoot() {
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(xdgData, "agentcue");
}

function resolveBinDest() {
  if (process.env.AGENTCUE_BIN_DEST) {
    return resolve(process.env.AGENTCUE_BIN_DEST);
  }
  return join(homedir(), ".local", "bin", "agentcue");
}

function resolveDevDir() {
  if (process.env.AGENTCUE_CLI_DEV_DIR) {
    return resolve(process.env.AGENTCUE_CLI_DEV_DIR);
  }
  return join(resolveDataRoot(), "cli-dev");
}

function resolveProdDir() {
  if (process.env.AGENTCUE_CLI_PROD_DIR) {
    return resolve(process.env.AGENTCUE_CLI_PROD_DIR);
  }
  return join(resolveDataRoot(), "cli-prod");
}

function gitOutput(args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function resolveDevVersion() {
  const base = resolveRepoVersion(repoRoot);
  // Keep branch names inside the semver build-metadata charset so the dev version is recognized.
  const branch =
    (gitOutput(["rev-parse", "--abbrev-ref", "HEAD"]) || "unknown").replace(
      /[^0-9A-Za-z._/-]+/g,
      "-"
    );
  const commit = gitOutput(["rev-parse", "--short", "HEAD"]) || "unknown";
  const dirty = gitOutput(["status", "--porcelain"]) ? "-dirty" : "";
  return `${base}-dev+${branch}@${commit}${dirty}`;
}

function syncDirInPlace(srcDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  for (const existing of readdirSync(targetDir)) {
    rmSync(join(targetDir, existing), { recursive: true, force: true });
  }
  for (const entry of readdirSync(srcDir)) {
    cpSync(join(srcDir, entry), join(targetDir, entry), { recursive: true });
  }
}

function linkBinary(targetPath, binDest) {
  mkdirSync(dirname(binDest), { recursive: true });
  try {
    lstatSync(binDest);
    rmSync(binDest, { force: true });
  } catch {
    // does not exist yet
  }
  symlinkSync(targetPath, binDest);
}

function readBinaryVersion(cliPath) {
  try {
    return execFileSync(cliPath, ["--version"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

async function probeDaemon(origin, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const res = await fetch(`${origin}/api/health`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.ok === true && data.service === "agentcue" ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForDaemon(origin, token, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeDaemon(origin, token);
    if (health) return health;
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

async function waitForDaemonStop(origin, token, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeDaemon(origin, token);
    if (!health) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function restartDaemonIfRunning(binDest) {
  if (process.env.AGENTCUE_NO_DAEMON_RESTART === "1") return;

  const host = process.env.AGENTCUE_HOST || DEFAULT_DAEMON_HOST;
  const port = Number(process.env.AGENTCUE_PORT || DEFAULT_DAEMON_PORT);
  const token = process.env.AGENTCUE_TOKEN;
  const origin = `http://${host}:${port}`;

  const existing = await probeDaemon(origin, token);
  if (!existing) return;

  console.log(
    `Restarting running agentcue daemon (v${existing.version}, pid ${existing.pid})…`
  );
  try {
    execFileSync(binDest, ["stop", "--host", host, "--port", String(port)], {
      stdio: "ignore",
    });
  } catch {
    // fallback: if stop failed, probe loop below will detect whether it exited
  }
  await waitForDaemonStop(origin, token);

  const args = ["serve", "--daemon", "--host", host, "--port", String(port)];
  if (token) args.push("--token", token);
  const child = spawn(binDest, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const restarted = await waitForDaemon(origin, token);
  if (restarted) {
    console.log(
      `Restarted agentcue daemon (v${restarted.version}, pid ${restarted.pid}) at ${origin}`
    );
  } else {
    console.warn(
      `Warning: daemon did not become healthy at ${origin} within 5s (check with \`agentcue status\`).`
    );
  }
}

async function installLocal() {
  const devDir = resolveDevDir();
  const binDest = resolveBinDest();
  const version = resolveDevVersion();
  const versionDefine = `__AGENTCUE_VERSION__=${JSON.stringify(version)}`;
  const stagingDir = mkdtempSync(join(tmpdir(), "agentcue-cli-dev-"));

  try {
    execFileSync(
      "bun",
      [
        "build",
        join(pkgRoot, "src/client/index.ts"),
        "--outfile",
        join(stagingDir, "client.js"),
        "--target",
        "browser",
        "--format",
        "iife",
        "--minify",
      ],
      { stdio: "inherit" }
    );

    execFileSync(
      "bun",
      [
        "build",
        join(pkgRoot, "src/cli.ts"),
        "--outfile",
        join(stagingDir, "cli.js"),
        "--target",
        "node",
        "--format",
        "esm",
        "--define",
        versionDefine,
      ],
      { stdio: "inherit" }
    );

    const cliOut = join(stagingDir, "cli.js");
    const rawCli = readFileSync(cliOut, "utf-8");
    if (!rawCli.startsWith("#!")) {
      writeFileSync(cliOut, `#!/usr/bin/env node\n${rawCli}`);
    }
    chmodSync(cliOut, 0o755);

    syncDirInPlace(stagingDir, devDir);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }

  const targetCli = join(devDir, "cli.js");
  linkBinary(targetCli, binDest);
  console.log(`Installed local agentcue CLI (v${version}) → ${devDir}`);
  console.log(`Linked ${binDest} → ${targetCli}`);

  await restartDaemonIfRunning(binDest);
}

function verifyTarballIntegrity(buf, dist) {
  if (typeof dist?.integrity === "string" && dist.integrity.startsWith("sha512-")) {
    const expected = dist.integrity.slice("sha512-".length);
    const actual = createHash("sha512").update(buf).digest("base64");
    if (actual !== expected) {
      throw new Error("Tarball SHA-512 integrity check failed");
    }
    return;
  }
  if (typeof dist?.shasum === "string" && dist.shasum) {
    const actual = createHash("sha1").update(buf).digest("hex");
    if (actual !== dist.shasum) {
      throw new Error("Tarball SHA-1 checksum check failed");
    }
  }
}

async function downloadProdCli(prodDir, requestedVersion) {
  const registry = (process.env.AGENTCUE_NPM_REGISTRY || DEFAULT_NPM_REGISTRY).replace(
    /\/+$/,
    ""
  );
  const tag = requestedVersion ? requestedVersion.replace(/^v/, "") : "latest";
  const metaUrl = `${registry}/agentcue/${encodeURIComponent(tag)}`;

  console.log(`Resolving production agentcue CLI (${tag}) from ${registry}…`);
  const metaRes = await fetch(metaUrl, { redirect: "follow" });
  if (!metaRes.ok) {
    throw new Error(`Failed to resolve agentcue@${tag}: HTTP ${metaRes.status} from ${metaUrl}`);
  }
  const meta = await metaRes.json();
  const resolvedVersion = meta.version || tag;
  const tarballUrl = meta.dist?.tarball;
  if (!tarballUrl) {
    throw new Error(`Missing tarball URL in npm metadata for agentcue@${resolvedVersion}`);
  }

  console.log(`Downloading agentcue@${resolvedVersion}…`);
  const tgzRes = await fetch(tarballUrl, { redirect: "follow" });
  if (!tgzRes.ok) {
    throw new Error(`Failed to download tarball: HTTP ${tgzRes.status} from ${tarballUrl}`);
  }
  const tgzBuf = Buffer.from(await tgzRes.arrayBuffer());
  verifyTarballIntegrity(tgzBuf, meta.dist);

  const workDir = mkdtempSync(join(tmpdir(), "agentcue-cli-prod-"));
  try {
    const tgzPath = join(workDir, "package.tgz");
    const extractDir = join(workDir, "extracted");
    const stageDir = join(workDir, "stage");
    mkdirSync(extractDir, { recursive: true });
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(tgzPath, tgzBuf);

    execFileSync("tar", ["-xzf", tgzPath, "-C", extractDir], {
      stdio: "inherit",
    });

    const distDir = join(extractDir, "package", "dist");
    const srcCli = join(distDir, "cli.js");
    const srcClient = join(distDir, "client.js");
    if (!existsSync(srcCli)) {
      throw new Error(`Downloaded package is missing dist/cli.js`);
    }

    cpSync(srcCli, join(stageDir, "cli.js"));
    chmodSync(join(stageDir, "cli.js"), 0o755);
    if (existsSync(srcClient)) {
      cpSync(srcClient, join(stageDir, "client.js"));
    }

    syncDirInPlace(stageDir, prodDir);
    return resolvedVersion;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function installProduction(extraArgs) {
  let forceUpdate = false;
  for (const arg of extraArgs) {
    if (arg === "--update") {
      forceUpdate = true;
    } else {
      throw new Error(`Unknown option for --production: ${arg} (supported: --update)`);
    }
  }

  const prodDir = resolveProdDir();
  const binDest = resolveBinDest();
  const targetCli = join(prodDir, "cli.js");
  const requestedVersion = (process.env.AGENTCUE_CLI_VERSION || "").trim().replace(/^v/, "");
  const cachedVersion = existsSync(targetCli) ? readBinaryVersion(targetCli) : "";

  const canReuseCache =
    !forceUpdate &&
    Boolean(cachedVersion) &&
    (!requestedVersion || cachedVersion === requestedVersion);

  let version;
  if (canReuseCache) {
    version = cachedVersion;
    console.log(
      `Using cached production agentcue CLI (v${version}) at ${prodDir} (pass -- --update to refresh)`
    );
  } else {
    version = await downloadProdCli(prodDir, requestedVersion);
    console.log(`Cached production agentcue CLI (v${version}) → ${prodDir}`);
  }

  linkBinary(targetCli, binDest);
  console.log(`Linked ${binDest} → ${targetCli}`);

  await restartDaemonIfRunning(binDest);
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "--local") {
    await installLocal();
  } else if (mode === "--production") {
    await installProduction(rest);
  } else {
    console.error("Usage: bun scripts/install.mjs <--local|--production [--update]>");
    process.exit(1);
  }
}
