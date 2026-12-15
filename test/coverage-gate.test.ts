import type { TestContext } from "node:test";
/**
 * Tests for `scripts/coverage-gate.ts`.
 *
 * Drives the gate's exported {@link runCoverageGate} function against
 * purpose-built temporary fixture projects so every real failure mode — a
 * missing source, a `.d.ts` source, an `ignore` entry not under `sources`, an
 * empty source walk, a threshold miss, and the success path — is exercised
 * against a tiny `package.json` + source file + test file.
 *
 * The test is self-contained and free of anything specific to any one package:
 * it creates its own fixture projects under `mkdtemp` and passes the fixture
 * directory to `runCoverageGate`. It can be reused across the fleet by copying
 * this file into any package's `test/` directory.
 */

import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCoverageGate, runScriptEntry } from "../scripts/coverage-gate.ts";

/**
 * The parent package's `node_modules/.bin`, prepended to `PATH` in fixtures so
 * `tsc --showConfig` (called by the gate's `resolveEmitPaths`) can find the
 * TypeScript compiler installed in the real package.
 */
const NODE_MODULES_BIN = join(import.meta.dirname, "..", "node_modules", ".bin");

/** Shared fixture thresholds stay identical across every gate scenario. */
const FULL_COVERAGE_THRESHOLDS = { statements: 100, lines: 100, branches: 100, functions: 100 };

/** Zero-threshold scenarios continue to test inventory checks independently of percentages. */
const ZERO_COVERAGE_THRESHOLDS = { statements: 0, lines: 0, branches: 0, functions: 0 };

/** Configure the common fixture scope without changing scenario-specific overrides. */
function writeStandardGate(dir: string, overrides: Record<string, unknown> = {}): void {
  writePackageJson(dir, { sources: ["."], tests: [testPath("src")], thresholds: FULL_COVERAGE_THRESHOLDS, ...overrides });
}

/** A genuine type-only source used by ignore-policy fixtures. */
function writeTypeOnlySource(dir: string): void {
  writeFileSync(join(dir, "types.ts"), "export type Point = { x: number; y: number };\n");
}

/** Preserve exact emitted module contents while sharing output-directory construction. */
function writeEmittedSource(dir: string, name: string, body: string): void {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", `${name}.js`), body);
}

/** Create the standard runnable files before each scenario supplies its own gate configuration. */
function writeRunnableFixture(dir: string): void {
  writeTsConfig(dir);
  writeSource(dir, "src");
  writeTest(dir, "src", "src");
}

/**
 * Writes a minimal `package.json` with a `coverageGate` block into a directory.
 *
 * @param dir - The fixture root directory.
 * @param gate - The `coverageGate` configuration object.
 */
function writePackageJson(dir: string, gate: Record<string, unknown>): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ coverageGate: gate }));
}

/**
 * Writes a minimal `tsconfig.json` so `tsc --showConfig` can resolve emit paths.
 *
 * @param dir - The fixture root directory.
 * @param outDir - The `outDir` compiler option (defaults to `"dist"`).
 */
function writeTsConfig(dir: string, outDir = "dist"): void {
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { outDir, rootDir: "." },
  }));
}

/**
 * Writes a tiny TypeScript source file that exports a single constant.
 *
 * @param dir - The fixture root directory.
 * @param name - The file name (without `.ts` extension).
 * @param content - The file content (defaults to a one-line export).
 */
function writeSource(dir: string, name: string, content = "export const value = 42;\n"): void {
  writeFileSync(join(dir, `${name}.ts`), content);
}

/**
 * Writes a tiny test file in a `test/` subdirectory, importing the source and
 * asserting on its value. The subdirectory is in the gate's
 * `DEFAULT_SKIP_DIRS`, so the test file is excluded from the source walk and
 * does not appear in the coverage report.
 *
 * @param dir - The fixture root directory.
 * @param sourceName - The source module name (without `.ts`).
 * @param testName - The test file name (without `.test.ts`).
 */
function writeTest(dir: string, sourceName: string, testName: string): void {
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "test", `${testName}.test.ts`), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    `import { value } from "../${sourceName}.ts";`,
    'test("value is 42", () => { assert.strictEqual(value, 42); });',
    "",
  ].join("\n"));
}

/** Write a platform-independent Node fixture used as a spawned command. */
function writeNodeCommand(dir: string, name: string, source: string): string {
  const path = join(dir, `${name}.mjs`);
  writeFileSync(path, source);
  return path;
}

/**
 * Returns the test file path relative to the fixture root, for use in the
 * `tests` array of `coverageGate`.
 *
 * @param testName - The test file name (without `.test.ts`).
 * @returns The relative path to the test file.
 */
function testPath(testName: string): string {
  return `test/${testName}.test.ts`;
}

/**
 * Captures `console.error` / `console.log` output during a callback.
 *
 * The gate prints diagnostic messages to stderr and a success message to
 * stdout. Capturing both lets each test assert on the exact text.
 *
 * @param fn - The callback to run while capturing.
 * @returns The captured stderr and stdout text.
 */
async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; stderr: string; stdout: string }> {
  const chunks: string[] = [];
  const logChunks: string[] = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (msg: string) => { chunks.push(String(msg)); };
  console.log = (msg: string) => { logChunks.push(String(msg)); };
  try {
    const code = await fn();
    return { code, stderr: chunks.join("\n"), stdout: logChunks.join("\n") };
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
}

/**
 * Creates a fixture project directory under a fresh `mkdtemp` temp directory.
 * `PATH` is later set up by {@link runGate}, not here.
 *
 * @param prefix - The `mkdtemp` prefix for the temp directory.
 * @returns The fixture directory path and a cleanup function.
 */
function createFixture(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Runs the gate against a fixture directory with `PATH` including the parent
 * package's `node_modules/.bin` so `tsc` works, and captures output.
 *
 * @param dir - The fixture root directory.
 * @returns The exit code and captured stderr/stdout text.
 */
async function runGate(dir: string): Promise<{ code: number; stderr: string; stdout: string }> {
  const savedPath = process.env.PATH;
  process.env.PATH = [NODE_MODULES_BIN, savedPath ?? ""].filter(Boolean).join(delimiter);
  try {
    return await captureOutput(() => Promise.resolve(runCoverageGate(dir, "ignore")));
  } finally {
    process.env.PATH = savedPath;
  }
}

// ---------------------------------------------------------------------------
// Success path
// ---------------------------------------------------------------------------

test("coverage gate passes a fully-covered fixture project without inherited Node options", async (t) => {
  const fixture = createFixture("cg-success-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);

  const previous = process.env.NODE_OPTIONS;
  delete process.env.NODE_OPTIONS;
  t.after(() => {
    if (previous !== undefined) process.env.NODE_OPTIONS = previous;
  });

  const { code, stdout, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 0, `gate should pass; stderr: ${stderr}`);
  assert.match(stdout, /statements 1\/1 \(100%\)/);
  assert.match(stdout, /thresholds met/);
});

// ---------------------------------------------------------------------------
// Failure: sources entry does not exist
// ---------------------------------------------------------------------------

test("coverage gate fails when a sources entry does not exist", async (t) => {
  const fixture = createFixture("cg-missing-src-");
  t.after(fixture.cleanup);

  writePackageJson(fixture.dir, {
    sources: ["nonexistent.ts"],
    tests: [],
    thresholds: FULL_COVERAGE_THRESHOLDS,
  });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1);
  assert.match(stderr, /does not exist/);
});

// ---------------------------------------------------------------------------
// Failure: sources entry is a .d.ts file
// ---------------------------------------------------------------------------

test("coverage gate fails when a sources entry is a .d.ts file", async (t) => {
  const fixture = createFixture("cg-dts-src-");
  t.after(fixture.cleanup);

  writeFileSync(join(fixture.dir, "types.d.ts"), "export type Point = { x: number; y: number };\n");
  writePackageJson(fixture.dir, {
    sources: ["types.d.ts"],
    tests: [],
    thresholds: FULL_COVERAGE_THRESHOLDS,
  });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1);
  assert.match(stderr, /not a TypeScript source file/);
});

// ---------------------------------------------------------------------------
// Failure: ignore entry not under sources
// ---------------------------------------------------------------------------

test("coverage gate fails when an ignore entry is not under sources", async (t) => {
  const fixture = createFixture("cg-ignore-missing-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir, { ignore: ["not-walked.ts"] });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1, `expected failure; stderr: ${stderr}`);
  assert.match(stderr, /not under.*sources/);
});

// ---------------------------------------------------------------------------
// Failure: empty source walk
// ---------------------------------------------------------------------------

test("coverage gate fails when the source walk finds no files", async (t) => {
  const fixture = createFixture("cg-empty-walk-");
  t.after(fixture.cleanup);

  writePackageJson(fixture.dir, {
    sources: ["."],
    tests: [],
    thresholds: FULL_COVERAGE_THRESHOLDS,
  });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1);
  assert.match(stderr, /no files/);
});

// ---------------------------------------------------------------------------
// Failure: threshold miss
// ---------------------------------------------------------------------------

test("coverage gate fails when coverage falls below the threshold", async (t) => {
  const fixture = createFixture("cg-threshold-miss-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  // Source has two functions but the test only exercises one.
  writeSource(fixture.dir, "src", [
    "export const value = 42;",
    "export function uncovered(): number { return 99; }",
    "",
  ].join("\n"));
  writeTest(fixture.dir, "src", "src");
  writeStandardGate(fixture.dir);

  const { code } = await runGate(fixture.dir);
  assert.notStrictEqual(code, 0, "gate should fail when coverage is below threshold");
});

// ---------------------------------------------------------------------------
// Failure: missing source in coverage report (untested file)
// ---------------------------------------------------------------------------

test("coverage gate fails when a source file is never loaded by any test", async (t) => {
  const fixture = createFixture("cg-untested-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  writeSource(fixture.dir, "src");
  writeSource(fixture.dir, "untested", "export const other = 1;\n");
  // The test imports src but never imports untested.
  writeTest(fixture.dir, "src", "src");
  writeStandardGate(fixture.dir, { thresholds: ZERO_COVERAGE_THRESHOLDS });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1, `expected failure; stderr: ${stderr}`);
  assert.match(stderr, /never loaded/);
  assert.match(stderr, /untested\.ts/);
});

// ---------------------------------------------------------------------------
// Failure: no coverageGate config in package.json
// ---------------------------------------------------------------------------

test("coverage gate fails when package.json has no coverageGate block", async (t) => {
  const fixture = createFixture("cg-no-config-");
  t.after(fixture.cleanup);

  writeFileSync(join(fixture.dir, "package.json"), JSON.stringify({ name: "no-gate" }));

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1);
  assert.match(stderr, /no.*coverageGate.*block/);
});

// ---------------------------------------------------------------------------
// Failure: ignore entry with no compiled output
// ---------------------------------------------------------------------------

test("coverage gate fails when an ignored file has no compiled output", async (t) => {
  const fixture = createFixture("cg-ignore-no-emit-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  // Create a type-only source and list it in both sources and ignore.
  writeTypeOnlySource(fixture.dir);
  writeSource(fixture.dir, "src");
  writeTest(fixture.dir, "src", "src");
  // Do NOT create dist/types.js — the gate should detect the missing output.
  writeStandardGate(fixture.dir, { ignore: ["types.ts"] });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1, `expected failure; stderr: ${stderr}`);
  assert.match(stderr, /no compiled output/);
});

// ---------------------------------------------------------------------------
// Failure: ignore entry that emits runtime code
// ---------------------------------------------------------------------------

test("coverage gate fails when an ignored file emits runtime code", async (t) => {
  const fixture = createFixture("cg-ignore-runtime-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  // Create a source file with runtime code and list it in ignore.
  writeSource(fixture.dir, "runtime");
  writeSource(fixture.dir, "src");
  writeTest(fixture.dir, "src", "src");
  // Manually create the compiled output with runtime code.
  writeEmittedSource(fixture.dir, "runtime", "export const value = 42;\n");
  writeStandardGate(fixture.dir, { ignore: ["runtime.ts"] });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 1, `expected failure; stderr: ${stderr}`);
  assert.match(stderr, /emits runtime code/);
});

// ---------------------------------------------------------------------------
// Success: ignore entry that is genuinely type-only
// ---------------------------------------------------------------------------

test("coverage gate passes when an ignored file is genuinely type-only", async (t) => {
  const fixture = createFixture("cg-ignore-typeonly-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  // Create a type-only source.
  writeTypeOnlySource(fixture.dir);
  writeSource(fixture.dir, "src");
  writeTest(fixture.dir, "src", "src");
  // Manually create the compiled output with only `export {};`.
  writeEmittedSource(fixture.dir, "types", "export {};\n");
  writeStandardGate(fixture.dir, { ignore: ["types.ts"] });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 0, `a type-only ignore entry should pass; stderr: ${stderr}`);
});

// ---------------------------------------------------------------------------
// Failure: resolveEmitPaths fails (broken tsconfig)
// ---------------------------------------------------------------------------

test("coverage gate fails when tsc is unavailable to resolve emit paths", async (t) => {
  const fixture = createFixture("cg-no-tsc-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir, { ignore: ["src.ts"] });

  // Run with a PATH that has no `tsc` so `resolveEmitPaths` cannot reach the
  // compiler. `tsc --showConfig` is extremely lenient — it happily reads a
  // broken tsconfig and emits defaults — so an unreachable compiler is the
  // only reliable way to exercise the "could not resolve" failure. Bypass
  // `runGate` (which prepends `NODE_MODULES_BIN` to PATH) and call
  // `captureOutput` + `runCoverageGate` directly with a bare PATH.
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const { code, stderr } = await captureOutput(() => Promise.resolve(runCoverageGate(fixture.dir, "ignore")));
    assert.strictEqual(code, 1);
    assert.match(stderr, /could not resolve.*tsconfig/);
  } finally {
    process.env.PATH = savedPath;
  }
});

// ---------------------------------------------------------------------------
// Success: threshold at 0 passes with partial coverage
// ---------------------------------------------------------------------------

test("coverage gate passes at zero threshold with an untested but loaded source", async (t) => {
  const fixture = createFixture("cg-zero-threshold-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  writeSource(fixture.dir, "src", [
    "export const value = 42;",
    "export function unused(): number { return 99; }",
    "",
  ].join("\n"));
  writeTest(fixture.dir, "src", "src");
  writeStandardGate(fixture.dir, { thresholds: ZERO_COVERAGE_THRESHOLDS });

  const { code, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 0, `a zero threshold should pass; stderr: ${stderr}`);
});

// ---------------------------------------------------------------------------
// File source entry — collectSources returns a file entry directly
// ---------------------------------------------------------------------------

test("coverage gate accepts a single .ts file as a source entry", async (t) => {
  const fixture = createFixture("cg-file-source-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writePackageJson(fixture.dir, {
    sources: ["src.ts"],
    tests: [testPath("src")],
    thresholds: FULL_COVERAGE_THRESHOLDS,
  });

  const { code, stdout, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 0, `a file source entry should pass; stderr: ${stderr}`);
  assert.match(stdout, /thresholds met/);
});

// ---------------------------------------------------------------------------
// Recursive directory walk — collectSources descends into subdirectories
// ---------------------------------------------------------------------------

test("coverage gate walks subdirectories to find source files", async (t) => {
  const fixture = createFixture("cg-recursive-walk-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  // Create a source file in a subdirectory (not in DEFAULT_SKIP_DIRS).
  mkdirSync(join(fixture.dir, "lib"), { recursive: true });
  writeFileSync(join(fixture.dir, "lib", "utils.ts"), "export const value = 42;\n");
  // Test imports the nested source.
  mkdirSync(join(fixture.dir, "test"), { recursive: true });
  writeFileSync(join(fixture.dir, "test", "utils.test.ts"), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { value } from "../lib/utils.ts";',
    'test("value is 42", () => { assert.strictEqual(value, 42); });',
    "",
  ].join("\n"));
  writePackageJson(fixture.dir, {
    sources: ["."],
    tests: [testPath("utils")],
    thresholds: FULL_COVERAGE_THRESHOLDS,
  });

  const { code, stdout, stderr } = await runGate(fixture.dir);
  assert.strictEqual(code, 0, `recursive walk should find lib/utils.ts; stderr: ${stderr}`);
  assert.match(stdout, /thresholds met/);
});

// ---------------------------------------------------------------------------
// Re-throw non-CoverageGateFailure errors from collectSources
// ---------------------------------------------------------------------------

test("coverage gate propagates unexpected filesystem errors from the source walk", async (t) => {
  const fixture = createFixture("cg-walk-error-");
  t.after(fixture.cleanup);
  writePackageJson(fixture.dir, {
    sources: ["."],
    tests: [],
    thresholds: FULL_COVERAGE_THRESHOLDS,
  });
  const filesystemError = Object.assign(new Error("source walk failed"), { code: "EIO" });
  await assert.rejects(
    () => captureOutput(() => Promise.resolve(runCoverageGate(fixture.dir, "ignore", {
      sourceCollector: () => { throw filesystemError; },
    }))),
    (err: unknown) => err === filesystemError,
    "the gate must re-throw the original filesystem error",
  );
});

// ---------------------------------------------------------------------------
// Re-throw non-CoverageGateFailure errors from resolveEmitPaths
// ---------------------------------------------------------------------------

test("coverage gate propagates non-JSON tsc output as an unexpected error", async (t) => {
  const fixture = createFixture("cg-bad-tsc-output-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  // Create a fake `tsc` that exits 0 but prints non-JSON — JSON.parse will
  // throw SyntaxError, which is not a CoverageGateFailure and must be re-thrown.
  const fakeTsc = writeNodeCommand(fixture.dir, "fake-tsc", 'console.log("this is not json");\n');
  writeStandardGate(fixture.dir, { ignore: ["src.ts"] });

  await assert.rejects(
    () => captureGate(fixture.dir, {
      compiler: { executable: process.execPath, args: [fakeTsc] },
    }),
    (err: unknown) => err instanceof SyntaxError,
    "the gate must re-throw the JSON.parse SyntaxError, not swallow it",
  );
});

// ---------------------------------------------------------------------------
// spawnSync error — the test runner binary cannot start
// ---------------------------------------------------------------------------

test("coverage gate reports a runner startup failure when the binary is missing", async (t) => {
  const fixture = createFixture("cg-spawn-error-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);

  const { code, stderr } = await captureOutput(() => Promise.resolve(runCoverageGate(fixture.dir, "ignore", {
    runner: { executable: "/nonexistent-node-binary", args: [] },
  })));
  assert.strictEqual(code, 1);
  assert.match(stderr, /failed to start the test runner/);
});

// ---------------------------------------------------------------------------
// No coverage report — the test runner exits 0 but writes no lcov file
// ---------------------------------------------------------------------------

test("coverage gate reports a missing coverage report when the runner exits 0 but writes nothing", async (t) => {
  const fixture = createFixture("cg-no-report-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);

  const fakeNode = writeNodeCommand(fixture.dir, "fake-node", "process.exit(0);\n");
  const { code, stderr } = await captureOutput(() => Promise.resolve(runCoverageGate(fixture.dir, "ignore", {
    runner: { executable: process.execPath, args: [fakeNode] },
  })));
  assert.strictEqual(code, 1);
  assert.match(stderr, /no coverage report was written/);
});

// ---------------------------------------------------------------------------
// Script entry point — the module runs the gate when executed directly
// ---------------------------------------------------------------------------

test("runScriptEntry runs the gate and exits when argv[1] matches the script path", async (t) => {
  const fixture = createFixture("cg-entry-fn-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);

  // Compute the absolute path of the coverage-gate script so we can set
  // process.argv[1] to match what `fileURLToPath(import.meta.url)` resolves to
  // inside the script module.
  const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "coverage-gate.ts");
  const savedArgv1 = process.argv[1];
  const savedExit = process.exit;
  let exitCode: number | undefined;
  process.argv[1] = scriptPath;
  // Mock process.exit so the true branch runs without killing the test runner.
  process.exit = ((code?: number) => { exitCode = code; }) as typeof process.exit;
  try {
    runScriptEntry(fixture.dir);
    assert.strictEqual(exitCode, 0, "the gate should pass and call process.exit(0)");
  } finally {
    process.argv[1] = savedArgv1;
    process.exit = savedExit;
  }
});

// ---------------------------------------------------------------------------
// resolveEmitPaths: stderr in error message (line 163 true branch)
// ---------------------------------------------------------------------------

test("coverage gate includes tsc stderr in the resolve-failure message", async (t) => {
  const fixture = createFixture("cg-tsc-stderr-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  // Create a fake `tsc` that exits 1 with stderr — the gate should include
  // the stderr text in the CoverageGateFailure message.
  const fakeTsc = writeNodeCommand(fixture.dir, "fake-tsc", 'console.error("tsconfig syntax error");\nprocess.exit(1);\n');
  writeStandardGate(fixture.dir, { ignore: ["src.ts"] });

  const { code, stderr } = await captureGate(fixture.dir, {
    compiler: { executable: process.execPath, args: [fakeTsc] },
  });
  assert.strictEqual(code, 1);
  assert.match(stderr, /could not resolve.*tsconfig/);
  assert.match(stderr, /tsconfig syntax error/, "the tsc stderr must appear in the message");
});

// ---------------------------------------------------------------------------
// resolveEmitPaths: missing compilerOptions uses defaults (lines 169-170)
// ---------------------------------------------------------------------------

test("coverage gate uses default emit paths when tsc output has no compilerOptions", async (t) => {
  const fixture = createFixture("cg-no-compopts-");
  t.after(fixture.cleanup);

  writeTsConfig(fixture.dir);
  // Two source files: one type-only (ignored), one with runtime code (tested).
  writeTypeOnlySource(fixture.dir);
  writeSource(fixture.dir, "main");
  writeTest(fixture.dir, "main", "main");
  // Manually create the compiled output for the type-only file.
  writeEmittedSource(fixture.dir, "types", "export {};\n");
  // Fake `tsc` that outputs `{}` — no compilerOptions, so defaults are used.
  const fakeTsc = writeNodeCommand(fixture.dir, "fake-tsc", 'console.log("{}");\n');
  writePackageJson(fixture.dir, {
    sources: ["."],
    tests: [testPath("main")],
    thresholds: ZERO_COVERAGE_THRESHOLDS,
    ignore: ["types.ts"],
  });

  const { code, stdout, stderr } = await captureGate(fixture.dir, {
    compiler: { executable: process.execPath, args: [fakeTsc] },
  });
  assert.strictEqual(code, 0, `gate should pass with default emit paths; stderr: ${stderr}`);
  assert.match(stdout, /thresholds met/);
});

// ---------------------------------------------------------------------------
// Diagnostics when a subprocess exits unsuccessfully with output ignored
// ---------------------------------------------------------------------------

test("coverage gate reports the test runner's failure even when runner output is ignored", async (t) => {
  const fixture = createFixture("cg-signal-kill-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);

  for (const [source, status, diagnostic] of [
    ["process.exit(7);", 7, /test runner exited with code 7/u],
    ['process.kill(process.pid, "SIGTERM");', 1, /test runner was terminated by SIGTERM/u],
  ] as const) {
    const fakeNode = writeNodeCommand(fixture.dir, "fake-node", source);
    const { code, stderr } = await captureGate(fixture.dir, {
      runner: { executable: process.execPath, args: [fakeNode] },
    });
    assert.equal(code, status);
    assert.match(stderr, diagnostic);
  }
});

// ---------------------------------------------------------------------------
// Absolute SF: path in lcov report (line 399 true branch)
// ---------------------------------------------------------------------------

test("coverage gate normalises absolute SF: paths in the lcov report", async (t) => {
  const fixture = createFixture("cg-abs-lcov-");
  t.after(fixture.cleanup);

  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir, { thresholds: ZERO_COVERAGE_THRESHOLDS });

  // Fake "node" that writes an lcov file with an absolute SF: path, then
  // exits 0. The gate must normalise the absolute path to a repo-relative
  // one so the presence check matches the walked source set.
  const fakeNode = writeNodeCommand(fixture.dir, "fake-node", [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const prefix = "--test-reporter-destination=";',
    'const destination = process.argv.find((argument) => argument.startsWith(prefix) && argument !== `${prefix}stdout`);',
    'if (destination) writeFileSync(destination.slice(prefix.length), `SF:${join(process.cwd(), "src.ts")}\\nend_of_record\\n`);',
    "",
  ].join("\n"));
  const { code, stdout, stderr } = await captureOutput(() => Promise.resolve(runCoverageGate(fixture.dir, "ignore", {
    runner: { executable: process.execPath, args: [fakeNode] },
    statementRunner: { executable: process.execPath, args: [] },
  })));
  assert.strictEqual(code, 0, `gate should pass with absolute SF: paths; stderr: ${stderr}`);
  assert.match(stdout, /thresholds met/);
});


/** Write a runner that emits controlled corrupt statement reports for boundary tests. */
function writeStatementRunner(dir: string, report: string): string {
  return writeNodeCommand(dir, "statement-runner", [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'process.removeAllListeners("exit");',
    `writeFileSync(join(process.env.PM_ADO_STATEMENT_REPORT_DIR, process.pid + ".json"), ${JSON.stringify(report)});`,
  ].join("\n"));
}

test("statement threshold rejects an unexecuted statement on a covered line", async (t) => {
  const fixture = createFixture("cg-statements-");
  t.after(fixture.cleanup);
  writeSource(fixture.dir, "src", "export function value(flag: boolean) { if (flag) { return 42; } return 7; }\n");
  mkdirSync(join(fixture.dir, "test"));
  writeFileSync(join(fixture.dir, testPath("src")), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { value } from "../src.ts";',
    'test("true", () => assert.equal(value(true), 42));',
  ].join("\n"));
  const gate = { sources: ["src.ts"], tests: [testPath("src")], thresholds: { statements: 100, lines: 100, branches: 0, functions: 100 } };
  writePackageJson(fixture.dir, gate);
  const rejected = await runGate(fixture.dir);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /statement coverage is below the 100% threshold/);
  assert.match(rejected.stdout, /statements 2\/3/);

  gate.thresholds.statements = 200 / 3;
  writePackageJson(fixture.dir, gate);
  assert.equal((await runGate(fixture.dir)).code, 0, "exact threshold must pass");
  gate.thresholds.statements += 0.00001;
  writePackageJson(fixture.dir, gate);
  assert.equal((await runGate(fixture.dir)).code, 1, "a fraction above the measured rate must fail");

  writeFileSync(join(fixture.dir, testPath("src")), readFileSync(join(fixture.dir, testPath("src")), "utf8") + '\ntest("false", () => assert.equal(value(false), 7));\n');
  gate.thresholds.statements = 100;
  writePackageJson(fixture.dir, gate);
  assert.equal((await runGate(fixture.dir)).code, 0, "executing the missing statement must satisfy 100%");
});

test("coverage gate runs each stress test once in its own V8 shard and keeps both reports", async (t) => {
  const fixture = createFixture("cg-stress-once-");
  t.after(fixture.cleanup);
  writeSource(fixture.dir, "src", "export function value(flag: boolean) { if (flag) { return 42; } return 7; }\n");
  mkdirSync(join(fixture.dir, "test"));
  writeFileSync(join(fixture.dir, testPath("src")), [
    'import assert from "node:assert/strict";',
    'import { appendFileSync } from "node:fs";',
    'import test from "node:test";',
    'import { value } from "../src.ts";',
    'test("coverage exercise", () => {',
    '  appendFileSync("executions.log", `exercise ${process.pid}\\n`);',
    '  assert.equal(value(true), 42);',
    '  assert.equal(value(false), 7);',
    '});',
    'test("seeded stress corpus (512)", () => {',
    '  assert.equal(process.env.PM_ADO_STRESS_TEST, "seeded stress corpus (512)");',
    '  appendFileSync("executions.log", `stress ${process.pid}\\n`);',
    '  assert.equal(value(false), 7);',
    '});',
  ].join("\n"));
  const stressTest = { file: testPath("src"), name: "seeded stress corpus (512)" };
  writeStandardGate(fixture.dir, { stressTests: [stressTest] });

  const result = await runGate(fixture.dir);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /V8 stress shard 1 for seeded stress corpus \(512\)/u);
  const runs = readFileSync(join(fixture.dir, "executions.log"), "utf8").trim().split("\n").sort();
  assert.deepEqual(runs.map((run) => run.replace(/ \d+$/u, "")), ["exercise", "exercise", "stress"]);
  assert.equal(new Set(runs.map((run) => run.split(" ").at(-1))).size, 3, "the stress case needs its own V8 worker");
  const lcov = readFileSync(join(fixture.dir, "coverage", "lcov.info"), "utf8");
  assert.match(lcov, /SF:.*src\.ts/u);
  const statementDirectory = join(fixture.dir, "coverage", "statements");
  assert.match(readFileSync(join(statementDirectory, "coverage-final.json"), "utf8"), /statementMap/u);
  const summary = JSON.parse(readFileSync(join(statementDirectory, "summary.json"), "utf8"));
  assert.deepEqual(summary.statements, { total: 3, covered: 3, skipped: 0, pct: 100 });

  // Give an AST statement only to the stress test. Its native coverage must
  // never stand in for the independent statement measurement.
  const testFile = join(fixture.dir, testPath("src"));
  writeFileSync(testFile, readFileSync(testFile, "utf8").replace("  assert.equal(value(false), 7);", ""));
  const uncovered = await runGate(fixture.dir);
  assert.equal(uncovered.code, 1);
  assert.match(uncovered.stdout, /statements 2\/3/u);
  assert.match(uncovered.stderr, /statement coverage is below the 100% threshold/u);

  writeStandardGate(fixture.dir, { stressTests: [{ ...stressTest, name: "missing stress case" }] });
  const missing = await runGate(fixture.dir);
  assert.equal(missing.code, 1, "an unmatched shard selector must fail the V8 suite");
  assert.doesNotMatch(missing.stdout, /statements \d/u);
});

test("statement counters merge across real test workers", async (t) => {
  const fixture = createFixture("cg-statement-workers-");
  t.after(fixture.cleanup);
  writeSource(fixture.dir, "src", "export function value(flag: boolean) { if (flag) { return 42; } return 7; }\n");
  mkdirSync(join(fixture.dir, "test"));
  for (const flag of [true, false]) {
    writeFileSync(join(fixture.dir, testPath(String(flag))), `import test from "node:test"; import assert from "node:assert/strict"; import { value } from "../src.ts"; test("value", () => assert.equal(value(${flag}), ${flag ? 42 : 7}));\n`);
  }
  writePackageJson(fixture.dir, { sources: ["src.ts"], tests: ["test/*.test.ts"], thresholds: FULL_COVERAGE_THRESHOLDS });
  const result = await runGate(fixture.dir);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /statements 3\/3/);
});

test("the serial statement shard overlaps native stress and cannot supply V8 coverage", async (t) => {
  const fixture = createFixture("cg-stress-overlap-");
  t.after(fixture.cleanup);
  const stressTest = { file: testPath("src"), name: "stateful stress" };
  writeSource(fixture.dir, "src", "export function value(flag: boolean) { if (flag) return 42; return 7; }\n");
  mkdirSync(join(fixture.dir, "test"));
  const source = [
    'import assert from "node:assert/strict";',
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { setTimeout } from "node:timers/promises";',
    'import test from "node:test";',
    'import { value } from "../src.ts";',
    'test("ordinary case", () => {',
    '  assert.equal(value(true), 42);',
    '  if (process.env.PM_ADO_STATEMENT_REPORT_DIR === join(process.cwd(), "coverage", "statements")) {',
    '    assert.equal(process.env.NODE_V8_COVERAGE, undefined);',
    '    assert.equal(value(false), 7);',
    '    writeFileSync("statement-worker-ready", "");',
    '  }',
    '});',
    'test("stateful stress", async () => {',
    '  assert.ok(process.env.NODE_V8_COVERAGE);',
    '  for (let attempt = 0; attempt < 200 && !existsSync("statement-worker-ready"); attempt++) await setTimeout(25);',
    '  assert.ok(existsSync("statement-worker-ready"), "statement worker must run before stress exits");',
    '  assert.equal(value(false), 7);',
    '});',
  ].join("\n");
  const file = join(fixture.dir, stressTest.file);
  writeFileSync(file, source);
  writeStandardGate(fixture.dir, { stressTests: [stressTest] });

  const overlapping = await runGate(fixture.dir);
  assert.equal(overlapping.code, 0, "Istanbul must finish its fixture while the native stress worker is still running");
  assert.match(overlapping.stdout, /statements 3\/3 \(100%\)/u);

  rmSync(join(fixture.dir, "statement-worker-ready"));
  writeFileSync(file, source.replace('  assert.equal(value(false), 7);\n});', '});'));
  const missingNativeBranch = await runGate(fixture.dir);
  assert.equal(missingNativeBranch.code, 1, "an Istanbul-only branch must fail the V8 threshold");
  assert.doesNotMatch(missingNativeBranch.stdout, /thresholds met/u);
});

test("an Istanbul shard can start a nested fixture gate while its parent collects V8 coverage", async (t) => {
  const outer = createFixture("cg-parent-coverage-");
  const inner = createFixture("cg-nested-coverage-");
  t.after(outer.cleanup);
  t.after(inner.cleanup);
  writeRunnableFixture(inner.dir);
  writeStandardGate(inner.dir);
  writeSource(outer.dir, "src");
  mkdirSync(join(outer.dir, "test"));
  const gate = new URL("../scripts/coverage-gate.ts", import.meta.url).href;
  const marker = join(outer.dir, "nested-passed");
  writeFileSync(join(outer.dir, testPath("src")), [
    'import assert from "node:assert/strict";',
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import test from "node:test";',
    'import { value } from "../src.ts";',
    `import { runCoverageGate } from ${JSON.stringify(gate)};`,
    'test("outer coverage exercise", () => {',
    '  assert.equal(value, 42);',
    '  if (process.env.PM_ADO_STATEMENT_REPORT_DIR === join(process.cwd(), "coverage", "statements")) {',
    '    assert.equal(process.env.NODE_V8_COVERAGE, undefined);',
    '    assert.ok(process.env.NODE_OPTIONS.includes("preload.mjs"));',
    `    assert.equal(runCoverageGate(${JSON.stringify(inner.dir)}, "ignore"), 0);`,
    `    writeFileSync(${JSON.stringify(marker)}, "passed");`,
    '  }',
    '});',
    'test("outer V8 stress", () => assert.equal(value, 42));',
  ].join("\n"));
  writeStandardGate(outer.dir, { stressTests: [{ file: testPath("src"), name: "outer V8 stress" }] });

  const result = await runGate(outer.dir);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(marker, "utf8"), "passed");
  assert.match(readFileSync(join(inner.dir, "coverage", "lcov.info"), "utf8"), /SF:.*src\.ts/u);
  assert.match(readFileSync(join(inner.dir, "coverage", "statements", "summary.json"), "utf8"), /"pct": 100/u);
});

test("the gate strips a blank inherited V8 destination before starting native coverage", async (t) => {
  const fixture = createFixture("cg-blank-v8-destination-");
  t.after(fixture.cleanup);
  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);
  const previous = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = "";
  try {
    const result = await runGate(fixture.dir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(process.env.NODE_V8_COVERAGE, "");
  } finally {
    if (previous === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = previous;
  }
});

/** Run the real gate with one fixture override and retain both diagnostic streams. */
function captureGate(dir: string, runtime: Parameters<typeof runCoverageGate>[2]) {
  return captureOutput(() => Promise.resolve(runCoverageGate(dir, "ignore", runtime)));
}

/** Create a statement test whose executable can be replaced without changing source coverage. */
function statementFixture(t: TestContext, prefix: string, statements = 100) {
  const fixture = createFixture(prefix);
  t.after(fixture.cleanup);
  writeSource(fixture.dir, "src");
  writeTest(fixture.dir, "src", "src");
  writePackageJson(fixture.dir, { sources: ["src.ts"], tests: [testPath("src")],
    thresholds: { ...FULL_COVERAGE_THRESHOLDS, statements } });
  return fixture;
}

test("statement report fails closed for missing, malformed and invalid counters", async (t) => {
  const fixture = statementFixture(t, "cg-statement-report-", 0);
  const base = { path: join(fixture.dir, "src.ts"), statementMap: { "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 24 } } }, s: { "0": 1 }, fnMap: {}, f: {}, branchMap: {}, b: {} };
  const reports = [
    "not json", "{}",
    JSON.stringify({ [base.path]: { ...base, statementMap: undefined } }),
    JSON.stringify({ [base.path]: { ...base, s: undefined } }),
    JSON.stringify({ [base.path]: { ...base, s: {} } }),
    JSON.stringify({ [base.path]: { ...base, s: { "1": 1 } } }),
    ...[-1, 0.5, "1"].map((count) => JSON.stringify({ [base.path]: { ...base, s: { "0": count } } })),
    JSON.stringify({ [base.path]: { ...base, statementMap: {}, s: {} } }),
  ];
  for (const report of reports) {
    const command = writeStatementRunner(fixture.dir, report);
    const result = await captureGate(fixture.dir, { statementRunner: { executable: process.execPath, args: [command] } });
    assert.equal(result.code, 1, `corrupt report must fail: ${report}`);
    assert.match(result.stderr, /statement report failure/);
  }
  const extraPath = join(fixture.dir, "unrelated.ts");
  const validCommand = writeStatementRunner(fixture.dir, JSON.stringify({ [base.path]: base, [extraPath]: { ...base, path: extraPath, s: { "0": 0 } } }));
  const valid = await captureGate(fixture.dir, { statementRunner: { executable: process.execPath, args: [validCommand] } });
  assert.equal(valid.code, 0, valid.stderr);
  assert.match(valid.stdout, /statements 1\/1/, "unrelated reports must not enlarge the denominator");
    // Seed stale successful data: the runner writing nothing must not reuse it.
  writeStatementRunner(fixture.dir, JSON.stringify({ [base.path]: base }));
  writeFileSync(join(fixture.dir, "coverage", "statements", "1.json"), JSON.stringify({ [base.path]: base }));
  const command = writeNodeCommand(fixture.dir, "empty-statements", 'process.removeAllListeners("exit"); process.exit(0);');
  const result = await captureGate(fixture.dir, { statementRunner: { executable: process.execPath, args: [command] } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /no statement report was written/);
});

test("statement runner startup, suite and signal failures stop the gate", async (t) => {
  const fixture = statementFixture(t, "cg-statement-runner-");
  const missing = await captureGate(fixture.dir, { statementRunner: { executable: "missing-statement-runner", args: [] } });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /failed to start the statement runner/);
  for (const [source, status, diagnostic] of [
    ["process.exit(7);", 7, /statement runner exited with code 7/u],
    ['process.kill(process.pid, "SIGTERM");', 1, /statement runner was terminated by SIGTERM/u],
  ] as const) {
    const command = writeNodeCommand(fixture.dir, "failed-statements", source);
    const result = await captureGate(fixture.dir, { statementRunner: { executable: process.execPath, args: [command] } });
    assert.equal(result.code, status);
    assert.match(result.stderr, diagnostic);
  }
});

test("statement threshold configuration rejects absent and invalid values", async (t) => {
  const fixture = createFixture("cg-statement-config-");
  t.after(fixture.cleanup);
  for (const statements of [undefined, -1, 101, "100", null]) {
    writePackageJson(fixture.dir, { sources: ["src.ts"], tests: [], thresholds: { statements, lines: 100, branches: 100, functions: 100 } });
    const result = await runGate(fixture.dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /statements threshold must be a number between 0 and 100/);
  }
});


test("statement instrumentation preserves existing Node options", async (t) => {
  const fixture = statementFixture(t, "cg-statement-options-");
  writeFileSync(join(fixture.dir, testPath("src")), `
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { value } from "../src.ts";
assert.equal(value, 42);
assert.ok(process.env.NODE_OPTIONS?.split(" ").includes("--no-warnings"));
// The independent descendant must retain the option as well as instrumentation.
const child = spawnSync(process.execPath, ["-e",
  'if (!process.env.NODE_OPTIONS?.split(" ").includes("--no-warnings")) process.exit(1)'], { encoding: "utf8" });
assert.ifError(child.error);
assert.equal(child.status, 0, child.stderr);
`);
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--no-warnings";
  try {
    const result = await runGate(fixture.dir);
    assert.equal(result.code, 0, result.stderr);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});


test("statement preloads encode reserved filesystem characters for both runner and descendants", async (t) => {
  const fixture = createFixture("cg-esm-#-%-$PM_ADO_SHELL_PROBE-");
  t.after(fixture.cleanup);
  writeRunnableFixture(fixture.dir);
  writeStandardGate(fixture.dir);
  // This module is executed only by an independent child with no --import argv.
  // The runner's explicit preload cannot satisfy its coverage obligation.
  writeSource(fixture.dir, "descendant", "export const childOnly = 73;\n");
  writeFileSync(join(fixture.dir, "test/src.test.ts"), `
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { value } from "../src.ts";
assert.equal(value, 42);
const child = spawnSync(process.execPath, ["--input-type=module", "-e",
  'import { childOnly } from "./descendant.ts"; if (childOnly !== 73) process.exit(1);'], { encoding: "utf8" });
assert.ifError(child.error);
assert.equal(child.status, 0, child.stderr);
writeFileSync("child-pid.json", JSON.stringify(child.pid));
`);
  const savedProbe = process.env.PM_ADO_SHELL_PROBE;
  const savedPercentProbe = process.env["23-"];
  process.env.PM_ADO_SHELL_PROBE = "expanded";
  process.env["23-"] = "expanded"; // cmd.exe expands %23-% inside the encoded URL.
  t.after(() => {
    if (savedProbe === undefined) delete process.env.PM_ADO_SHELL_PROBE;
    else process.env.PM_ADO_SHELL_PROBE = savedProbe;
    if (savedPercentProbe === undefined) delete process.env["23-"];
    else process.env["23-"] = savedPercentProbe;
  });
  // Exercise a real executable with spaces even on hosts whose Node path has none.
  // The apostrophe proves POSIX single-quote escaping, not just spaces.
  const bin = join(fixture.dir, "Program Files's");
  mkdirSync(bin);
  const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
  // Windows file symlinks require privileges that the shell regression must not need.
  if (process.platform === "win32") copyFileSync(process.execPath, node);
  else symlinkSync(process.execPath, node);
  const executable = process.platform === "win32" ? `"${node}"` : `'${node.replaceAll("'", "'\\''")}'`;
  const result = await captureGate(fixture.dir, {
    compiler: { executable: process.execPath, args: [join(NODE_MODULES_BIN, "../typescript/bin/tsc")] },
    statementRunner: { executable, args: [], shell: true },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /thresholds met/u);
  const childPid = JSON.parse(readFileSync(join(fixture.dir, "child-pid.json"), "utf8")) as number;
  const reportDir = join(fixture.dir, "coverage/statements");
  assert.ok(readdirSync(reportDir).includes(`${childPid}.json`), "the independent child must write its own report");
  const report = JSON.parse(readFileSync(join(reportDir, `${childPid}.json`), "utf8")) as Record<string, { s: Record<string, number> }>;
  const childCoverage = report[join(fixture.dir, "descendant.ts")];
  assert.ok(childCoverage, "descendant-only source must be instrumented through NODE_OPTIONS");
  assert.ok(Object.values(childCoverage.s).length > 0);
  assert.ok(Object.values(childCoverage.s).every((count) => count > 0));
});
