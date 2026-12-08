/** Audit tracker commands and exercise the real pinned runner on the platform's default shell. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { certifyCompleteListResult, PmClient } from "@unbrained/pm-cli/sdk";
import { fixtureDirectory, packageRoot } from "./helpers/package-runtime.ts";

const coverageId = "pm-ado-artifact-evidence";
const packedId = "pm-ado-packed-timeout";
const launcher = "scripts/linked-test.ts";
const cli = join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js");
const tracker = new PmClient({ cwd: packageRoot, pmRoot: join(packageRoot, ".agents/pm"), noExtensions: true });

/** Split on unquoted, unescaped shell operators and check each command head. */
function hasPosixCommand(command: string): boolean {
  const head = /^\s*(?:[a-z_]\w*=|(?:env|g?timeout|taskset|mktemp)(?:\s|$))/iu;
  const tokens = /"(?:\\.|[^"\\])*"|'[^']*'|\\.|&&|\|\||[;&|\n]/gu;
  let start = 0;
  for (const match of command.matchAll(tokens)) {
    if (!/^[;&|\n]/u.test(match[0])) continue;
    if (head.test(command.slice(start, match.index))) return true;
    start = match.index + match[0].length;
  }
  return head.test(command.slice(start));
}

test("tracked live test links contain no POSIX-only command heads", async () => {
  for (const command of [
    "FLAGS=quick node probe.cjs", "env --unset=NODE_OPTIONS node probe.cjs",
    "npm run preflight && timeout 15 node probe.cjs", "echo ok; taskset -c 0,1 node probe.cjs",
  ]) assert.equal(hasPosixCommand(command), true, command);
  for (const command of [
    'node --test --test-name-pattern="pass|timeout behavior" test/example.ts',
    'node -e "const timeout = 15;"', "npm run coverage", "npm run timeout",
  ]) assert.equal(hasPosixCommand(command), false, command);

  const { items } = certifyCompleteListResult(await tracker.listAllComplete());
  const offenders = items.flatMap(({ id, tests }) => (tests ?? []).flatMap(({ command }) =>
    command && hasPosixCommand(command) ? [`${id}: ${command}`] : []));
  assert.deepEqual(offenders, [], offenders.join("\n"));
});

/** Give each fixture a credential-free, non-telemetry PM environment. */
function probeEnv(root: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^pm_|^node_(?:options|test_context|test_worker_id)$|^npm_config_(?:script_shell|userconfig|globalconfig)$|TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|CREDENTIAL|NPM_MEDIA_SERVER/iu.test(key)) delete env[key];
  }
  return {
    ...env,
    PM_GLOBAL_PATH: join(root, "pm-global"),
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
    PM_AUTHOR: "portability-probe",
    PM_TEST_DEPTH: "full",
    [process.platform === "win32" ? "Node_Options" : "NODE_OPTIONS"]: "--no-warnings",
    NPM_CONFIG_USERCONFIG: devNull,
    NPM_CONFIG_GLOBALCONFIG: join(root, "npm-global-config"),
  };
}

test("linked coverage and packed commands preserve environment and exit status in the default shell", async (t) => {
  const { root, cleanup } = fixtureDirectory("ado-linked-portability-");
  t.after(cleanup);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "test"));
  copyFileSync(join(packageRoot, launcher), join(root, launcher));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    type: "module",
    scripts: {
      coverage: "node probe.cjs coverage",
      typecheck: "node probe.cjs typecheck",
      "build:test": "node probe.cjs build:test",
    },
  }));
  writeFileSync(join(root, "probe.cjs"), [
    'const assert = require("node:assert/strict");',
    "const stage = process.argv[2];",
    'assert.equal(process.env.PM_TEST_DEPTH, "quick");',
    'assert.equal(process.env.NODE_OPTIONS, stage === "coverage" ? undefined : "--no-warnings");',
    'console.log("probe:" + stage);',
    'if (process.env.PROBE_FAIL === stage) process.exitCode = 23;',
  ].join("\n"));
  const selection = ["ado", "refresh", "sync", "packed-install-shapes"];
  for (const file of selection) writeFileSync(join(root, `test/${file}.test.ts`), [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    `test("probe:${file}", () => {`,
    '  assert.equal(process.env.PM_TEST_DEPTH, "quick");',
    '  assert.equal(process.env.NODE_OPTIONS, "--no-warnings");',
    '  assert.notEqual(process.env.PROBE_FAIL, "tests");',
    "});",
  ].join("\n"));

  const env = probeEnv(root);
  /** Run the pinned CLI in the scratch tracker and read its structured result. */
  const pm = (args: string[], failStage?: string) => {
    const result = spawnSync(process.execPath, [cli, "--no-extensions", "--json", ...args], {
      cwd: root, env: { ...env, PROBE_FAIL: failStage }, encoding: "utf8", timeout: 60_000,
    });
    assert.ifError(result.error);
    if (!failStage) assert.equal(result.status, 0, result.stderr || result.stdout);
    else assert.notEqual(result.status, 0, result.stdout);
    return JSON.parse(result.stdout) as {
      run_results?: Array<{ exit_code: number; stdout: string }>;
    };
  };
  pm(["init", "probe", "--yes", "--preset", "minimal", "--agent-guidance", "skip"]);
  const checks = [
    { source: coverageId, command: `${launcher} coverage`, timeout: 10800, failure: "coverage", status: 23, output: ["coverage"] },
    { source: packedId, command: "node-timeout 1200", timeout: 1260, failure: "tests", status: 1, output: ["typecheck", "build:test", ...selection] },
  ];
  for (const [index, check] of checks.entries()) {
    const { item } = await tracker.get(check.source, { full: true });
    const link = item.tests?.find(({ command }) => command?.includes(check.command));
    assert.ok(link, check.source);
    assert.equal(link.timeout_seconds, check.timeout);
    const id = `probe-link-${index}`;
    pm(["create", "task", check.source, "--id", id]);
    const { command, env_set, env_clear } = link;
    pm(["test", id, "--add-json", JSON.stringify({ command, env_set, env_clear, timeout_seconds: 30 })]);
    const args = ["test", id, "--run", "--full-output"];
    const success = pm(args).run_results?.[0];
    assert.equal(success?.exit_code, 0);
    for (const marker of check.output) {
      assert.ok(success.stdout.includes(`probe:${marker}`), `Missing ${marker} in:\n${success.stdout}`);
    }
    assert.equal(pm(args, check.failure).run_results?.[0]?.exit_code, check.status);
  }
});

test("the historical release launcher isolates Git and home for the existing gate", (t) => {
  const { root, cleanup } = fixtureDirectory("ado-linked-release-probe-");
  t.after(cleanup);
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(packageRoot, launcher), join(root, launcher));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    scripts: { "release:check": "node probe.cjs" },
  }));
  writeFileSync(join(root, "probe.cjs"), [
    'const { existsSync } = require("node:fs");',
    'const { devNull } = require("node:os");',
    'const assert = require("node:assert/strict");',
    'assert.notEqual(process.env.HOME, process.cwd());',
    'assert.ok(existsSync(process.env.HOME));',
    'if (process.platform === "win32") assert.equal(process.env.USERPROFILE, process.env.HOME);',
    'assert.equal(process.env.GIT_CONFIG_GLOBAL, devNull);',
    'assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");',
    'assert.equal(process.env.PM_PATH, undefined);',
    'console.log("release-home:" + process.env.HOME);',
    "process.exitCode = 23;",
  ].join("\n"));
  const result = spawnSync(`node ${launcher} isolated-home npm project-discovery`, {
    cwd: root, env: { ...probeEnv(root), HOME: root, PM_PATH: root },
    encoding: "utf8", shell: true, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 23, result.stderr);
  const home = /^release-home:(.+)$/mu.exec(result.stdout)?.[1];
  assert.ok(home);
  assert.ok(!existsSync(home), "the launcher removes its temporary home");
});

test("the portable watchdog returns 124 and stops the entire timed-out process tree", async (t) => {
  const { root, cleanup } = fixtureDirectory("ado-linked-deadline-");
  t.after(cleanup);
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(packageRoot, launcher), join(root, launcher));
  writeFileSync(join(root, "grandchild.cjs"), [
    'const { writeFileSync } = require("node:fs");',
    'writeFileSync("started", "");',
    'setTimeout(() => writeFileSync("survived", ""), 3500);',
  ].join("\n"));
  writeFileSync(join(root, "child.cjs"), [
    'require("node:child_process").spawn(process.execPath, ["grandchild.cjs"], { stdio: "inherit" });',
    'setTimeout(() => {}, 6500);',
  ].join("\n"));
  const result = spawnSync(`node ${launcher} node-timeout 2 0 child.cjs`, {
    cwd: root, env: probeEnv(root), encoding: "utf8", shell: true, timeout: 12_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 124, result.stderr);
  assert.ok(existsSync(join(root, "started")), "grandchild started before the deadline");
  await delay(3500);
  assert.ok(!existsSync(join(root, "survived")), "grandchild was terminated with its parent");
});
