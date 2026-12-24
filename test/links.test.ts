/** Offline artifact links through the SDK, registered handlers, and the real host parser. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import * as sdk from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness } from "@unbrained/pm-cli/sdk/testing";
import extension, { AdoClient, AdoResolutionService, LinkRefusal, applyArtifactLinks, observeArtifactPlan, planArtifactLinks,
  type AdoRelation, type AdoTransport, type ArtifactLink, type JsonPatchOperation, type LinkPlan, type LinkReceipt } from "../index.ts";
import { runLinkCommand } from "../links.ts";
import { hasUniqueAzureLink, runResolutionCommand } from "../resolution.ts";
import { authoritativeDigest } from "./helpers/authoritative-digest.ts";
import { applyFixtureRelation } from "./helpers/relation-fixture.ts";
import { fixtureNodeOnlyBin, fixtureTracker, installFixtureExtension, packageRoot } from "./helpers/package-runtime.ts";
import { moveItem, moveService } from "./fixtures/move-service.ts";

const org = "https://dev.azure.com/example";
const projectId = "01234567-89ab-cdef-0123-456789abcdef";
const repositoryId = "fedcba98-7654-3210-fedc-ba9876543210";
const pull: ArtifactLink = { kind: "pull_request", project_id: projectId, repository_id: repositoryId, id: 17 };
const build: ArtifactLink = { kind: "build", id: 41 };
const found: ArtifactLink = { kind: "found_in_build", id: 41 };
const integrated: ArtifactLink = { kind: "integrated_in_build", id: 41 };
const allLinks = [pull, build, found, integrated];
const marker = "sensitive fixture body";
const unrelated: AdoRelation = { rel: "Hyperlink", url: "https://example.invalid/unrelated", attributes: { comment: marker, nested: { value: 3 } } };

/** Reuse the Azure batch transport, adding atomic PATCH via the existing relation helper. */
function service() {
  const f = moveService([moveItem(1)]);
  const item = f.items.get(1)!;
  const patches: JsonPatchOperation[][] = [];
  const reads: string[] = [];
  let outcome: number | "drop-before" | "drop-after" | "bad-rev" | "no-relations" | "readback-fails";
  let wrote = false;
  const request: AdoTransport = async (method, url, body, headers, signal) => {
    assert.ok(signal, "every link request carries a deadline");
    if (method !== "PATCH") {
      reads.push(method);
      if (outcome === "readback-fails" && wrote) throw new Error(marker);
      return f.request(method, url, body, headers);
    }
    assert.equal(headers.Authorization, `Basic ${Buffer.from(`:${f.config.token}`).toString("base64")}`);
    assert.equal(headers["Content-Type"], "application/json-patch+json");
    assert.equal(new URL(url).pathname.split("/_apis/")[1], "wit/workitems/1");
    const operations = JSON.parse(body!) as JsonPatchOperation[];
    patches.push(operations);
    const [guard, ...changes] = operations;
    if (typeof outcome === "number") return { status: outcome, body: marker };
    if (outcome === "drop-before") throw new DOMException(marker, "TimeoutError");
    if (guard?.op !== "test" || guard.path !== "/rev" || guard.value !== item.rev) return { status: 412, body: marker };
    const relations = [...(item.relations ?? [])];
    for (const change of changes) assert.ok(applyFixtureRelation(relations, change));
    item.relations = relations;
    item.rev++;
    wrote = true;
    if (outcome === "drop-after" || outcome === "readback-fails") throw new DOMException(marker, "TimeoutError");
    const reply = structuredClone(item);
    if (outcome === "bad-rev") reply.rev--;
    if (outcome === "no-relations") reply.relations = [];
    return { status: 200, body: JSON.stringify(reply) };
  };
  return { ...f, item, patches, reads, batchRequest: f.request, request, outcome: (value: typeof outcome) => { outcome = value; } };
}

/** Bind caller-owned Azure transport to a real PM SDK and a disposable non-git tracker. */
async function fixture(t: TestContext) {
  const f = service(), tracker = await fixtureTracker(t, "ado-links-");
  installFixtureExtension(tracker.pmRoot);
  const fields = ["ado_id=1", `ado_org_url=${org}`, "ado_project=Example"];
  const { item: { id } } = await tracker.pm.create({ title: "Linkable example", type: "Task", field: fields });
  return { ...f, ...tracker, id, fields,
    plan: (refs: readonly ArtifactLink[] = [build]) => planArtifactLinks(tracker.pm, f.config, f.request, id, refs),
    apply: (plan: unknown, dryRun = false) => applyArtifactLinks(tracker.pm, f.config, f.request, plan, dryRun) };
}

/** Demand a stable refusal with a safe remedy and no service details. */
async function refuses(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LinkRefusal);
    assert.equal(error.code, code);
    assert.doesNotMatch(`${error.message} ${error.remedy} ${JSON.stringify(error)}`, /sensitive fixture body|synthetic-move-token|dev\.azure\.com/u);
    return true;
  });
}

test("links round-trip each kind in one patch, preserve unrelated bytes, and replay from the full relation list", async (t) => {
  const f = await fixture(t);
  f.item.fields["System.TeamProject"] = "eXAMPLE";
  f.item.relations = [{ ...unrelated, url: "vstfs:///Build/Build/41" }, { rel: "ArtifactLink", url: "vstfs:///Git/Commit/opaque" },
    { rel: "ArtifactLink", url: "vstfs:///Build/Build/invalid" }];
  const untouched = JSON.stringify(f.item.relations), before = authoritativeDigest(f.pmRoot);
  const caseVariant = { ...pull, project_id: projectId.toUpperCase(), repository_id: repositoryId.toUpperCase() };
  const initial = await f.plan([...allLinks, caseVariant, build]);
  assert.deepEqual(initial.links, allLinks.map((reference) => ({ reference, action: "add" })));
  assert.equal(f.calls.length, 1);
  assert.equal(f.patches.length, 0);
  assert.equal(initial.rev, 7);
  assert.match(initial.digest, /^[0-9a-f]{64}$/u);
  const result = await f.apply(initial);
  assert.equal(result.rev, 8);
  assert.deepEqual(result.links.map((row) => row.action), ["added", "added", "added", "added"]);
  assert.equal(JSON.stringify(f.item.relations.slice(0, 3)), untouched);
  assert.deepEqual(f.patches, [[{ op: "test", path: "/rev", value: 7 }, ...[
    [`vstfs:///Git/PullRequestId/${projectId}%2F${repositoryId}%2F17`, "Pull Request"],
    ["vstfs:///Build/Build/41", "Build"], ["vstfs:///Build/Build/41", "Found in build"],
    ["vstfs:///Build/Build/41", "Integrated in build"],
  ].map(([url, name]) => ({ op: "add", path: "/relations/-", value: { rel: "ArtifactLink", url, attributes: { name } } }))]]);
  f.item.fields["System.TeamProject"] = "Example";
  const { rows } = await observeArtifactPlan(f.pm, f.config, f.batchRequest, [f.id]);
  assert.deepEqual(rows[0]!.links, [build, found, integrated, pull]);
  f.item.relations = [...Array.from({ length: 11 }, (_, i) => ({ rel: "ArtifactLink", url: `vstfs:///Build/Build/${i + 1}` })), ...f.item.relations];
  const replay = await f.apply(initial);
  assert.deepEqual(replay.links, allLinks.map((reference) => ({ reference, action: "present" })));
  assert.equal(f.patches.length, 1);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
});

test("links report mixed presence by kind and normalize equivalent GUID and digest spellings", async (t) => {
  const f = await fixture(t);
  f.item.relations = [{ rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/${projectId.toUpperCase()}/${repositoryId}/17` },
    { rel: "ArtifactLink", url: "vstfs:///Build/Build/41", attributes: { name: "Found in build" } }];
  const plan = await f.plan(allLinks);
  assert.deepEqual(plan.links.map((row) => row.action), ["present", "add", "present", "add"]);
  plan.digest = plan.digest.toUpperCase();
  plan.scope = plan.scope.toUpperCase();
  Object.assign(plan.links[0]!.reference, { project_id: projectId.toUpperCase() });
  const result = await f.apply(plan);
  assert.deepEqual(result.links.map((row) => row.action), ["present", "added", "present", "added"]);
  assert.equal(f.patches[0]!.length, 3);
  assert.equal(result.digest, plan.digest.toLowerCase());
});

test("links refuse stale plans and Azure test rejection without a second write", async (t) => {
  const f = await fixture(t), plan = await f.plan();
  const relations = f.item.relations;
  f.item.rev++;
  await refuses(f.apply(plan), "revision_conflict");
  assert.equal(f.patches.length, 0);
  f.item.rev = plan.rev - 1;
  f.item.relations = [{ rel: "ArtifactLink", url: "vstfs:///Build/Build/41" }];
  await refuses(f.apply(plan), "revision_conflict");
  f.item.rev = plan.rev;
  f.item.relations = relations;
  for (const status of [412, 409, 403, 302]) {
    const reads = f.calls.length;
    f.outcome(status);
    await refuses(f.apply(plan), status === 412 || status === 409 ? "revision_conflict" : "write_failure");
    assert.equal(f.calls.length - reads, 1);
    assert.deepEqual(f.item.relations, relations);
  }
  assert.equal(f.patches.length, 4);
});

test("links reconcile uncertain writes once and distinguish a lost acknowledgment from a lost write", async (t) => {
  const f = await fixture(t);
  f.item.relations = [{ rel: "ArtifactLink", url: "vstfs:///Build/Build/41" }];
  const plan = await f.plan(allLinks);
  for (const [outcome, code] of [["drop-before", "unknown_outcome"], [408, "unknown_outcome"], [503, "unknown_outcome"],
    ["readback-fails", "unknown_outcome"]] as const) {
    const reads = f.reads.length, attempts = f.patches.length;
    f.outcome(outcome);
    await refuses(f.apply(plan), code);
    assert.equal(f.patches.length - attempts, 1);
    assert.equal(f.reads.length - reads, 2);
    f.item.rev = plan.rev;
    f.item.relations = [];
  }
  for (const outcome of ["drop-after", "bad-rev", "no-relations"] as const) {
    const reads = f.calls.length, attempts = f.patches.length;
    f.outcome(outcome);
    const receipt = await f.apply(plan);
    assert.equal(receipt.rev, 8);
    assert.deepEqual(receipt.links.map((row) => row.action), allLinks.map(() => "present"));
    assert.equal(f.patches.length - attempts, 1);
    assert.equal(f.calls.length - reads, 2);
    f.item.rev = plan.rev;
    f.item.relations = [];
  }
});

test("links refuse modified artifacts, URL injection, invalid coordinates and excessive references before requests", async (t) => {
  const f = await fixture(t), plan = await f.plan();
  const altered = { ...plan, links: [{ reference: { ...build, id: 42 }, action: "add" }] };
  const withSameDigest = [altered, { ...plan, rev: 8 }, { ...plan, pm_id: "other" }, { ...plan, digest: marker }];
  const repeat = { ...plan, links: [...plan.links, ...plan.links] };
  const falseAction = { ...plan, links: [{ reference: build, action: "something else" }] };
  const nested = JSON.parse(`${"[".repeat(5_000)}${"]".repeat(5_000)}`) as unknown;
  const patchInputs = [null, { ...plan, schema: "bad" }, { ...plan, pm_id: 1 }, { ...plan, ado_id: "1" },
    { ...plan, rev: 0 }, { ...plan, scope: 0 }, { ...plan, digest: 0 }, { ...plan, links: {} },
    { ...plan, links: Array(21).fill(plan.links[0]) }, { ...plan, links: [null] }, repeat, falseAction, ...withSameDigest,
    { ...plan, extra: nested }, { ...plan, links: [{ ...plan.links[0], extra: nested }] }];
  for (const input of patchInputs) await refuses(f.apply(input), "invalid_plan");
  for (const input of [null, [], Array(21).fill(build), [null], [{ ...build, id: "41" }], [{ ...build, id: 2147483648 }],
    [{ ...build, kind: ["build"] }], [{ ...build, kind: "other" }], [{ ...build, url: org }], [{ ...pull, url: org }],
    [{ ...pull, project_id: 1 }], [{ ...pull, repository_id: 1 }], [{ ...pull, project_id: "not-a-guid" }]]) {
    await refuses(f.plan(input as ArtifactLink[]), "invalid_plan");
  }
  assert.equal(f.calls.length, 1);
  assert.equal(f.patches.length, 0);
  const max = await f.plan(Array.from({ length: 20 }, (_, i) => ({ kind: "build", id: i + 1 })));
  assert.equal(max.links.length, 20);
});

test("links bind current local identity, organization, project and witnessed revision", async (t) => {
  const f = await fixture(t), plan = await f.plan();
  const resolution = new AdoResolutionService(f.pmRoot, "fixture-agent", f.pm, new AdoClient(f.config, f.batchRequest), f.config, sdk);
  assert.equal((await resolution.plan(f.id)).remote.revision, plan.rev);
  for (const changes of [{ orgUrl: "https://dev.azure.com/other" }, { project: "Other" }, { token: "rotated" }]) {
    await refuses(applyArtifactLinks(f.pm, { ...f.config, ...changes }, f.request, plan), "scope");
  }
  await refuses(planArtifactLinks(f.pm, { ...f.config, orgUrl: "https://user:password@example.invalid" }, f.request, f.id, [build]), "configuration");
  await refuses(planArtifactLinks(f.pm, { ...f.config, orgUrl: "not a URL" }, f.request, f.id, [build]), "configuration");
  await refuses(planArtifactLinks(f.pm, f.config, async () => { throw new Error(marker); }, f.id, [build]), "read_failure");
  await refuses(planArtifactLinks(f.pm, f.config, f.request, "absent", [build]), "scope");
  await f.pm.update(f.id, { field: ["ado_project=Foreign"] });
  await refuses(f.apply(plan), "scope");
  await f.pm.update(f.id, { unset: ["ado_project"] });
  await refuses(f.apply(plan), "scope");
  await f.pm.update(f.id, { field: ["ado_project=Example"] });
  await f.pm.update(f.id, { unset: ["ado_id"] });
  await assert.rejects(resolution.plan(f.id), { code: "scope" });
  await f.pm.update(f.id, { field: ["ado_id=0"] });
  await assert.rejects(resolution.plan(f.id), { code: "scope" });
  await f.pm.update(f.id, { field: ["ado_id=2"] });
  await refuses(f.apply(plan), "scope");
  await f.pm.update(f.id, { field: ["ado_id=1", "ado_rev=8"] });
  await refuses(f.plan(), "read_failure");
  await assert.rejects(resolution.plan(f.id), { code: "stale_remote" });
  await f.pm.update(f.id, { field: ["ado_rev=7"] });
  f.item.fields["System.TeamProject"] = "Foreign";
  await refuses(f.apply(plan), "read_failure");
  f.item.fields["System.TeamProject"] = null;
  await refuses(f.plan(), "read_failure");
  f.item.fields["System.TeamProject"] = "Example";
  f.item.rev = 0;
  await refuses(f.plan(), "read_failure");
  f.item.rev = 7;
  f.item.relations = {} as AdoRelation[];
  await refuses(f.plan(), "read_failure");
  f.transformBatch((rows) => [{ ...rows[0], id: 2 }]);
  await refuses(f.plan(), "read_failure");
  f.transformBatch((rows) => [rows[0], rows[0]]);
  await refuses(f.plan(), "read_failure");
  f.transformBatch(() => []);
  await refuses(f.plan(), "read_failure");
  f.transformBatch((rows) => rows);
  f.item.relations = [];
  await f.pm.create({ title: "Same number elsewhere", type: "Task", field: ["ado_id=1", "ado_org_url=https://dev.azure.com/other", "ado_project=Example"] });
  assert.equal((await f.plan()).ado_id, 1);
  assert.equal((await resolution.plan(f.id)).remote.revision, 7);
  const unknown = await f.pm.create({ title: "Unknown organization", type: "Task", field: ["ado_id=1", "ado_project=Example"] });
  await refuses(f.plan(), "scope");
  const local = { ado_id: 1, ado_org_url: org } as unknown as sdk.ItemMetadata;
  for (const [stored, unique] of [[undefined, false], [null, false], [" ", false], ["example", false],
    ["https://DEV.azure.com/Example/", false], ["https://example.visualstudio.com", false],
    ["https://Example.visualstudio.com/DefaultCollection/", false], ["https://dev.azure.com/other", true],
    ["https://other.visualstudio.com", true]] as const) {
    const row = { ado_id: 1, ado_org_url: stored } as unknown as sdk.ItemMetadata;
    assert.equal(hasUniqueAzureLink([local, row], local), unique, String(stored));
  }
  await f.pm.update(unknown.item.id, { unset: ["ado_id"] });
  const duplicate = await f.pm.create({ title: "Foreign duplicate", type: "Task", field: [...f.fields.slice(0, 2), "ado_project=Foreign"] });
  assert.equal(duplicate.item.ado_id, 1);
  await assert.rejects(resolution.plan(f.id), { code: "scope" });
  await refuses(f.apply(plan), "scope");
  assert.equal(f.patches.length, 0);
});

test("links verify the project lookup ID, bound responses and honor the host harness contract", async (t) => {
  const f = await fixture(t);
  f.item.relations = undefined;
  f.item.fields["System.TeamProject"] = "EXAMPLE";
  const workItemProjectId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  await f.pm.update(f.id, { field: [`ado_project=${workItemProjectId}`] });
  const config = { ...f.config, project: workItemProjectId.toUpperCase() };
  const endpoint = `projects/${workItemProjectId}`;
  f.overrides.set(endpoint, { status: 200, body: JSON.stringify({ id: repositoryId, name: "Example" }) });
  await refuses(planArtifactLinks(f.pm, config, f.request, f.id, [pull]), "read_failure");
  f.overrides.set(endpoint, { status: 200, body: JSON.stringify({ id: workItemProjectId.toUpperCase(), name: "Example" }) });
  const oversized = " ".repeat(1_048_577);
  f.overrides.set("workitemsbatch", { status: 200, body: JSON.stringify({ value: [f.item] }) + oversized });
  await refuses(planArtifactLinks(f.pm, config, f.request, f.id, [pull]), "read_failure");
  f.overrides.delete("workitemsbatch");
  let brokenCancel = false;
  let streamTooLarge = false, cancelled = false;
  t.mock.method(globalThis, "fetch", async (url: string, opt: RequestInit) => {
    assert.equal(opt.redirect, "error");
    assert.ok(opt.signal);
    if (streamTooLarge && opt.method === "POST") {
      let chunks = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (chunks++ === 0) controller.enqueue(new Uint8Array(1_048_577));
          else if (chunks === 2) controller.enqueue(Uint8Array.of(32));
          else controller.close();
        },
        cancel() { cancelled = true; },
      }));
    }
    const { status, body } = await f.request(opt.method!, url, opt.body as string | undefined, opt.headers as Record<string, string>, opt.signal!);
    if (brokenCancel && opt.method === "PATCH") return new Response(new ReadableStream({ cancel() { throw new Error(marker); } }), { status });
    return new Response(body, { status });
  });
  const harness = await createExtensionTestHarness(extension, { name: "pm-ado", capabilities: ["commands", "schema", "preflight"] });
  harness.assertCommandContract({ name: "ado link-plan", arguments: ["pm-id"], flags: ["--refs"] });
  harness.assertCommandContract({ name: "ado link-apply", flags: ["--artifact", "--dry-run"] });
  const file = join(f.root, "plan.json");
  const invoke = async (mode: "plan" | "apply", options: Record<string, unknown>, bind = true) => {
    const previous = process.env;
    process.env = { ...previous, ADO_ORG_URL: org, ADO_PROJECT: config.project, ADO_TOKEN: config.token };
    try {
      return (await harness.runCommand({ command: `ado link-${mode}`, args: mode === "plan" ? [f.id] : [],
        options, pmRoot: bind ? f.pmRoot : undefined })).result;
    } finally { process.env = previous; }
  };
  const refs = JSON.stringify([pull]);
  assert.deepEqual(await invoke("plan", { refs }, false), { ok: false, code: "configuration", exit_code: 2,
    remedy: new LinkRefusal("configuration").remedy });
  assert.equal((await invoke("apply", {}) as { code: string }).code, "invalid_plan");
  assert.equal((await invoke("plan", { refs: refs + oversized }) as { code: string }).code, "invalid_plan");
  streamTooLarge = true;
  assert.equal((await invoke("plan", { refs }) as { code: string }).code, "read_failure");
  assert.equal(cancelled, true);
  streamTooLarge = false;
  const planned = await invoke("plan", { refs }) as LinkPlan;
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.links, [{ reference: pull, action: "add" }]);
  writeFileSync(file, JSON.stringify({ ...planned, rev: 123 }));
  assert.equal((await invoke("apply", { artifact: file }) as { code: string }).code, "invalid_plan");
  writeFileSync(file, JSON.stringify(planned) + oversized);
  assert.equal((await invoke("apply", { artifact: file }) as { code: string }).code, "invalid_plan");
  writeFileSync(file, JSON.stringify(planned));
  const dry = await invoke("apply", { artifact: file, dryRun: true }) as LinkReceipt;
  assert.equal(dry.links[0]?.action, "add");
  assert.equal(f.patches.length, 0);
  f.outcome(412);
  assert.equal((await invoke("apply", { artifact: file }) as { code: string }).code, "revision_conflict");
  brokenCancel = true;
  assert.equal((await invoke("apply", { artifact: file }) as { code: string }).code, "revision_conflict");
  assert.equal(f.patches.length, 2);
  f.outcome(204);
  const response = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  assert.equal((await invoke("plan", { refs }) as { code: string }).code, "read_failure");
  response.mock.restore();
  assert.equal((await runLinkCommand({ sdk: undefined } as Parameters<typeof runLinkCommand>[0], "plan") as { code: string }).code, "configuration");
  assert.equal((await runResolutionCommand({ sdk: undefined } as Parameters<typeof runResolutionCommand>[0], "plan")).ok, false);
});

test("links real command parser plans, applies and replays unchanged files in a non-git tracker", async (t) => {
  const f = await fixture(t);
  const data = join(f.root, "azure-fixture.json"), preload = join(f.root, "azure-fixture.mjs"), file = join(f.root, "plan.json");
  writeFileSync(data, JSON.stringify(f.item));
  const relationHelper = pathToFileURL(join(packageRoot, "test/helpers/relation-fixture.ts")).href;
  writeFileSync(preload, `
    import assert from "node:assert/strict";
    import {readFileSync, writeFileSync} from "node:fs";
    import {applyFixtureRelation} from ${JSON.stringify(relationHelper)};
    globalThis.fetch = async (url, options) => {
      assert.equal(new URL(url).origin, "https://dev.azure.com");
      assert.equal(options.redirect, "error");
      const file = ${JSON.stringify(data)};
      const item = JSON.parse(readFileSync(file, "utf8"));
      const input = JSON.parse(options.body);
      if (options.method === "POST") {
        assert.deepEqual(input, { ids: [1], $expand: "relations", errorPolicy: "omit" });
        return Response.json({value: [item]});
      }
      assert.equal(options.method, "PATCH");
      assert.deepEqual(input.shift(), {op: "test", path: "/rev", value: item.rev});
      for (const op of input) assert.ok(applyFixtureRelation(item.relations, op));
      item.rev++;
      writeFileSync(file, JSON.stringify(item));
      return Response.json(item);
    };
  `);
  const home = join(f.root, "home");
  mkdirSync(home);
  const run = (args: string[]) => promisify(execFile)(process.execPath, ["--import", preload,
    join(packageRoot, "node_modules/@unbrained/pm-cli/dist/cli.js"), "--pm-path", f.pmRoot, "ado", ...args], {
    cwd: f.root, env: { HOME: home, PATH: bin, ADO_ORG_URL: org, ADO_PROJECT: f.config.project, ADO_TOKEN: f.config.token,
      PM_NO_UPDATE_CHECK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
  });
  const bin = fixtureNodeOnlyBin(f.root);
  const before = authoritativeDigest(f.pmRoot);
  const { stdout } = await run(["link-plan", f.id, "--refs", JSON.stringify([build]), "--json"]);
  const plan = JSON.parse(stdout) as LinkPlan;
  assert.equal(plan.pm_id, f.id);
  assert.deepEqual(plan.links, [{ reference: build, action: "add" }]);
  writeFileSync(file, stdout);
  const args = ["link-apply", "--artifact", file];
  const dry = await run([...args, "--dry-run", "--json"]);
  assert.equal((JSON.parse(dry.stdout) as LinkReceipt).links[0]?.action, "add");
  assert.equal(JSON.parse(readFileSync(data, "utf8")).rev, 7);
  const applied = await run([...args, "--json"]);
  assert.equal((JSON.parse(applied.stdout) as LinkReceipt).links[0]?.action, "added");
  const repeated = await run([...args, "--output-format", "toon"]);
  assert.match(repeated.stdout, /present/u);
  assert.equal(JSON.parse(readFileSync(data, "utf8")).rev, 8);
  assert.equal(existsSync(join(f.root, ".git")), false);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
});
