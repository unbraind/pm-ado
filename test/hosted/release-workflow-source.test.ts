/** Compare this package's release caller with the live, immutable workflow during attestation. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { report, verify } from "pm-ops/attestation";
import { inspectReleaseCaller, isPmOpsOffline } from "pm-ops/release-caller";
import { parse } from "yaml";
import { assertReleaseCallerPermissions, approvedReleaseRefs, caller, callerSource, releaseCallerPolicy } from "../helpers/release-caller.ts";
import { fetchPinnedWorkflowSource } from "../helpers/pinned-workflow-source.ts";

/** Resolve the exact canonical Git tag, peeling an annotated tag to its target. */
function readLiveGitTag(tag: string): Record<string, string> {
  const ref = `refs/tags/${tag}`;
  const peeled = `${ref}^{}`;
  const output = execFileSync("git", [
    "ls-remote", "--exit-code", "https://github.com/unbraind/pm-ops.git", ref, peeled,
  ], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  const refs = new Map(output.trimEnd().split("\n").map(line => {
    const [sha, name] = line.split("\t");
    return [name, sha];
  }));
  const sha = refs.get(peeled) ?? refs.get(ref);
  assert.ok(sha && /^[a-f0-9]{40}$/u.test(sha), "Canonical Git tag did not resolve to a full SHA");
  return { [tag]: sha };
}

test("this repository's own workflows pass the gate with a live canonical pin", () => {
  const snapshot = releaseCallerPolicy();
  assert.notEqual(snapshot.status, "refused", snapshot.errors.join("\n"));
  const result = verify(resolve(import.meta.dirname, "../.."));
  const diagnostics = [...result.notes, ...result.failures].join("\n");
  assert.deepEqual(result.failures, [], diagnostics);
  const ref = caller.jobs.release.uses;
  const verifiedPrefix = `ok - .github/workflows/release.yml: canonical release delegation to ${ref};`;
  const deferredPrefix = `unverified-offline - .github/workflows/release.yml: SHA provenance for ${ref} is not verified;`;
  const verified = result.recognition.kind === "recognized" &&
    result.notes.some(note => note.startsWith(verifiedPrefix));
  const deferred = result.recognition.kind === "unverified-offline" &&
    result.notes.some(note => note.startsWith(deferredPrefix));
  assert.ok(verified || deferred, diagnostics);

  // A recognized delegation absent from the snapshot already proves a live
  // tag lookup. Otherwise obtain live evidence from the canonical Git remote.
  if (deferred || snapshot.status === "verified") {
    assert.ok(!isPmOpsOffline(), "Hosted attestation requires a live canonical release tag lookup");
    let live = false;
    const pin = inspectReleaseCaller(callerSource, tag => {
      const tags = readLiveGitTag(tag);
      live = true;
      return tags;
    });
    assert.ok(live, "Cannot read the live canonical release tag from Git");
    assert.equal(pin.status, "verified", pin.errors.join("\n"));
  }

  const lines: string[] = [];
  let exitCode = 0;
  const notes = result.notes.map(note => note.startsWith(deferredPrefix)
    ? `${verifiedPrefix} live Git tag matched the pinned SHA`
    : note);
  report({ failures: result.failures, notes }, line => lines.push(line), code => { exitCode = code; });
  console.log(lines.join("\n"));
  assert.equal(exitCode, 0, lines.join("\n"));
  assert.ok(lines.some(line => line.includes("every publish invocation is attested")));
});

// The tests below check this package's own caller: the pin, the permissions it
// grants, the inputs it selects and the package scripts those inputs name. The
// pinned workflow's own steps, job conditions and shell lines are tested by
// pm-ops itself against its source; asserting them here again only breaks on
// every internal refactor of a correctly pinned workflow.

test("the caller workflow stores no npm token anywhere", () => {
  assert.doesNotMatch(callerSource, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\.NPM/u);
});

test("the caller grants only job-scoped release rights, including id-token: write", () => {
  // Parsed YAML, so a comment reading "id-token: write" cannot satisfy the check.
  assertReleaseCallerPermissions();
  assert.equal(caller.jobs.release.permissions["id-token"], "write");
});

test("the caller enables release only for approved main or tag continuation", () => {
  assert.equal(caller.jobs.release.with['release-enabled'], approvedReleaseRefs);
});

test("every changelog input the caller selects names a package script that keeps empty releases", async () => {
  const { inputs } = (await canonicalRelease()).on.workflow_call;
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  for (const input of ["changelog-script", "changelog-check-script", "notes-script"]) {
    const script = String(caller.jobs.release.with[input] ?? inputs[input]?.default ?? "");
    assert.ok(scripts[script], `${input} must select a script in package.json; got ${JSON.stringify(script)}`);
    assert.match(scripts[script]!, /(?:^|\s)--include-empty(?=\s|$)/u, script);
  }
});

/** Named Actions steps as they execute after YAML block scalar decoding. */
interface ReleaseStep {
  name?: string;
  run?: string;
}

/** A job either runs its own steps or calls another workflow. */
interface ReleaseJob {
  steps?: ReleaseStep[];
  uses?: string;
}

/** Reusable workflow fields consumed by the caller contract tests. */
interface CanonicalRelease {
  source: string;
  on: { workflow_call: { inputs: Record<string, { default: string | boolean }> } };
  jobs: Record<string, ReleaseJob>;
}

let pinnedRelease: Promise<CanonicalRelease> | undefined;

/** Audit the pinned source without keeping another copy of the release workflow. */
function canonicalRelease(): Promise<CanonicalRelease> {
  return pinnedRelease ??= (async () => {
    // The attestation audit verifies the tag against its canonical commit.
    // Check the structure before fetching public, credential-free raw source.
    const result = releaseCallerPolicy();
    assert.notEqual(result.status, "refused", result.errors.join("\n"));
    const source = await pinnedWorkflow("daily-release.yml");
    return { ...(parse(source) as Omit<CanonicalRelease, "source">), source };
  })();
}

/** Read a workflow of pm-ops at the commit that the release caller pins. */
function pinnedWorkflow(file: string): Promise<string> {
  const sha = caller.jobs.release.uses.split("@")[1];
  return fetchPinnedWorkflowSource(`https://raw.githubusercontent.com/unbraind/pm-ops/${sha}/.github/workflows/${file}`);
}

/**
 * Collect the steps of every job, and those of the workflows that a job calls. A called workflow must lie next to the
 * pinned one, so that the pin covers it as well.
 */
async function everyStep(
  jobs: Record<string, ReleaseJob>, read: (file: string) => Promise<string> = pinnedWorkflow,
  chain: readonly string[] = ["daily-release.yml"], seen = new Set<string>(),
): Promise<{ job: string; step: ReleaseStep }[]> {
  const found: { job: string; step: ReleaseStep }[] = [];
  for (const [job, { steps, uses }] of Object.entries(jobs)) {
    if (steps) {
      found.push(...steps.map(step => ({ job, step })));
      continue;
    }
    const file = /^\.\/\.github\/workflows\/([\w-]+\.ya?ml)$/u.exec(uses ?? "")?.[1];
    assert.ok(file, `${job} has no steps and calls no workflow of the pinned commit: ${uses}`);
    assert.ok(!chain.includes(file), `GitHub refuses a workflow that calls itself: ${[...chain, file].join(" -> ")}`);
    if (seen.has(file)) continue;
    seen.add(file);
    const called = parse(await read(file)) as { jobs: Record<string, ReleaseJob> };
    found.push(...(await everyStep(called.jobs, read, [...chain, file], seen)).map(({ job: inner, step }) => ({ job: `${file}: ${inner}`, step })));
  }
  return found;
}

/** Require one named shell step within the job that owns its authority. */
function releaseStep(job: ReleaseJob, name: string): ReleaseStep & { run: string } {
  const matches = (job.steps ?? []).filter(step => step.name === name);
  assert.equal(matches.length, 1, name);
  const step = matches[0]!;
  assert.equal(typeof step.run, "string", name);
  return { ...step, run: step.run! };
}

/** Ignore whole-line comments and join continuation lines in executable scripts. */
function executable(source: string): string {
  return source.replace(/^[ \t]*#[^\r\n]*$/gm, "").replace(/\\\r?\n[ \t]*/g, " ");
}

// The remaining protections are not asserted by pm-ops's own tests, so this
// package keeps a behaviour-level check against the pinned source: it names
// the effect (a public, attested publish; no context interpolation in a shell;
// notes produced through the package scripts) rather than the workflow's lines.

test("every npm publish in the pinned workflow is public and attested", async () => {
  const { jobs } = await canonicalRelease();
  const lines = (await everyStep(jobs))
    .flatMap(({ step }) => executable(step.run ?? "").split("\n"))
    .filter(line => /^\s*npm publish(?:\s|$)/u.test(line));
  assert.ok(lines.length > 0, "the pinned workflow must publish with npm");
  for (const line of lines) {
    assert.match(line, /(?:^|\s)--provenance(?:\s|$)/u, line);
    assert.match(line, /(?:^|\s)--access public(?:\s|$)/u, line);
  }
});

test("no run script in any pinned job interpolates workflow context", async () => {
  const { jobs } = await canonicalRelease();
  for (const { job, step } of await everyStep(jobs)) {
    assert.doesNotMatch(executable(step.run ?? ""), /\$\{\{/u, job + ": " + step.name);
  }
});

test("the steps of a called workflow are checked as well", async () => {
  const files: Record<string, string> = {
    "inner.yml": "jobs:\n  build:\n    steps:\n      - { name: inner, run: npm publish }\n",
    "loop.yml": "jobs:\n  again:\n    uses: ./.github/workflows/back.yml\n",
    "back.yml": "jobs:\n  again:\n    uses: ./.github/workflows/loop.yml\n",
  };
  const read = async (file: string) => files[file]!;
  const steps = await everyStep({ own: { steps: [{ name: "own" }] }, first: { uses: "./.github/workflows/inner.yml" }, second: { uses: "./.github/workflows/inner.yml" } }, read);
  assert.deepEqual(steps.map(({ job, step }) => [job, step.name, step.run]), [["own", "own", undefined], ["inner.yml: build", "inner", "npm publish"]]);
  for (const uses of [undefined, "elsewhere/repository/.github/workflows/inner.yml@main", "./.github/workflows/../../inner.yml"]) {
    await assert.rejects(() => everyStep({ job: uses === undefined ? {} : { uses } }, read), /calls no workflow of the pinned commit/u);
  }
  await assert.rejects(() => everyStep({ job: { uses: "./.github/workflows/loop.yml" } }, read), /calls itself: daily-release\.yml -> loop\.yml -> back\.yml -> loop\.yml/u);
  await assert.rejects(() => everyStep({ job: { uses: "./.github/workflows/daily-release.yml" } }, read), /calls itself/u);
});

test("the pinned workflow produces release notes only through the package scripts", async () => {
  const { jobs } = await canonicalRelease();
  const step = executable(releaseStep(jobs.prepare, "Generate changelog and release notes").run);
  assert.doesNotMatch(step, /\bpm-changelog\b/u);
  for (const variable of ["CHANGELOG_SCRIPT", "CHANGELOG_CHECK_SCRIPT", "NOTES_SCRIPT"]) {
    assert.match(step, new RegExp(`npm run(?: --silent)? "\\$${variable}"`, "u"), variable);
  }
  assert.match(step, /\[\[ -s "\$RUNNER_TEMP\/RELEASE_NOTES\.md" \]\]/u);
});
