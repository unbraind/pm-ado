import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { decodeToon } from "@unbrained/pm-cli/sdk/testing";
import { testTime } from "./support/time.ts";

const repo = resolve(import.meta.dirname, "..");
const cli = join(repo, "node_modules/@unbrained/pm-cli/dist/cli.js");

test("the install guide gives the passing strict health verdict", () => {
  const readme = readFileSync(join(repo, "README.md"), "utf8");
  const guide = readme.split("### Daily release")[0]!;
  const sample = /^```toon\n([\s\S]*?)\n```$/mu.exec(guide);
  assert.ok(sample, "the install guide should show the successful strict health verdict");
  assert.deepEqual(decodeToon(sample[1]!), { ok: true, warning_count: 0, warnings_truncated: false });
});

test("the packed project extension passes strict health without git", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ado-extension-health-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  const fixtureEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    NPM_CONFIG_USERCONFIG: devNull,
    npm_config_cache: join(root, "npm-cache"),
    PM_AUTHOR: "fixture-agent",
    PM_NO_UPDATE_CHECK: "1",
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
    GIT_CEILING_DIRECTORIES: root,
  };
  const pack = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", root, "--json"], {
    cwd: repo, env: fixtureEnv, encoding: "utf8", timeout: testTime(30_000),
  });
  assert.ifError(pack.error);
  assert.equal(pack.status, 0, pack.stderr);
  const [{ filename }] = JSON.parse(pack.stdout) as [{ filename: string }];
  const archive = join(root, filename);

  for (const [name, runtime] of [["Node", process.execPath], ["Bun", "bun"]]) {
    await t.test(name, async (consumer) => {
      const tracker = join(root, name);
      mkdirSync(tracker);
      const trackerEnv = { ...fixtureEnv, PM_PATH: join(tracker, ".agents/pm"), PM_GLOBAL_PATH: join(tracker, "global") };
      /** Run the same pinned host with either runtime and preserve strict health's output on failure. */
      function pm(...args: string[]) {
        const result = spawnSync(runtime, [cli, ...args], {
          cwd: tracker, env: trackerEnv, encoding: "utf8", timeout: testTime(30_000),
        });
        assert.ifError(result.error);
        return result;
      }

      const init = pm("init", "--defaults", "--agent-guidance", "skip", "--prefix", "release", "--json");
      assert.equal(init.status, 0, init.stderr);
      const install = pm("package", "install", archive, "--project", "--json");
      assert.equal(install.status, 0, `project extension installation failed: ${install.stdout}\n${install.stderr}`);
      const receipt = JSON.parse(install.stdout) as {
        scope: string;
        details: { extension: { name: string }; activated: boolean; command_paths: string[] };
      };
      assert.equal(receipt.scope, "project");
      assert.equal(receipt.details.extension.name, "pm-ado");
      assert.equal(receipt.details.activated, true);
      assert.deepEqual(receipt.details.command_paths.sort(), [
        "ado artifact-plan", "ado contract", "ado export", "ado import", "ado link-apply", "ado link-plan", "ado move-preview",
        "ado refresh-plan", "ado resolve-apply", "ado resolve-plan", "ado sprints", "ado sync", "ado triage", "ado validate",
      ]);
      assert.equal(existsSync(join(tracker, ".git")), false);

      for (const format of ["json", "toon"] as const) {
        await consumer.test(`post-install strict health (${format})`, () => {
          const health = pm("health", "--strict-exit", "--full", "--output-format", format);
          const report = (format === "json" ? JSON.parse(health.stdout) : decodeToon(health.stdout)) as {
            ok: boolean; warning_count: number; warnings?: string[]; warnings_truncated: boolean;
          };
          assert.equal(report.warnings_truncated, false);
          // TOON omits the empty list. Its explicit count still certifies an empty report.
          assert.equal(report.warning_count, 0, JSON.stringify(report.warnings));
          if (format === "json") assert.deepEqual(report.warnings, []);
          assert.equal(health.status, 0, health.stdout + health.stderr);
          assert.equal(report.ok, true);
        });
      }
    });
  }
});
