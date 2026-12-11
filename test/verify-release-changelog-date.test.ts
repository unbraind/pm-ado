/** Verify this repository's launcher without duplicating the pm-ops suite. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { invocationsIn, main as sharedMain, verify as sharedVerify } from "pm-ops/release-changelog-date";
import { main, verify } from "../scripts/verify-release-changelog-date.ts";
import { fixtureDirectory } from "./helpers/package-runtime.ts";

const root = resolve(import.meta.dirname, "..");
const today = new Date().toISOString().slice(0, 10);
const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
const dateFromVersion = /(?<=\s)--date-from-version(?=\s|$)/gu;
const pinnedDate = /(?<=\s)--date-fallback[ \t]+\d{4}-\d{2}-\d{2}(?=\s|$)/u;

/** Select direct date-bearing generator hooks, preserving every existing pin. */
function pinChangelogHooks(scripts: Record<string, string>, day: string): Record<string, string> {
  const pinned = new Map<string, string>();
  for (const [name, command] of Object.entries(scripts)) {
    if (!/(?:^|[\s/])pm-changelog(?:\.ts)?(?=\s|$)/u.test(command)) continue;
    const versionDated = command.search(dateFromVersion) !== -1;
    if (!versionDated && !pinnedDate.test(command)) continue;
    const rewritten = versionDated ? command.replace(dateFromVersion, "--date-fallback " + day) : command;
    assert.match(rewritten, pinnedDate, `${name} must pin the release date`);
    if (versionDated) {
      assert.notEqual(rewritten, command, `${name} must be rewritten`);
      assert.doesNotMatch(rewritten, dateFromVersion, `${name} must no longer derive the date from the version`);
    }
    pinned.set(name, rewritten);
  }
  assert.ok(pinned.size > 0, "expected at least one dated changelog generator hook");
  return Object.fromEntries(pinned);
}

test("the launcher re-exports the shared verify and main", () => {
  assert.equal(verify, sharedVerify);
  assert.equal(main, sharedMain);
});

test("the launcher can be imported from Node stdin without running", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-"], {
    cwd: root,
    encoding: "utf8",
    input: 'import { verify } from "./scripts/verify-release-changelog-date.ts"; if (typeof verify !== "function") process.exit(1);',
  });
  assert.equal(output, "");
});

test("the launcher passes on this checkout as-is", () => {
  const { failures } = verify(root, today);
  assert.deepEqual(failures, [], failures.join("\n"));
  const output = execFileSync(process.execPath, ["scripts/verify-release-changelog-date.ts"], { cwd: root, encoding: "utf8" });
  assert.match(output, /^ok - the flag changes the heading:/m);
});

/** Verify every selected hook in a Git-isolated tracker with one delivered item. */
async function assertPinnedFixture(t: TestContext, pinned: Record<string, string>): Promise<void> {
  const { root: fixture, cleanup } = fixtureDirectory("pm-ado-pinned-changelog-");
  t.after(cleanup);
  const manifest = JSON.stringify({ version: "2026.1.2", scripts: pinned }, null, 2);
  writeFileSync(join(fixture, "package.json"), manifest);
  symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"), "junction");

  // verify spawns git itself, so cleaning only the fixture setup is not enough.
  // The coverage gate's statement pass preloads a counter module through NODE_OPTIONS in every child process and
  // that module reads PM_ADO_STATEMENT_*. Removing those would make each spawned generator exit at startup.
  const inherited = Object.entries(process.env).filter(
    ([key]) => /^(?:GIT|PM)_/i.test(key) && !/^PM_ADO_STATEMENT_/i.test(key),
  );
  const isolated = {
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
  };
  try {
    for (const [key] of inherited) delete process.env[key];
    Object.assign(process.env, isolated);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fixture });
    const pm = new PmClient({ cwd: fixture, pmRoot: join(fixture, ".agents/pm"), author: "fixture", noExtensions: true });
    await pm.run("init", { prefix: "fixture" });
    // The verifier's own generator probe requires a nonempty pending release.
    await pm.create({
      type: "Chore", title: "Delivered fixture change", status: "closed",
      closeReason: "Fixture change delivered", author: "fixture",
    });
    execFileSync("git", ["add", "package.json"], { cwd: fixture });
    const { failures, notes } = verify(fixture, today);
    assert.deepEqual(failures, [], failures.join("\n"));
    const invocations = invocationsIn({ file: "package.json", text: manifest });
    assert.deepEqual(new Set(invocations.map(({ script }) => script)), new Set(Object.keys(pinned)));
    assert.ok(
      notes.some(note => note.startsWith(`ok - package.json: ${invocations.length} generator invocation(s),`)),
      "verify must report every selected generator invocation",
    );
  } finally {
    for (const key of Object.keys(isolated)) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(inherited));
  }
}

test("the launcher accepts pinned changelog hooks from the checked-in manifest", async (t) => {
  await assertPinnedFixture(t, pinChangelogHooks(scripts, "2026-01-04"));
});

test("the launcher accepts pinned changelog hooks from the release-prepared manifest", async (t) => {
  const releaseDay = "2026-01-03";
  const fixtureDay = "2026-01-04";
  // This caller takes Daily Release's default hooks. Model the preparation
  // script's date-word replacement for those direct commands, in memory only.
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/.github/workflows/daily-release.yml#L61-L75
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/.github/workflows/daily-release.yml#L781-L795
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/scripts/prepare-release-changelog.ts#L19-L24
  // https://github.com/unbraind/pm-ops/blob/v2026.12.10/release-changelog-options.ts#L1990-L1992
  const prepared = { ...scripts };
  for (const name of ["changelog:full", "changelog:check", "release:notes"]) {
    prepared[name] = prepared[name].replace(
      /(?<=\s)--date-(?:from-version|fallback[ \t]+\d{4}-\d{2}-\d{2})(?=\s|$)/gu,
      "--date-fallback " + releaseDay,
    );
  }
  const releasePinned = Object.entries(prepared).filter(([, command]) => command.includes("--date-fallback " + releaseDay));
  assert.ok(releasePinned.length > 0, "release preparation must produce at least one pinned hook");
  const pinned = pinChangelogHooks(prepared, fixtureDay);
  assert.deepEqual(Object.keys(pinned), Object.keys(pinChangelogHooks(scripts, fixtureDay)),
    "release preparation must not drop any dated hook");
  for (const [name, command] of releasePinned) {
    assert.equal(pinned[name], command, `${name} must retain the workflow's pinned day`);
  }
  await assertPinnedFixture(t, pinned);
});
