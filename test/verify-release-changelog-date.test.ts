/** Verify this repository's launcher without duplicating the pm-ops suite. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PmClient } from "@unbrained/pm-cli/sdk";
import { main as sharedMain, verify as sharedVerify } from "pm-ops/release-changelog-date";
import { main, verify } from "../scripts/verify-release-changelog-date.ts";
import { fixtureDirectory } from "./helpers/package-runtime.ts";

const root = resolve(import.meta.dirname, "..");
const today = new Date().toISOString().slice(0, 10);

test("the launcher re-exports the shared verify and main", () => {
  assert.equal(verify, sharedVerify);
  assert.equal(main, sharedMain);
});

test("the launcher passes on this checkout as-is", () => {
  const { failures } = verify(root, today);
  assert.deepEqual(failures, [], failures.join("\n"));
  const output = execFileSync(process.execPath, ["scripts/verify-release-changelog-date.ts"], { cwd: root, encoding: "utf8" });
  assert.match(output, /^ok - the flag changes the heading:/m);
});

test("the launcher accepts changelog hooks pinned by release preparation", async (t) => {
  const { root: fixture, cleanup } = fixtureDirectory("pm-ado-pinned-changelog-");
  t.after(cleanup);
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const day = "2026-01-03";
  const dateFromVersion = /(?<=\s)--date-from-version(?=\s|$)/gu;
  const hooks = Object.entries(scripts).filter(([, command]) =>
    /(?:^|[\s/])pm-changelog(?=\s|$)/u.test(command) && command.search(dateFromVersion) !== -1
  );
  assert.ok(hooks.length > 0, "expected at least one version-dated changelog generator hook");
  const pinned = Object.fromEntries(hooks.map(([name, command]) => {
    // Daily Release's Prepare npm changelog hooks step applies this replacement:
    // https://github.com/unbraind/pm-ops/blob/v2026.12.10/.github/workflows/daily-release.yml#L781-L795
    // https://github.com/unbraind/pm-ops/blob/v2026.12.10/release-changelog-options.ts#L1990-L1992
    const rewritten = command.replace(dateFromVersion, "--date-fallback " + day);
    assert.ok(rewritten.includes("--date-fallback " + day), `${name} must pin the release date`);
    assert.notEqual(rewritten, command, `${name} must be rewritten`);
    return [name, rewritten];
  }));
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ version: "2026.1.2", scripts: pinned }, null, 2));
  symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"), "junction");

  // verify spawns git itself, so cleaning only the fixture setup is not enough.
  const inherited = Object.entries(process.env).filter(([key]) => /^(?:GIT|PM)_/i.test(key));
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
    const { failures } = verify(fixture, today);
    assert.deepEqual(failures, [], failures.join("\n"));
  } finally {
    for (const key of Object.keys(isolated)) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(inherited));
  }
});
