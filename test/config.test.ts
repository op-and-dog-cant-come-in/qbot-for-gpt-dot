import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
test("global paths ignore working directory and init preserves personal files", () => {
  const dir = mkdtempSync(join(tmpdir(), "qbot-home-"));
  const cli = resolve("src/cli.ts");
  const env = {
    ...process.env,
    QBOT_HOME: join(dir, "custom"),
    NODE_NO_WARNINGS: "1",
  };
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, ...args], {
        env,
        cwd: dir,
        encoding: "utf8",
      }),
    ).data;
  try {
    const cfg = run("config", "path");
    assert.equal(cfg.home, env.QBOT_HOME);
    assert.equal(run("init").created.length, 3);
    const profile = join(cfg.profiles, "friends.md");
    writeFileSync(profile, "private");
    writeFileSync(cfg.env, "appId=mock\nappSecret=fake");
    assert.equal(run("init").created.length, 0);
    assert.equal(readFileSync(profile, "utf8"), "private");
    assert.equal(run("doctor").credentialsPresent, true);
    assert.equal(run("doctor").skill, true);
    assert.equal(run("doctor").powerShellInstalled, true);
    assert.throws(() => run("notify", "use", "winapp", "--background"), {
      stdout: /INVALID_ARGUMENT/,
    });
    assert.equal(run("notify", "use", "winapp").mode, "winapp");
    assert.equal("background" in run("status").notification, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
