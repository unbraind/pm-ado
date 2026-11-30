/** Exercise the real quick package script with a small stand-in for the expensive release gate. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureDirectory } from "./helpers/package-runtime.ts";

const launcher = "scripts/quick-release-check.ts";
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string>;
};

test("quick release launches the existing gate through npm, Bun, npx and bunx", async (t) => {
  const { root, cleanup } = fixtureDirectory("ado-quick-release-");
  t.after(cleanup);
  mkdirSync(join(root, "scripts"));
  copyFileSync(new URL(`../${launcher}`, import.meta.url), join(root, launcher));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    type: "module",
    scripts: {
      "release:check:quick": manifest.scripts["release:check:quick"],
      "release:check": "node release-probe.cjs",
    },
  }));
  writeFileSync(join(root, "release-probe.cjs"), [
    'console.log("release-probe:" + JSON.stringify([process.env.PM_TEST_DEPTH, process.argv.slice(2)]));',
    'console.error("release-probe-stderr");',
    "process.exitCode = Number(process.env.RELEASE_PROBE_STATUS);",
  ].join("\n"));

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^npm_config_(?:script_shell|userconfig|globalconfig)$|TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|CREDENTIAL|NPM_MEDIA_SERVER/iu.test(key)) delete env[key];
  }
  env.NPM_CONFIG_USERCONFIG = devNull;
  env.NPM_CONFIG_GLOBALCONFIG = join(root, "npm-global-config");
  env.PM_TEST_DEPTH = "full";
  const args = ["a spaced value & punctuation", "--probe-flag", "tail"];

  // These fixed command strings choose the platform's default shell. npm and
  // Bun then run the copied package script through their normal entry points.
  const commands = [
    ['npm run release:check:quick -- "a spaced value & punctuation" --probe-flag tail', args, 23],
    ['bun run release:check:quick -- "a spaced value & punctuation" --probe-flag tail', args, 27],
    ['npx --no-install -c "npm run release:check:quick"', [], 0],
    ["bunx --no-install bun run release:check:quick", [], 0],
  ] as const;
  for (const [command, expected, status] of commands) {
    await t.test(command, () => {
      const result = spawnSync(command, {
        cwd: root,
        encoding: "utf8",
        env: { ...env, RELEASE_PROBE_STATUS: String(status) },
        shell: true,
        timeout: 60_000,
      });
      assert.ifError(result.error);
      const receipt = result.stdout.split(/\r?\n/u).find((line) => line.startsWith("release-probe:"));
      assert.ok(receipt, result.stderr);
      assert.deepEqual(JSON.parse(receipt.slice("release-probe:".length)), ["quick", expected]);
      assert.match(result.stderr, /release-probe-stderr/u);
      assert.equal(result.status, status);
    });
  }
});

test("launcher passes empty and quoted arguments to the package runner verbatim", (t) => {
  const { root, cleanup } = fixtureDirectory("ado-quick-release-argv-");
  t.after(cleanup);
  const runner = join(root, "package runner.cjs");
  writeFileSync(runner, "console.log(JSON.stringify(process.argv.slice(2)));");
  const args = ["", 'embedded "quotes"', "a&b", "--option", "trailing\\"];
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../${launcher}`, import.meta.url)), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, npm_execpath: runner },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["run", "release:check", "--", ...args]);
});
