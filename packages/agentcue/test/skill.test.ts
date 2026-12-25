import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  AGENTCUE_SKILL_MD,
  installSkillFile,
  resolveSkillInstallPath,
} from "../src/server/skill.ts";

describe("skill installation", () => {
  it("defaults to global ~/.agents/skills/agentcue/SKILL.md", () => {
    const target = resolveSkillInstallPath(true, {
      homeDir: "/fake/home",
      cwd: "/fake/repo",
    });
    assert.equal(target, "/fake/home/.agents/skills/agentcue/SKILL.md");
  });

  it("installs into current repo when --local is set", () => {
    const target = resolveSkillInstallPath(true, {
      local: true,
      homeDir: "/fake/home",
      cwd: "/fake/repo",
    });
    assert.equal(target, "/fake/repo/.agents/skills/agentcue/SKILL.md");
  });

  it("supports explicit directory, SKILL.md path, and ~ prefix", () => {
    assert.equal(
      resolveSkillInstallPath("custom/dir", {
        homeDir: "/fake/home",
        cwd: "/fake/repo",
      }),
      "/fake/repo/custom/dir/SKILL.md"
    );
    assert.equal(
      resolveSkillInstallPath("~/custom/skills/agentcue", {
        homeDir: "/fake/home",
        cwd: "/fake/repo",
      }),
      "/fake/home/custom/skills/agentcue/SKILL.md"
    );
    assert.equal(
      resolveSkillInstallPath("/tmp/custom/SKILL.md", {
        homeDir: "/fake/home",
        cwd: "/fake/repo",
      }),
      "/tmp/custom/SKILL.md"
    );
  });

  it("CLI `skill --install` writes to $HOME/.agents/skills/agentcue/SKILL.md and not cwd", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "agentcue-skill-test-"));
    const fakeHome = join(sandbox, "home");
    const fakeRepo = join(sandbox, "repo");
    const cliPath = resolve(import.meta.dirname, "../dist/cli.js");

    try {
      // Create repo dir via installSkillFile's parent or mkdir via fs
      installSkillFile(true, { homeDir: fakeHome, cwd: fakeRepo });
      const unitSkillPath = join(
        fakeHome,
        ".agents",
        "skills",
        "agentcue",
        "SKILL.md"
      );
      assert.equal(readFileSync(unitSkillPath, "utf-8"), AGENTCUE_SKILL_MD);
      rmSync(unitSkillPath);

      const cliHome = join(sandbox, "cli-home");
      const output = execFileSync(
        process.execPath,
        [cliPath, "skill", "--install"],
        {
          cwd: sandbox,
          env: { ...process.env, HOME: cliHome },
          encoding: "utf-8",
        }
      );

      const expectedGlobal = join(
        cliHome,
        ".agents",
        "skills",
        "agentcue",
        "SKILL.md"
      );
      const unexpectedLocal = join(
        sandbox,
        ".agents",
        "skills",
        "agentcue",
        "SKILL.md"
      );

      assert.match(output, new RegExp(expectedGlobal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.equal(existsSync(expectedGlobal), true);
      assert.equal(readFileSync(expectedGlobal, "utf-8"), AGENTCUE_SKILL_MD);
      assert.equal(existsSync(unexpectedLocal), false);

      // Verify --local writes to cwd
      execFileSync(
        process.execPath,
        [cliPath, "skill", "--install", "--local"],
        {
          cwd: sandbox,
          env: { ...process.env, HOME: cliHome },
          encoding: "utf-8",
        }
      );
      assert.equal(existsSync(unexpectedLocal), true);
      assert.equal(readFileSync(unexpectedLocal, "utf-8"), AGENTCUE_SKILL_MD);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
