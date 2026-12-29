/** Hosted validation runs each suite once; deep and publication gates retain all coverage dimensions. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { caller } from "./helpers/release-caller.ts";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string>;
  coverageGate: { tests: string[]; thresholds: Record<string, number>; stressTests: { file: string; name: string }[] };
};

/** Expand package script calls so adding coverage through an alias cannot evade the hosted contract. */
function commands(name: string, ancestors: readonly string[] = [], scripts = manifest.scripts): string[] {
  assert.ok(!ancestors.includes(name), `recursive script: ${name}`);
  assert.equal(typeof scripts[name], "string", `missing script: ${name}`);
  return scripts[name].split(" && ").flatMap((command) => {
    const nested = /^npm run ([\w:-]+)$/.exec(command)?.[1] ?? (command === "npm test" ? "test" : undefined);
    if (nested) return commands(nested, [...ancestors, name], scripts);
    assert.ok(command === "npm pack --dry-run" || !/^npm(?:\s|$)/.test(command), `unrecognised npm command: ${command}`);
    return [command];
  });
}

test("CI authenticates every step that resolves the release caller", () => {
  for (const [file, expected] of [["ci.yml", 2], ["ci-deep.yml", 2]] as const) {
    const workflow = parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8")) as { jobs: Record<string, { steps: { run?: string; env?: Record<string, string> }[] }> };
    const lookups = Object.values(workflow.jobs).flatMap((job) => job.steps).filter((step) => /\b(?:npm|bun) run (?:test:ci|ci:quick|release:check)\b/.test(step.run ?? ""));
    assert.equal(lookups.length, expected, file);
    for (const step of lookups) assert.equal(step.env?.GH_TOKEN, "${{ github.token }}", step.run);
  }
});

test("hosted Node 26 runs the package test suite once without either coverage pass", () => {
  const quick = commands("ci:quick");
  assert.deepEqual(quick.filter((command) => command.includes("node --test")), [
    commands("test:ci").at(-1),
    "node --test --test-concurrency=2 test/hosted/release-workflow-source.test.ts",
  ]);
  assert.ok(quick.every((command) => !/coverage-gate|experimental-test-coverage/.test(command)));
  for (const name of ["typecheck", "docstring", "audit:prod", "pack:dry-run", "changelog:check", "verify:release-publish-attestation", "verify:release-changelog-date", "test:native-precondition"]) {
    assert.ok(manifest.scripts["ci:quick"].includes(`npm run ${name}`), name);
  }
  const ci = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  assert.equal(ci.jobs.test["timeout-minutes"], 30);
  assert.equal(ci.jobs.test.env.PM_TEST_DEPTH, "quick");
  const steps = ci.jobs.test.steps as { name?: string; if?: string; run?: string }[];
  const validation = steps.filter((step) => step.run?.includes("npm run ci:quick"));
  assert.equal(validation.length, 1);
  assert.match(validation[0].if!, /matrix.node-version == 26/);
  const floor = steps.find(step => step.name === "Engines floor tests");
  assert.match(floor?.if ?? "", /matrix.node-version == 22/u);
  assert.deepEqual(floor?.run?.trim().split("\n"), ["npm run test:ci", "npm run verify:release-publish-attestation"]);
  assert.ok(steps.every((step) => !step.run?.includes("npm run release:check")));
});

test("the hosted selector omits only the measured stress families and ordinary npm test still selects everything", (t) => {
  const command = commands("test:ci").at(-1) ?? "";
  const filter = /^node --test --test-concurrency=2 --test-skip-pattern="([^"]+)" test\/\*\.test\.ts$/u.exec(command)?.[1];
  assert.ok(filter, "both hosted Node versions must use a single filtered suite");
  assert.equal(commands("test").at(-1), "node --test --test-concurrency=2 test/*.test.ts");

  const cases = [
    "boundary matrix import-close: every REST/local/intent boundary preserves edits or holds an ambiguous create safely",
    "forward-only boundary matrix sync: every crash and second-process peer edit resumes without rollback or repair",
    "PATCH settlement matrix settled: crash and peer boundaries preserve the original effect and per-key witnesses",
    ...manifest.coverageGate.stressTests.map(({ name }) => name),
    "round-5 all configured mappings and SDK-accepted status spellings choose apply and replay without remote reversal",
    "ordinary sync regression keeps a boundary matrix example",
    "packed npm and Bun acceptance",
  ];
  const directory = mkdtempSync(join(tmpdir(), "ado-ci-selection-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "selection.test.mjs");
  writeFileSync(file, 'import test from "node:test";\n' + cases.map((name, index) =>
    `test(${JSON.stringify(name)}, () => console.log("executed ${index}"));`).join("\n"));
  const { NODE_TEST_CONTEXT, NODE_TEST_WORKER_ID, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-skip-pattern=${filter}`, file], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(Array.from(result.stdout.matchAll(/^# executed (\d+)$/gmu), ([, index]) => cases[Number(index)]), cases.slice(-2));
});

test("CI tiers show quick tests and no coverage on ordinary PRs", () => {
  const docs = readFileSync(new URL("../docs/ci-tiers.md", import.meta.url), "utf8");
  assert.match(docs, /^\| Tests \/ property sequences \| quick \| quick \|/mu);
  assert.match(docs, /^\| Coverage .* \| — \| — \|/mu);
});

test("CI Deep uses full model depth and Daily Release runs quick-depth npm and Bun coverage", () => {
  assert.deepEqual(commands("release:check").filter((command) => command.includes("scripts/coverage-gate.ts")), ["node scripts/coverage-gate.ts"]);
  assert.deepEqual(manifest.coverageGate.thresholds, { statements: 100, lines: 100, branches: 100, functions: 100 });
  assert.equal(manifest.scripts.prepublishOnly, "npm run release:check");
  const deep = parse(readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8"));
  assert.equal(deep.jobs.deep.env.PM_TEST_DEPTH, "full");
  for (const manager of ["npm", "bun"]) {
    assert.ok(deep.jobs.deep.steps.some((step: { run?: string }) => step.run?.includes(`${manager} run release:check`)), manager);
  }
  assert.equal(caller.jobs.release.with["verify-script"], "release:check:quick");
  assert.equal(manifest.scripts["release:check:quick"], "node scripts/quick-release-check.ts");
});

test("the four Deep matrix legs shard both full seed corpora without changing their limits", () => {
  const deep = parse(readFileSync(new URL("../.github/workflows/ci-deep.yml", import.meta.url), "utf8"));
  assert.deepEqual(deep.jobs.deep.strategy.matrix, { "node-version": [22, 26], "package-manager": ["npm", "bun"] });
  assert.equal(deep.jobs.deep["timeout-minutes"], 120);
  assert.match(deep.jobs.deep["runs-on"], /PM_LOCAL_DEEP != 'off'.*'ubuntu-latest'/u);
  assert.deepEqual(manifest.coverageGate.tests, ["test/*.test.ts"]);

  const sync = readFileSync(new URL("./sync.test.ts", import.meta.url), "utf8");
  const parts = [1, 2, 3, 4].map((part) => `round-3 model: 128 of 512 two-sided sequences (part ${part} of 4) preserve edits and witness every base advance`);
  const seeded = "500 seeded import/export/sync sequences preserve every owned field, relationships and older replay refusals";
  assert.deepEqual(manifest.coverageGate.stressTests, [...parts, seeded].map((name) => ({ file: "test/sync.test.ts", name })));
  /** The source between a declaration and the next test. */
  const after = (declaration: string) => {
    assert.equal(sync.split(declaration).length, 2, `one declaration: ${declaration}`);
    return sync.split(declaration)[1]!.split("\ntest(")[0]!;
  };
  assert.ok(after(`test(${JSON.stringify(seeded)},`).includes("sequence < testDepth(500)"), "retain all 500 iterations at full depth");
  assert.ok(after("async function twoSidedModel(").includes("sequence < testDepth(128)"), "each of the four parts retains 128 iterations at full depth");
  const seeds = parts.map((name) => /^ \(t\) => twoSidedModel\(t, (0x[0-9a-f]{8})\)\);/u.exec(after(`test(${JSON.stringify(name)},`))?.[1]);
  assert.equal(new Set(seeds.filter(Boolean)).size, 4, "the parts start from different seeds");
});

test("release attestation explicitly runs the live workflow-source contracts", () => {
  assert.deepEqual(commands("verify:release-publish-attestation"), [
    "node --test --test-concurrency=2 test/hosted/release-workflow-source.test.ts",
  ]);
  assert.match(manifest.scripts.test, /(?:^|\s)test\/\*\.test\.ts$/u);
});

test("unrecognised npm flags cannot hide a coverage alias from the quick contract", () => {
  const scripts = { quick: "npm run --silent coverage", coverage: "node scripts/coverage-gate.ts" };
  assert.throws(() => commands("quick", [], scripts), /unrecognised npm command: npm run --silent coverage/);
  assert.deepEqual(commands("quick", [], { ...scripts, quick: "npm run coverage" }), ["node scripts/coverage-gate.ts"]);
});


test("PR validation and the release gate both run canonical quality checks before build", () => {
  const expected = ["tsc --noEmit", "node scripts/lint.ts", "node scripts/duplication-gate.ts", "tsc"];
  assert.deepEqual(commands("ci:quick").slice(0, expected.length), expected);
  // Only the release gate begins with the tracker health check; the workflow runs it for a pull request.
  assert.deepEqual(commands("release:check").slice(0, expected.length + 1), ["pm health --strict-exit --require-merge-drivers", ...expected]);
});
