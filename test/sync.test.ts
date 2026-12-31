import { authoritativeDigest } from "./helpers/authoritative-digest.ts";
import { testDepth } from "./support/depth.ts";
import { fixtureTestTimeoutMs, relocateNodePreloads } from "./helpers/process-fixture.ts";
import { applyFixtureRelation } from "./helpers/relation-fixture.ts";
import { listenOnLoopback, closeServer, readRequestBody } from "./helpers/http-fixture.ts";
import { fixtureNodeOnlyBin, isolatedPackage } from "./helpers/package-runtime.ts";
/** Real host commands against a local Azure REST subset and disposable SDK trackers. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, fork } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import type * as Package from "../index.ts";
import type * as Sync from "../sync.ts";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import * as runtimeSdk from "@unbrained/pm-cli/sdk";
import { PmClient, createExtensionCommandSdk, runWithActiveExtensions, resolveRuntimeStatusRegistry, readSettings } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness, decodeToon } from "@unbrained/pm-cli/sdk/testing";
import extension, { AdoClient, CommandError, EXIT_CODE, AdoResolutionService, ResolutionRefusal, RevisionConflict, resolutionDigest, resolutionFields, observeTriage, STATE_MAP, type TriageReport, type ResolutionPlan, type ResolutionObserver, type AdoWorkItem, type AdoRelation, type JsonPatchOperation } from "../index.ts";
import { transport, buildWiql, localValues, remoteValues, IMPORT_STATE_MAP, stateMap, azureFields, ADO_FIELD_MAP, runSyncCommand, readLocalAgreement, type SyncCommandResult } from "../sync.ts";
import { NativeWriteFence, NativeHistoryConflict } from "../history-fence.ts";
import { runSyncCommand as runBuiltSyncCommand } from "../dist/sync.js";

import { SyncOutbox, isProtocolTag, type OutboxState, type SyncBoundary, type SyncObserver } from "../sync-outbox.ts";

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, "..");
const syncImplementations = [["source", runSyncCommand], ["built", runBuiltSyncCommand]] as const;
const cli = join(repo, "node_modules/@unbrained/pm-cli/dist/cli.js");

test("round-8 resolution portable and legacy plans reject fixed-clock edits including ABA", async (t) => {
  for (const legacy of [false, true]) for (const edit of ["ordinary", "aba", "noop"]) await t.test(`${legacy}:${edit}`, async (sub) => {
    const { f, item } = await importedFixture(sub);
    sub.mock.timers.enable({ apis: ["Date"], now: new Date(item.updated_at) });
    try {
      advanceAzureFields(f, 1, { "System.Title": "Remote decision" });
      const service = resolver(f), plan = choices(await service.plan(item.id), "remote");
      const inspectedLength = plan.local.head!.length;
      if (!legacy && edit === "ordinary") {
        for (const head of [null, {}, { length: -1, hash: "empty" }]) await assert.rejects(service.apply({ ...plan, local: { ...plan.local, head } }), { code: "invalid_plan" });
        await assert.rejects(service.apply({ ...plan, local: { ...plan.local, head: { length: 0, hash: "empty" } } }), { code: "stale_local" });
      }
      if (legacy) delete plan.local.head;
      if (edit === "noop") await runtimeSdk.mutateItemWithHistoryContext({ pmRoot: f.pmRoot, settings: await runtimeSdk.readSettings(f.pmRoot),
        id: item.id, author: "fixture-agent", op: "update", force: true, bypassAssigneeConflict: true,
        historyContext: { native_audit_witness: "fixed-clock" }, mutate: () => ({ changedFields: [] }) });
      else await f.pm.update(item.id, { title: "Concurrent title" });
      if (edit === "aba") await f.pm.update(item.id, { title: item.title });
      assert.ok((await runtimeSdk.readHistorySnapshot(runtimeSdk.getHistoryPath(f.pmRoot, item.id), item.id)).entries.length > inspectedLength);
      const peer = (await f.pm.get(item.id)).item;
      await assert.rejects(service.apply(plan), { code: "stale_local" });
      assert.deepEqual((await f.pm.get(item.id)).item, peer);
      assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
    } finally { sub.mock.timers.reset(); }
  });
});

test("round-8 fresh legacy headless plans apply and replay without extra native edits", async (t) => {
  const { f, item } = await importedFixture(t);
  const service = resolver(f);
  advanceAzureFields(f, 1, { "System.Title": "Reviewed legacy change" });
  const plan = choices(await service.plan(item.id), "remote");
  delete plan.local.head;
  await assertAppliedReplay(f, service, plan);
});

test("round-8 resolution agreement refuses a fixed-clock edit after settlement read-back", async (t) => {
  const { f, item } = await importedFixture(t);
  const service = resolver(f);
  advanceAzureFields(f, 1, { "System.Title": "Reviewed remote change" });
  const plan = choices(await service.plan(item.id), "remote");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(item.updated_at) });
  const edited = afterResolutionReceipt(f, async () => { await f.pm.update(item.id, { title: "Concurrent settled edit" }); });
  try {
    await assert.rejects(service.apply(plan), { code: "stale_local" });
    assert.equal(edited(), true);
    assert.equal((await f.pm.get(item.id)).item.title, "Concurrent settled edit");
  } finally { t.mock.timers.reset(); }
});

test("round-8 sync preserves native claim refusals and unavailable SDK diagnostics", async (t) => {
  for (const [name, implementation] of syncImplementations) await t.test(name, async (sub) => {
    const { f, item } = await importedFixture(sub, [workItem(1, { "System.AssignedTo": "peer-agent" })]);
    await f.pm.claim(item.id, { author: "peer-agent", force: true });
    assert.deepEqual(localValues((await f.pm.listAllComplete()).items.find((row) => row.id === item.id)!), localValues(item), "ownership metadata changes no synced field before planning");
    const settings = await runtimeSdk.readSettings(f.pmRoot);
    await runtimeSdk.writeSettings(f.pmRoot, { ...settings, governance: { ...settings.governance, preset: "custom", ownership_enforcement: "strict" } });
    advanceAzureFields(f, 1, { "System.Title": "Refused remote change" });
    const before = snapshot(f.pmRoot), result = await f.observed("import", () => {}, {}, undefined, implementation);
    assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
    assert.equal(result.exit_code, 4);
    assert.deepEqual(result.conflicts, [], "this fixture must reach SDK policy, rather than a scalar merge refusal");
    assert.match(result.error!, /Local sync persistence refused; re-read both trackers/u);
    assert.deepEqual(snapshot(f.pmRoot), before);
    const missing = await f.observed("import", async () => {}, {}, [], implementation);
    assert.equal(missing.code, "ADO_USAGE");
    assert.match(missing.error!, /Install pm-ado with pm install/u);

  });
});

test("round-8 legacy prepared decisions without remote projections retain raw PATCH compatibility", async (t) => {
  const { f, item, service, reviewed } = await legacyLocalDecision(t);
  const pending = await interruptedLegacyPrepare(f, item.id, reviewed) as Record<string, unknown>;
  delete pending.remote_values;
  await runtimeSdk.mutateItemWithHistoryContext({ pmRoot: f.pmRoot, settings: await readSettings(f.pmRoot), id: item.id,
    author: "fixture-agent", op: "update", historyContext: { ado_resolution_prepare: pending.plan_id },
    mutate: (document) => { document.metadata.ado_resolution_intent = JSON.stringify(pending); return { changedFields: ["ado_resolution_intent"] }; } });
  await assertLegacyReplay(f, service, reviewed);
});

test("round-8 fresh legacy plan preparation omits remote projections and keeps the raw PATCH path", async (t) => {
  const { f, item, service, reviewed } = await legacyLocalDecision(t);
  let pending: Record<string, unknown> | undefined;
  const interrupted = resolver(f, async () => {
    pending = JSON.parse(String((await f.pm.get(item.id)).item.ado_resolution_intent)) as Record<string, unknown>;
    throw new Error("Interrupted after fresh legacy prepare");
  });
  await assert.rejects(interrupted.apply(reviewed), { code: "ado_partial_apply" });
  assert.ok(pending, "the observer must capture the freshly prepared legacy intent");
  assert.equal("remote_values" in pending, false, "a fresh legacy intent must omit the normalized remote witness");
  const patch = pending.patch as JsonPatchOperation[];
  assert.ok(patch.some((operation) => operation.path === "/fields/System.Title" && operation.value === "Legacy local decision"),
    "the raw-wire PATCH must carry the reviewed local value");
  // Recovery consumes the raw-wire intent without remote projections and replays cleanly.
  await assertLegacyReplay(f, service, reviewed);
});

test("legacy raw plans retain explicit alias configuration through PATCH proof and agreement replay", async (t) => {
  const previous = process.env.ADO_EXPORT_STATE_MAP;
  process.env.ADO_EXPORT_STATE_MAP = JSON.stringify({ " CLOSED ": "Done" });
  try {
    const maps = { imports: IMPORT_STATE_MAP, exports: stateMap(process.env.ADO_EXPORT_STATE_MAP, STATE_MAP) };
    const { f, service, reviewed } = await legacyLocalDecision(t, maps);
    await assertLegacyReplay(f, service, reviewed);
    assert.equal(f.items.get(1)!.fields["System.State"], "New", "the reviewed title PATCH never reinterprets the raw remote status");
  } finally {
    if (previous === undefined) delete process.env.ADO_EXPORT_STATE_MAP;
    else process.env.ADO_EXPORT_STATE_MAP = previous;
  }
});

test("round-8 missing scope coordinates and non-directory outbox storage refuse without writes", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.setFields(item.id, {}, ["ado_project"]);
  const before = snapshot(f.pmRoot), result = await f.command("sync");
  assert.equal(result.code, "ADO_USAGE");
  assert.match(result.error!, /scope mismatch/u);
  assert.deepEqual(snapshot(f.pmRoot), before);
  const empty = await fixture(t, []);
  mkdirSync(join(empty.pmRoot, "transactions"), { recursive: true });
  writeFileSync(join(empty.pmRoot, "transactions/pm-ado-sync"), "not a directory");
  await assert.rejects(outbox(empty).recoverEffects([], []), /real private directory/u);
});

test("the journal directory is hardened before every read and write and refuses non-regular stand-ins", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Journal owner", type: "Task" });
  const directory = join(f.pmRoot, "transactions/pm-ado-sync");
  mkdirSync(directory, { recursive: true });
  // Inherited loose permissions must not survive the next journal read or write.
  chmodSync(directory, 0o755);
  assert.equal((await outbox(f).create(item.id, "Task", { "System.Title": "Hardened plan" })).remote.id, 1);
  assert.equal(statSync(directory).mode & 0o777, 0o700, "an existing journal directory must be hardened before journal use");
  const locals = (await f.pm.listAllComplete()).items;
  const remotes = [{ id: 1, rev: 1, fields: {}, relations: [] }];
  const elsewhere = mkdtempSync(join(tmpdir(), "ado-journal-target-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  // A symlinked journal entry is refused instead of followed or overwritten.
  const file = intentFiles(f)[0]!, stash = readFileSync(file, "utf8");
  const leak = join(elsewhere, "leak.json");
  writeFileSync(leak, "{}");
  rmSync(file);
  symlinkSync(leak, file);
  await assert.rejects(outbox(f).create(item.id, "Task", {}), /regular file/u);
  await assert.rejects(outbox(f).owners(remotes, locals), /regular file/u);
  await assert.rejects(outbox(f).recoverEffects([], []), /regular file/u);
  assert.equal(readFileSync(leak, "utf8"), "{}", "refusal preserves the external target");
  rmSync(file);
  writeFileSync(file, stash);
  chmodSync(file, 0o600);
  // A symlinked journal directory never receives private intent contents.
  rmSync(directory, { recursive: true, force: true });
  symlinkSync(elsewhere, directory);
  await assert.rejects(outbox(f).create(item.id, "Task", {}), /real private directory/u);
  await assert.rejects(outbox(f).owners(remotes, locals), /real private directory/u);
  await assert.rejects(outbox(f).recoverEffects([], []), /real private directory/u);
  assert.deepEqual(readdirSync(elsewhere), ["leak.json"], "no journal is written through the directory link");
});

test("journal entry inspection propagates filesystem errors if storage changes after directory validation", async (t) => {
  const f = await fixture(t, []), { item } = await f.pm.create({ title: "Storage race", type: "Task" });
  const directory = join(f.pmRoot, "transactions/pm-ado-sync");
  const sdk = { ...runtimeSdk, acquireLockLease: async (...args: Parameters<typeof runtimeSdk.acquireLockLease>) => {
    const lease = await runtimeSdk.acquireLockLease(...args);
    renameSync(directory, `${directory}-saved`);
    writeFileSync(directory, "replaced after directory inspection");
    return lease;
  } };
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  const service = new SyncOutbox(f.pmRoot, "fixture-agent", config, new AdoClient(config, transport), undefined, sdk);
  await assert.rejects(service.create(item.id, "Task", { "System.Title": item.title }), { code: "ENOTDIR" });
  assert.equal(f.items.size, 0);
  assert.equal(f.requests.length, 0);
});

/** Build a full work item with optional field/revision overrides. */
function workItem(id = 1, fields: Record<string, unknown> = {}, rev = 1): AdoWorkItem {
  return { id, rev, relations: [], fields: { "System.Title": `Remote ${id}`, "System.Description": "Details", "System.State": "New",
    "System.WorkItemType": "Task", "Microsoft.VSTS.Common.Priority": 2, "System.Tags": "blue; green",
    "System.AssignedTo": { uniqueName: "fixture@example.invalid", displayName: "Fixture" },
    "System.AreaPath": "Project\\Area", "System.IterationPath": "Project\\Sprint", ...fields } };
}

/** Exact contract subset: revision assertions precede every atomic patch application. */
async function fixture(t: test.TestContext, initial: AdoWorkItem[] = [workItem()]) {
  const items = new Map(initial.map((item) => [item.id, structuredClone(item)]));
  const requests: { method: string; path: string; body: unknown }[] = [];
  let failStatus = 0;
  let race = false;
  let omit = false;
  let writeStatus = 0;
  let patchStatus = 0;
  let afterPatchStatus = 200;
  let refusalDiagnosticStatus = 0;
  const effects: (number | "network-before" | "network-after" | "server-after" | "malformed")[] = [];
  let vanish = false;
  let omitRelations = false;
  let afterPatch: ((item: AdoWorkItem) => Promise<void>) | undefined;
  let afterBatch: (() => Promise<void>) | undefined;
  let afterCreate: (() => Promise<void>) | undefined;
  let beforeRevision: (() => Promise<void>) | undefined;
  const revisions = new Map<string, AdoWorkItem>();
  const responses = new Map<string, unknown>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture.invalid");
    const raw = await readRequestBody(req);
    const body = raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown> & JsonPatchOperation[];
    requests.push({ method: req.method!, path: req.url!, body });
    for (const item of items.values()) revisions.set(`${item.id}:${item.rev}`, structuredClone(item));
    assert.equal(url.searchParams.get("api-version"), "7.1");
    assert.equal(req.headers.authorization, `Basic ${Buffer.from(`:${env.ADO_TOKEN}`).toString("base64")}`);
    res.setHeader("Content-Type", "application/json");
    /** Send the service response once. */
    const send = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
    /** Emit the chosen lost or malformed receipt after the fixture durably accepted a write. */
    const respondAfterWrite = (effect: unknown, malformedStatus: number, status: number, item: AdoWorkItem) => {
      if (effect === "network-after") { req.socket.destroy(); return; }
      if (effect === "server-after") { send(503, { message: "Response unavailable after acceptance" }); return; }
      if (effect === "malformed") { res.statusCode = malformedStatus; res.end("not JSON"); return; }
      send(status, omitRelations ? { ...item, relations: undefined } : item);
    };
    if (url.pathname.includes("/revisions/")) await beforeRevision?.();
    if (responses.has(url.pathname.split("/").at(-1)!)) { send(200, responses.get(url.pathname.split("/").at(-1)!)); return; }
    if (patchStatus && req.method === "PATCH") { send(patchStatus, { message: "Write refused", typeKey: "RuleValidationException", errorCode: 0, eventId: 0 }); return; }
    if (writeStatus && (req.method === "PATCH" || url.pathname.includes("/workitems/"))) { send(writeStatus, { message: "Write refused", typeKey: "RuleValidationException", errorCode: 0, eventId: 0 }); return; }
    if (failStatus) { send(failStatus, { message: "Synthetic failure", typeKey: "VssServiceException", errorCode: 0, eventId: 0 }); return; }
    if (url.pathname.endsWith("/wiql")) {
      assert.equal(req.method, "POST");
      assert.equal(typeof body!.query, "string");
      const marker = String(body!.query).match(/\[System.Tags\] CONTAINS '([^']+)'/u)?.[1];
      const exact = String(body!.query).match(/\[System.Id\] = (\d+)$/u)?.[1];
      const found = [...items.keys()].filter((id) => (exact === undefined || id === Number(exact)) &&
        (marker === undefined || String(items.get(id)!.fields["System.Tags"]).split(";").some((tag) => tag.trim() === marker)));
      send(200, { queryType: "flat", queryResultType: "workItem", workItems: found.slice(0, Number(url.searchParams.get("$top") ?? items.size)).map((id) => ({ id, url: `${org}/_apis/wit/workItems/${id}` })) }); return;
    }
    if (url.pathname.endsWith("/workitemsbatch")) {
      assert.equal(req.method, "POST");
      if (body!.fields !== undefined) assert.deepEqual(body!.fields, ["System.Rev"]);
      else assert.equal(body!.$expand, "relations");
      assert.equal(body!.errorPolicy, "omit");
      assert.ok((body!.ids as number[]).length <= 200);
      await afterBatch?.();
      send(200, { count: items.size, value: omit ? [] : (body!.ids as number[]).flatMap((id) => items.has(id) ? [items.get(id)] : []) }); return;
    }
    const revision = url.pathname.match(/workitems\/(\d+)\/revisions\/(\d+)$/u);
    if (revision) { send(200, revisions.get(`${revision[1]}:${revision[2]}`)); return; }
    const effect = req.method === "PATCH" || url.pathname.includes("/workitems/$") ? effects.shift() : undefined;
    if (typeof effect === "number") { if (effect === 412 && refusalDiagnosticStatus) failStatus = refusalDiagnosticStatus; send(effect, { message: "Synthetic outcome" }); return; }
    if (effect === "network-before") { req.socket.destroy(); return; }
    const tail = decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (req.method === "GET") { send(200, items.get(Number(tail))); return; }
    assert.equal(req.headers["content-type"], "application/json-patch+json");
    assert.equal(url.searchParams.get("$expand"), "relations");
    const patch = body as JsonPatchOperation[];
    if (req.method === "POST") {
      assert.ok(tail.startsWith("$"));
      assert.ok(patch.every((op) => op.op === "add"));
      const id = Math.max(0, ...items.keys()) + 1;
      const fields = Object.fromEntries(patch.map((op) => [op.path.slice("/fields/".length), op.value]));
      const item = workItem(id, { ...fields, "System.WorkItemType": tail.slice(1) });
      items.set(id, item); revisions.set(`${id}:${item.rev}`, structuredClone(item));
      await afterCreate?.();
      respondAfterWrite(effect, 201, 200, item); return;
    }
    assert.equal(req.method, "PATCH");
    const current = items.get(Number(tail))!;
    if (race) { current.rev++; current.fields["System.Title"] = "Concurrent writer"; revisions.set(`${current.id}:${current.rev}`, structuredClone(current)); race = false; }
    if (vanish || patch[0]?.op !== "test" || patch[0].path !== "/rev" || patch[0].value !== current.rev) {
      if (vanish) { items.delete(Number(tail)); vanish = false; }
      send(412, { $id: "1", innerException: null, message: "The current revision of the work item does not match the expected revision.",
        typeName: "Microsoft.TeamFoundation.WorkItemTracking.Server.WorkItemRevisionMismatchException, Microsoft.TeamFoundation.WorkItemTracking.Server",
        typeKey: "WorkItemRevisionMismatchException", errorCode: 0, eventId: 3200 }); return;
    }
    const next = structuredClone(current);
    const relations = [...next.relations!];
    for (const op of patch.slice(1)) {
      if (applyFixtureRelation(relations, op)) continue;
      else {
        if (op.op === "replace") assert.ok(Object.hasOwn(next.fields, op.path.slice("/fields/".length)));
        next.fields[op.path.slice("/fields/".length)] = op.value;
      }
    }
    next.relations = relations;
    next.rev++;
    items.set(next.id, next);
    revisions.set(`${next.id}:${next.rev}`, structuredClone(next));
    await afterPatch?.(next);
    respondAfterWrite(effect, 200, afterPatchStatus, next);
  });
  const address = await listenOnLoopback(server);
  const org = `http://127.0.0.1:${address.port}/organization`;
  const root = mkdtempSync(join(tmpdir(), "ado-command-"));
  t.after(async () => { await closeServer(server); rmSync(root, { recursive: true, force: true }); });
  const pmRoot = join(root, ".agents/pm");
  const pm = new PmClient({ cwd: root, pmRoot, author: "fixture-agent" });
  await pm.run("init", { prefix: "fixture" });
  mkdirSync(join(pmRoot, "extensions"), { recursive: true });
  const installed = join(pmRoot, "extensions/pm-ado");
  mkdirSync(installed);
  cpSync(join(repo, "dist"), join(installed, "dist"), { recursive: true });
  mkdirSync(join(root, "node_modules/@unbrained"), { recursive: true });
  symlinkSync(join(repo, "node_modules/@unbrained/pm-cli"), join(root, "node_modules/@unbrained/pm-cli"), "junction");
  writeFileSync(join(installed, "manifest.json"), readFileSync(join(repo, "manifest.json")));
  const home = join(root, "home"); mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: relocateNodePreloads(process.env.NODE_OPTIONS ?? "", repo),
    HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
    PM_AUTHOR: "fixture-agent", PM_NO_UPDATE_CHECK: "1", ADO_ORG_URL: org,
    ADO_PROJECT: "Project", ADO_TOKEN: "synthetic-token" };
  delete env.ADO_STATUS_MAP;
  delete env.ADO_EXPORT_STATE_MAP;
  delete env.ADO_WORK_ITEM_TYPE;
  const harness = await createExtensionTestHarness(extension, { name: "pm-ado", capabilities: ["commands", "schema", "preflight"] });
  assert.deepEqual(harness.activation.failed, []);
  /** Execute through real registration with an SDK unless the fixture omits its tracker context. */
  const command = async (mode: string, options: Record<string, unknown> = {},
    { withoutSdk, ...global }: { author?: string; withoutSdk?: boolean } = {}) => {
    const before = { ...process.env };
    const cwd = process.cwd();
    process.chdir(root);
    process.env = { ...env };
    try {
      const result = await harness.runCommand({ command: `ado ${mode}`, pmRoot: withoutSdk ? undefined : pmRoot, options, global });
      return result.result as { ok: boolean; code?: string; exit_code?: number; error?: string; plans: { action: string; import_fields: string[]; export_fields: string[]; ado_id: number | null; linked_fields?: string[] }[]; conflicts: { stored_rev: number; remote_rev: number; fields: Record<string, unknown> }[]; diagnostics: unknown[] } & Pick<SyncCommandResult, "kind" | "sync_conflict">;
    } finally { process.env = before; process.chdir(cwd); }
  };
  /** Invoke the actual CLI parser, renderer and exit handling in a child process. */
  const host = async (args: string[], overrides: Record<string, string> = {}, tracker = pmRoot) => {
    try { const result = await run(process.execPath, [cli, "--pm-path", tracker, ...args], { cwd: root, env: { ...env, ...overrides }, timeout: fixtureTestTimeoutMs, maxBuffer: 8 * 1024 * 1024 }); return { ...result, code: 0 }; }
    catch (error) { const result = error as { stdout: string; stderr: string; code: number }; return result; }
  };
  /** Apply custom registered fields through the real SDK in the tracker workspace. */
  const setFields = async (id: string, fields: Record<string, string | number>, unset: string[] = [], message?: string) => {
    const cwd = process.cwd();
    process.chdir(root);
    try { return await pm.update(id, { field: Object.entries(fields).map(([key, value]) => `${key}=${value}`), unset, message }); }
    finally { process.chdir(cwd); }
  };
  /** Exercise the command with native SDK activation and a boundary observer. */
  const observed = async (mode: "import" | "export" | "sync", observer: SyncObserver, options: Record<string, unknown> = {}, anchors?: readonly string[], implementation = runSyncCommand) => {
    const before = { ...process.env }; const cwd = process.cwd();
    process.chdir(root); process.env = { ...env };
    try {
      return await runWithActiveExtensions({ cwd: root, path: pmRoot }, () => implementation({ command: `ado ${mode}`, args: [], options,
        global: {}, pm_root: pmRoot, sdk: createExtensionCommandSdk(pmRoot, pm) }, mode, observer, anchors));
    } finally { process.env = before; process.chdir(cwd); }
  };
  return { pm, pmRoot, root, org, items, requests, command, observed, host, env, setFields,
    afterCreate: (hook: () => Promise<void>) => { afterCreate = hook; },
    afterBatch: (hook: () => Promise<void>) => { afterBatch = hook; },
    beforeRevision: (hook: () => Promise<void>) => { beforeRevision = hook; },
    afterPatch: (hook: (item: AdoWorkItem) => Promise<void>) => { afterPatch = hook; },
    response: (endpoint: string, value: unknown) => { responses.set(endpoint, value); },
    effect: (outcome: (typeof effects)[number]) => { effects.push(outcome); },
    failPatch: (status: number) => { patchStatus = status; },
    refusalDiagnosticFailure: (status: number) => { effects.push(412); refusalDiagnosticStatus = status; },
    afterPatchStatus: (status: number) => { afterPatchStatus = status; },
    failWrite: (status: number) => { writeStatus = status; },
    vanish: () => { vanish = true; },
    omitRelations: () => { omitRelations = true; },
    disconnect: () => closeServer(server),
    race: () => { race = true; }, fail: (status: number) => { failStatus = status; }, omit: () => { omit = true; } };
}

/** Snapshot authoritative tracker files and history, excluding installed code and derived caches. */
function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  /** Traverse the bounded disposable tracker only. */
  function visit(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ["runtime", "extensions", "locks", "transactions", "search", "checkpoints"].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) visit(path, `${name}/`);
      else result[name] = readFileSync(path, "utf8");
    }
  }
  visit(root, "");
  return result;
}

/** Get a single fully projected row from the disposable tracker. */
async function row(pm: PmClient) { return (await pm.listAllComplete()).items[0]!; }

test("sync uses the resolved project name in generated WIQL and keeps configured GUID provenance", async (t) => {
  const project = "01234567-89ab-cdef-0123-456789abcdef";
  const f = await fixture(t, [workItem(1, { "System.TeamProject": "Project" })]);
  f.env.ADO_PROJECT = project;
  f.response(project, { id: project, name: "Project" });
  const result = await f.command("sync");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal((await row(f.pm)).ado_project, project);
  assert.deepEqual(f.requests.filter(({ method }) => method === "GET"), [
    { method: "GET", path: `/organization/_apis/projects/${project}?api-version=7.1`, body: undefined },
  ]);
  const query = f.requests.find(({ path }) => path.includes("/wiql?"));
  assert.match(query!.path, new RegExp(`^/organization/${project}/_apis/wit/wiql\\?`, "u"));
  assert.deepEqual(query!.body, { query: buildWiql({}, "Project") });
});

/** Certify the common successful initial import and return its complete native rows. */
async function importedFixture(t: test.TestContext, initial?: AdoWorkItem[]) {
  const f = await fixture(t, initial);
  const imported = await f.command("import");
  assert.equal(imported.ok, true, JSON.stringify(imported));
  const rows = (await f.pm.listAllComplete()).items;
  return { f, rows, item: rows[0]! };
}

type SyncFixture = Awaited<ReturnType<typeof fixture>>;

/** Include the SDK-free copy to cover caller-anchored loading alongside source and build. */
function allSyncImplementations(t: test.TestContext) {
  const unlinked = isolatedPackage(t, join(repo, "dist"))("./sync.js") as typeof Sync;
  return [...syncImplementations, ["unlinked", unlinked.runSyncCommand]] as const;
}

/** Lose only the receipt after a real accepted sync PATCH. */
async function interruptAcceptedSyncPatch(f: SyncFixture, message: string, options: Record<string, unknown>, implementation?: typeof runSyncCommand) {
  let hit = false;
  await f.observed("sync", (event) => {
    if (event.boundary === "remote" && event.phase === "after" && event.operation.startsWith("PATCH")) {
      hit = true;
      throw new Error(message);
    }
  }, options, undefined, implementation);
  assert.equal(hit, true);
}

/** Run close scenarios from both starting states with no assigned Azure identity. */
async function forEachCloseOrigin(t: test.TestContext, scenario: (loaded: Awaited<ReturnType<typeof importedFixture>>, initial: string) => Promise<void>) {
  for (const initial of ["New", "Closed"]) {
    await t.test(initial, async (sub) => scenario(await importedFixture(sub, [workItem(1, {
      "System.State": initial, "System.AssignedTo": "",
    })]), initial));
  }
}

/** Apply the canonical alias and one remote field revision in the same fixture step. */
function stageCanonicalClose(f: SyncFixture, title: string) {
  f.env.ADO_STATUS_MAP = JSON.stringify({ ...IMPORT_STATE_MAP, Closed: "CLOSED" });
  advanceAzureFields(f, 1, { "System.State": "Closed", "System.Title": title });
}

/** Make one revisioned change to the reference Azure fixture. */
function advanceAzureFields(f: SyncFixture, id: number, fields: Record<string, unknown>) {
  const item = f.items.get(id)!;
  Object.assign(item.fields, fields);
  item.rev++;
}

/** Address a relation endpoint on the fixture's own Azure organization. */
function azureLink(f: Pick<SyncFixture, "org">, rel: string, id: number): AdoRelation {
  return { rel, url: `${f.org}/_apis/wit/workItems/${id}` };
}

/** Replace the selected remote graph, advancing its revision only for a later edit. */
function setAzureLinks(f: SyncFixture, id: number, links: AdoRelation[], advance = false) {
  const item = f.items.get(id)!;
  item.relations = links;
  if (advance) item.rev++;
}

/** Model a paired hierarchy where Azure supplies both endpoints. */
function linkAzureParentAndChild(f: SyncFixture) {
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)]);
  setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 1)]);
}

/** Serve a narrowed WIQL selection without changing batch endpoint availability. */
function queryAzureIds(f: SyncFixture, ids: readonly number[]) {
  f.response("wiql", { workItems: ids.map((id) => ({ id })) });
}

/** Seed a child whose linked parent exists outside the WIQL selection. */
function seedSelectedChild(f: SyncFixture) {
  f.items.set(1, { ...workItem(1), relations: [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 2)] });
  queryAzureIds(f, [1]);
}

/** Find a specific imported endpoint rather than depending on native sort order. */
function rowForAzure(rows: readonly runtimeSdk.ItemMetadata[], id: number) {
  return rows.find((item) => item.ado_id === id)!;
}

/** Start with two separately imported endpoints, ready for a graph edit. */
async function importedPair(t: test.TestContext) {
  const { f, rows } = await importedFixture(t, [workItem(1), workItem(2)]);
  return { f, root: rowForAzure(rows, 1), peer: rowForAzure(rows, 2) };
}

/** Bound reconciliation to the old and newly fetched revision of the first conflict. */
function assertConflictRevisions(result: { conflicts: readonly Pick<SyncCommandResult["conflicts"][number], "stored_rev" | "remote_rev">[] }, stored: number, current: number) {
  assert.equal(result.conflicts[0]!.stored_rev, stored);
  assert.equal(result.conflicts[0]!.remote_rev, current);
}

/** Run export through the chosen SDK shape and certify its public refusal receipt. */
async function observedExportConflict(f: SyncFixture, implementation: typeof runSyncCommand) {
  const result = await f.observed("export", () => {}, {}, [import.meta.url], implementation);
  assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
  assert.equal(result.exit_code, 4);
  return result;
}

/** Recover a PATCH without dispatching the already accepted mutation again. */
async function assertRecoveredPatch(f: SyncFixture, plan: ResolutionPlan) {
  const recovered = await resolver(f).apply(plan);
  assert.equal(recovered.ok, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
  return recovered;
}

/** Exercise the real save route rather than creating a synthetic Plan item. */
async function saveResolutionPlan(f: SyncFixture, id: string) {
  const saved = await f.command("resolve-plan", { item: id, save: true }) as unknown as { ok: boolean; plan_id: string; plan: ResolutionPlan };
  assert.equal(saved.ok, true);
  return saved;
}

/** Stop the legacy decision after preparation and return the persisted intent. */
async function interruptedLegacyPrepare(f: SyncFixture, id: string, plan: ResolutionPlan): Promise<unknown> {
  await assert.rejects(resolver(f, () => { throw new Error("Interrupted legacy prepare"); }).apply(plan), { code: "ado_partial_apply" });
  return JSON.parse(String((await f.pm.get(id)).item.ado_resolution_intent));
}

/** Review a peer's real local edit against the same Azure revision. */
async function peerAgreementFixture(t: test.TestContext) {
  const { f, item } = await importedFixture(t);
  await f.pm.update(item.id, { title: "Concurrent agreement" });
  const peer = resolver(f);
  return { f, item, peer, plan: choices(await peer.plan(item.id)) };
}

/** Interleave one peer action after the first visible durable resolution receipt. */
function afterResolutionReceipt(f: SyncFixture, action: () => Promise<void>) {
  let seen = false;
  f.afterBatch(async () => {
    if (seen) return;
    const receipt = (await row(f.pm)).ado_resolution_receipt;
    if (seen || receipt === undefined) return;
    seen = true;
    await action();
  });
  return () => seen;
}

/** Prove no public PATCH temporarily reopened a terminal remote item. */
function assertNoReopeningPatch(body: unknown) {
  assert.ok(!(body as JsonPatchOperation[]).some((operation) => operation.path === "/fields/System.State" && operation.value !== "Closed"),
    "no transient reopening PATCH is allowed");
}

/** Map the model outcome onto the same response failure knobs for both writes. */
function setModelResponse(f: SyncFixture, outcome: string) {
  if (outcome.startsWith("http-")) f.effect(Number(outcome.slice(5)));
  else if (outcome === "network-before" || outcome === "network-after" || outcome === "server-after" || outcome === "malformed") f.effect(outcome);
}

/** Confirm retired intent metadata and its append-only removal event. */
async function assertObsoleteIntentRetired(f: SyncFixture, id: string) {
  assert.equal((await f.pm.get(id)).item.ado_sync_intent, undefined);
  assert.match(readFileSync(runtimeSdk.getHistoryPath(f.pmRoot, id), "utf8"), /Discard obsolete Azure sync intent/u);
}

/** Store a legacy partial base without inventing a scalar witness. */
async function seedPartialBase(f: SyncFixture, id: string) {
  await f.setFields(id, { ado_sync_base: JSON.stringify({ ado_base_partial: 1, relations: [] }) });
}

/** Apply an explicit remote choice and retain the plan for replay assertions. */
async function applyRemoteDecision(f: SyncFixture, id: string) {
  const service = resolver(f), plan = choices(await service.plan(id), "remote");
  assert.equal((await service.apply(plan)).ok, true);
  return { service, plan };
}

/** Run both paths on the same initial state after checking preview made no writes. */
async function previewThenImport(f: SyncFixture, before: ReturnType<typeof snapshot>, implementation: typeof runSyncCommand) {
  const preview = await f.observed("import", () => {}, { dryRun: true }, undefined, implementation);
  assert.deepEqual(snapshot(f.pmRoot), before);
  const result = await f.observed("import", () => {}, {}, undefined, implementation);
  return { preview, result };
}

/** Read the persisted terminal status and chosen scalar field together. */
async function assertSettledTitle(f: SyncFixture, id: string, title: string) {
  const settled = (await f.pm.get(id)).item;
  assert.equal(settled.status, "closed");
  assert.equal(settled.title, title);
}

/** Append the historical update shape using native SDK storage, never synthetic event bytes. */
async function writeLegacySyncIntent(f: SyncFixture, id: string, intent: string,
  options: Pick<Parameters<typeof runtimeSdk.mutateItemWithHistoryContext>[0], "message" | "skipNoop" | "historyContext">) {
  await runtimeSdk.mutateItemWithHistoryContext({ pmRoot: f.pmRoot, settings: await readSettings(f.pmRoot), id,
    author: "fixture-agent", op: "update", bypassAssigneeConflict: true, ...options,
    mutate: (document) => { document.metadata.ado_sync_intent = intent; return { changedFields: ["ado_sync_intent"] }; } });
}

/** Assert a refusal preserves every authoritative byte in the inspected tracker. */
function assertUnchangedConflict(f: Awaited<ReturnType<typeof fixture>>, result: Pick<SyncCommandResult, "code">, before: ReturnType<typeof snapshot>): void {
  assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
  assert.deepEqual(snapshot(f.pmRoot), before);
}

/** Audit only newly appended housekeeping events; successful older history remains untouched. */
function assertIntentRetirementTail(raw: string, current: string): void {
  for (const line of current.slice(raw.length).trim().split("\n").filter(Boolean)) {
    const event = JSON.parse(line) as { message: string; patch: { path: string }[] };
    assert.match(event.message, /Discard obsolete Azure sync intent/u);
    assert.ok(event.patch.every((patch) => ["/metadata/updated_at", "/metadata/ado_sync_intent"].includes(patch.path)));
  }
}

/** Observe Azure's inverse endpoint, then certify that complete agreement retired its checkpoint. */
async function acknowledgeInverse(f: Awaited<ReturnType<typeof fixture>>, childId: string): Promise<void> {
  setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 1)], true);
  assert.equal((await f.command("sync")).ok, true);
  assert.equal((await f.pm.get(childId)).item.ado_sync_intent, undefined);
}

test("first import, idempotent re-import and host JSON/TOON output", async (t) => {
  const f = await fixture(t);
  const result = await f.command("import", { areaPath: "Project\\Area", iterationPath: "Project\\Sprint", type: "Task" });
  assert.equal(result.ok, true, JSON.stringify(result));
  const item = await row(f.pm);
  assert.equal(item.ado_rev, 1);
  assert.equal(item.title, "Remote 1");
  assert.equal(item.assignee, "fixture@example.invalid");
  assert.deepEqual(item.tags, ["blue", "green"]);
  assert.equal(item.ado_area_path, "Project\\Area");
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("import")).ok, true);
  assert.deepEqual(snapshot(f.pmRoot), before);
  const json = await f.host(["ado", "import", "--limit", "1", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).ok, true);
  const toon = await f.host(["ado", "sync", "--dry-run", "--output-format", "toon"]);
  assert.equal(toon.code, 0, toon.stderr);
  assert.match(toon.stdout, /dry_run: true/u);
  assert.ok(f.requests[0]!.body && JSON.stringify(f.requests[0]!.body).includes("System.AreaPath"));
});

test("export creates an unlinked item and updates with the stored revision", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Local create", type: "Task", tags: "local" });
  const created = await f.command("export", { type: "User Story" });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(f.items.get(1)!.fields["System.WorkItemType"], "User Story");
  assert.equal((await row(f.pm)).ado_rev, 1);
  await f.pm.update(item.id, { title: "Local edited", assignee: "new@example.invalid" });
  const result = await f.command("export");
  assert.equal(result.ok, true, JSON.stringify(result));
  const patch = [...f.requests].reverse().find((request) => request.method === "PATCH")!.body as JsonPatchOperation[];
  assert.deepEqual(patch[0], { op: "test", path: "/rev", value: 1 });
  assert.equal(f.items.get(1)!.fields["System.Title"], "Local edited");
  assert.equal((await row(f.pm)).ado_rev, 2);
});

test("412 export conflict retains pm item and history byte-for-byte and has a real host failure code", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.pm.update(item.id, { title: "Local writer" });
  const before = snapshot(f.pmRoot);
  f.race();
  const result = await f.command("export");
  assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
  assert.equal(result.exit_code, 4);
  assertConflictRevisions(result, 1, 2);
  assert.ok(result.conflicts[0]!.fields.title);
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.equal(f.items.get(1)!.fields["System.Title"], "Concurrent writer");
  const real = await f.host(["ado", "export", "--json"]);
  assert.equal(real.code, 4, real.stderr + real.stdout);
  assert.match(real.stdout + real.stderr, /ADO_CONFLICT/u);
  assert.equal(JSON.parse(real.stdout).conflicts[0].remote_rev, 2);
  assert.deepEqual(snapshot(f.pmRoot), before);
});

/** Conflict diagnostics use the command's schema and SDK even when the extension has no module link. */
test("revision conflict receipts preserve custom status aliases and anchored SDK normalization", async (t) => {
  for (const [name, implementation] of allSyncImplementations(t)) {
    for (const conflict of ["planning", "patch", "creation-relations"] as const) await t.test(`${name}:${conflict}`, async (sub) => {
      const f = await fixture(sub, conflict === "creation-relations" ? [] : [workItem(1, { "System.State": "Awaiting Review" })]);
      await f.pm.schemaAddStatus("review_stage", { alias: ["Ready To Review", "ready-to-verify"], role: ["active"] });
      f.env.ADO_STATUS_MAP = JSON.stringify({ "Awaiting Review": "Ready To Review" });
      f.env.ADO_EXPORT_STATE_MAP = JSON.stringify({ review_stage: "Awaiting Review" });
      if (conflict === "creation-relations") {
        const { item } = await f.pm.create({ title: "Unlinked parent", type: "Task", status: "review_stage" });
        await f.pm.create({ title: "Unlinked child", type: "Task", status: "review_stage", parent: item.id });
      } else {
        assert.equal((await f.command("import")).ok, true);
        const item = await row(f.pm);
        assert.equal(item.status, "review_stage");
        await f.pm.update(item.id, { title: "Local writer" });
      }
      // A host metadata projection may retain an accepted historical spelling; native storage remains canonical.
      const list = f.pm.listAllComplete.bind(f.pm);
      sub.mock.method(f.pm, "listAllComplete", async (...args: Parameters<typeof list>) => {
        const result = await list(...args);
        return { ...result, items: result.items.map((item) => ({ ...item, status: "ready-to-verify" })) };
      });
      const before = snapshot(f.pmRoot);
      if (conflict === "planning") {
        f.items.get(1)!.rev++;
        f.items.get(1)!.fields["System.Title"] = "Concurrent writer";
      } else f.race();
      const result = await observedExportConflict(f, implementation);
      assert.equal(result.conflicts.length, 1);
      const receipt = result.conflicts[0]!;
      assert.equal(receipt.stored_rev, 1);
      assert.equal(receipt.remote_rev, 2);
      assert.ok(receipt.fields.title);
      assert.equal(Object.hasOwn(receipt.fields, "status"), false, JSON.stringify(receipt));
      assert.equal(f.requests.filter((entry) => entry.method === "PATCH").length, conflict === "planning" ? 0 : conflict === "patch" ? 1 : 2);
      if (conflict !== "creation-relations") assert.deepEqual(snapshot(f.pmRoot), before);
    });
  }
});

test("recovered creation reconciliation reports exactly the true 412 field differences", async (t) => {
  for (const [name, implementation] of allSyncImplementations(t)) {
    await t.test(name, async (sub) => {
      const f = await fixture(sub, []);
      const { item } = await f.pm.create({ title: "Accepted creation", type: "Task" });
      const values = localValues(item);
      await outbox(f).create(item.id, "Task", azureFields(values, Object.keys(values), { open: "New" }), values);
      await f.pm.update(item.id, { title: "Local reconciliation" });
      f.race();
      const result = await observedExportConflict(f, implementation);
      assert.deepEqual(result.conflicts, [{ pm_id: item.id, ado_id: 1, stored_rev: 1, remote_rev: 2,
        fields: { title: { local: "Local reconciliation", remote: "Concurrent writer" } } }]);
      assert.equal((await f.pm.get(item.id)).item.ado_id, 1);
      assert.equal(f.requests.filter((entry) => entry.method === "PATCH").length, 1);
      assert.equal(f.requests.filter((entry) => entry.path.includes("/workitems/$")).length, 1);
    });
  }
});

test("recovered PATCH permits unrelated export only at its accepted current revision", async (t) => {
  for (const peer of [true, false]) await t.test(peer ? "peer edit conflicts" : "no peer edit succeeds", async (sub) => {
    const { f, item } = await importedFixture(sub);
    const remote = structuredClone(f.items.get(1)!);
    await f.pm.update(item.id, { title: "Owned title effect" });
    const local = await row(f.pm);
    await outbox(f).patch(item.id, remote, { "System.Title": local.title }, [], localValues(local));
    await f.pm.update(item.id, { description: "Unrelated local description" });
    if (peer) {
      f.items.get(1)!.fields["System.Description"] = "Later peer description";
      f.items.get(1)!.rev++;
    }
    const before = snapshot(f.pmRoot);
    const patches = f.requests.filter((entry) => entry.method === "PATCH").length;
    const result = await f.command("export");
    if (peer) {
      assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
      assert.equal(result.exit_code, 4);
      assertConflictRevisions(result, 1, 3);
      assert.equal(f.items.get(1)!.fields["System.Description"], "Later peer description");
      assert.equal(f.requests.filter((entry) => entry.method === "PATCH").length, patches);
      assert.deepEqual(snapshot(f.pmRoot), before);
    } else {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(f.items.get(1)!.fields["System.Description"], "Unrelated local description");
      assert.equal(f.requests.filter((entry) => entry.method === "PATCH").length, patches + 1);
      assert.equal((await row(f.pm)).ado_rev, 3);
    }
  });
});

test("sync reconciles remote-only and local-only fields; both-changed fields refuse the whole plan", async (t) => {
  const { f, item } = await importedFixture(t);
  advanceAzureFields(f, 1, { "System.Title": "Remote only" });
  assert.equal((await f.command("sync")).ok, true);
  assert.equal((await row(f.pm)).title, "Remote only");
  await f.pm.update(item.id, { description: "Local only" });
  f.items.get(1)!.fields["System.Tags"] = "remote-tag";
  f.items.get(1)!.rev++;
  const local = await f.command("sync");
  assert.equal(local.ok, true, JSON.stringify(local));
  assert.equal(f.items.get(1)!.fields["System.Description"], "Local only");
  await f.pm.update(item.id, { title: "Local both" });
  f.items.get(1)!.fields["System.Title"] = "Remote both";
  f.items.get(1)!.rev++;
  const before = snapshot(f.pmRoot);
  const requests = f.requests.length;
  const conflict = await f.command("sync");
  assert.equal(conflict.code, "ADO_CONFLICT");
  assert.deepEqual(conflict.conflicts[0]!.fields.title, { base: "Remote only", local: "Local both", remote: "Remote both" });
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.ok(f.requests.slice(requests).every((req) => req.method === "POST" && /wiql|workitemsbatch/u.test(req.path)));
});

test("dry-run import/export/sync write neither tracker files nor mutating HTTP requests", async (t) => {
  const f = await fixture(t);
  const before = snapshot(f.pmRoot);
  const preview = await f.command("import", { dryRun: true });
  assert.equal(preview.plans[0]!.action, "create_local");
  assert.deepEqual(snapshot(f.pmRoot), before);
  await f.command("import");
  await f.pm.update((await row(f.pm)).id, { title: "Pending local" });
  await f.pm.create({ title: "Unlinked pending", type: "Task" });
  const edited = snapshot(f.pmRoot);
  const start = f.requests.length;
  for (const mode of ["import", "export", "sync"]) {
    const plan = await f.command(mode, { "dry-run": true });
    if (mode === "import") {
      assert.equal(plan.ok, false, JSON.stringify(plan));
      assert.equal(plan.kind, "sync_conflict");
      assert.deepEqual(plan.sync_conflict?.fields.title, { base: "Remote 1", current: "Pending local" });
    } else {
      assert.equal(plan.ok, true, JSON.stringify(plan));
      assert.ok(plan.plans.some((entry) => entry.import_fields.length || entry.export_fields.length));
    }
    assert.deepEqual(snapshot(f.pmRoot), edited);
  }
  assert.ok(f.requests.slice(start).every((req) => req.method === "POST" && /wiql|workitemsbatch/u.test(req.path)));
  assert.equal(f.items.size, 1);
  assert.equal(f.items.get(1)!.rev, 1);
});

test("relations round trip through real commands, with diagnostics for unknown links", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  f.items.get(2)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/1` },
    { rel: "Unknown.Type", url: "https://fixture.invalid/opaque" }];
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)]);
  const imported = await f.command("import");
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(imported.diagnostics.length, 1);
  const items = (await f.pm.listAllComplete()).items;
  const parent = items.find((item) => item.ado_id === 1)!;
  const child = items.find((item) => item.ado_id === 2)!;
  assert.equal(child.parent, parent.id);
  await f.pm.update(parent.id, { dep: [`id=${child.id},kind=blocks`] });
  const result = await f.command("export");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(f.items.get(1)!.relations!.some((edge) => edge.rel === "System.LinkTypes.Dependency-Forward"));
  assert.ok(f.items.get(2)!.relations!.some((edge) => edge.rel === "Unknown.Type"));
  await f.command("import");
  const before = snapshot(f.pmRoot);
  await f.command("import");
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("preflight and invalid input fail before reads or calls; HTTP failures and omissions are nonzero", async (t) => {
  const f = await fixture(t);
  const missing = await f.host(["ado", "import", "--json"], { ADO_TOKEN: "" });
  assert.equal(missing.code, 2);
  assert.equal(f.requests.length, 0);
  for (const options of [{ limit: 0 }, { wiql: "SELECT 1", type: "Task" }, { areaPath: "" }]) {
    assert.equal((await f.command("import", options)).exit_code, 2);
    assert.equal(f.requests.length, 0);
  }
  f.fail(503);
  assert.equal((await f.command("import")).exit_code, 3);
  f.fail(0); f.omit();
  assert.equal((await f.command("import")).exit_code, 3);
});

test("query escaping and field projection defaults are explicit", () => {
  assert.match(buildWiql({ "area-path": "A'B" }, "P'Q"), /P''Q.*A''B/u);
  assert.equal(buildWiql({ wiql: "SELECT 1" }, "P"), "SELECT 1");
  assert.throws(() => remoteValues(workItem(1, { "System.State": "Unknown" }), IMPORT_STATE_MAP), /Unmapped/u);
  assert.throws(() => remoteValues(workItem(1, { "Microsoft.VSTS.Common.Priority": 7 }), IMPORT_STATE_MAP), /priority/u);
  assert.equal(remoteValues({ id: 1, rev: 1, fields: {} }, IMPORT_STATE_MAP).assignee, "");
  assert.equal(remoteValues(workItem(1, { "System.AssignedTo": { displayName: "Display" } }), IMPORT_STATE_MAP).assignee, "Display");
  assert.equal(remoteValues(workItem(1, { "System.AssignedTo": {} }), IMPORT_STATE_MAP).assignee, "");
  assert.equal(remoteValues(workItem(1, { "System.AssignedTo": "plain" }), IMPORT_STATE_MAP).assignee, "plain");
  assert.equal(localValues({ title: "T", status: "open", priority: 2, tags: [] } as unknown as Parameters<typeof localValues>[0]).description, "");
});

test("state-map configuration is validated before calls and custom state names round trip", async (t) => {
  const f = await fixture(t);
  for (const raw of ["{", "null", "[]", '"text"', '{"New":5}', '{"New":" "}']) {
    f.env.ADO_STATUS_MAP = raw;
    assert.equal((await f.command("import")).exit_code, 2, raw);
    assert.equal(f.requests.length, 0);
  }
  f.env.ADO_STATUS_MAP = '{"Review":"in_progress"}';
  f.env.ADO_EXPORT_STATE_MAP = '{"in_progress":"Review"}';
  f.items.get(1)!.fields["System.State"] = "Review";
  delete f.items.get(1)!.fields["System.WorkItemType"];
  assert.equal((await f.command("import")).ok, true);
  assert.equal((await row(f.pm)).status, "in_progress");
  const id = (await row(f.pm)).id;
  await f.pm.update(id, { status: "open" });
  assert.equal((await f.command("export")).ok, true);
  await f.pm.update(id, { status: "in_progress" });
  assert.equal((await f.command("export")).ok, true);
  assert.equal(f.items.get(1)!.fields["System.State"], "Review");
  await f.pm.update(id, { status: "canceled" });
  assert.equal((await f.command("export", { dryRun: true })).exit_code, 2);
});

test("legacy bases fail safely, equal legacy fields bootstrap, and malformed bases never write", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.setFields(item.id, {}, ["ado_sync_base", "ado_org_url"]);
  const bootstrapped = await f.command("sync");
  assert.equal(bootstrapped.ok, true, JSON.stringify(bootstrapped));
  await f.setFields(item.id, {}, ["ado_sync_base"]);
  await f.pm.update(item.id, { title: "Legacy edit" });
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  const valid = String(item.ado_sync_base);
  const parsed = JSON.parse(valid) as Record<string, unknown>;
  for (const base of ["{", "null", "[]", JSON.stringify({ ...parsed, tags: [7] }), JSON.stringify({ ...parsed, title: 7 }), JSON.stringify({ ...parsed, tags: "wrong" })]) {
    await f.setFields(item.id, { ado_sync_base: base });
    const before = snapshot(f.pmRoot);
    const result = await f.command("sync");
    assert.equal(result.exit_code, 2, base);
    assert.equal(result.code, "ADO_USAGE", base);
    if (base === "{") {
      assert.match(result.error!, new RegExp(item.id, "u"));
      assert.match(result.error!, /ado_sync_base/u);
      const cliResult = await f.host(["ado", "sync", "--json"]);
      assert.equal(cliResult.code, 2);
      assert.equal(JSON.parse(cliResult.stdout).code, "ADO_USAGE");
    }
    assert.deepEqual(snapshot(f.pmRoot), before);
  }
});

test("invalid identity, scope and revision are refused before remote writes", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  for (const fields of [{ ado_org_url: "https://dev.azure.com/other" }, { ado_org_url: f.org, ado_project: "Other" },
    { ado_project: "Project", ado_id: 0 }, { ado_id: 1.5 }] as Record<string, string | number>[]) {
    await f.setFields(item.id, fields);
    assert.equal((await f.command("export")).exit_code, 2);
  }
  await f.setFields(item.id, { ado_id: 1 });
  const other = await f.pm.create({ title: "Duplicate identity", type: "Task" });
  await f.setFields(other.item.id, { ado_id: 1, ado_project: "Project" });
  assert.equal((await f.command("import")).exit_code, 2);
  await f.setFields(other.item.id, {}, ["ado_id"]);
  await f.pm.update(item.id, { title: "Pending edit" });
  for (const revision of [0, 1.5]) {
    await f.setFields(item.id, { ado_rev: revision });
    assert.equal((await f.command("export")).exit_code, 2);
  }
  await f.setFields(item.id, {}, ["ado_rev"]);
  assert.equal((await f.command("export")).exit_code, 2);
  assert.equal(f.requests.filter((req) => req.method === "PATCH").length, 0);
});

test("dry-run still needs credentials and a host SDK; transport failures remain nonzero", async (t) => {
  const f = await fixture(t);
  f.env.ADO_TOKEN = "";
  assert.equal((await f.command("import", { dryRun: true })).exit_code, 2);
  f.env.ADO_TOKEN = "synthetic-token";
  await assert.rejects(f.command("import", { withoutSdk: true }), { code: "unknown_option", exitCode: 2 });
  const missingSdk = await f.command("import", {}, { withoutSdk: true });
  assert.equal(missingSdk.exit_code, 2);
  assert.match(missingSdk.error!, /requires a host-bound SDK/u);
  assert.equal(f.requests.length, 0);
  await f.disconnect();
  const failed = await f.command("import");
  assert.equal(failed.code, "ADO_REMOTE");
  assert.equal(JSON.stringify(failed).includes("synthetic-token"), false);
});

test("missing and malformed remote work items fail before importing documents", async (t) => {
  const f = await fixture(t);
  f.response("wiql", { workItems: [{ id: -1 }] });
  assert.equal((await f.command("import")).exit_code, 3);
  queryAzureIds(f, [1]);
  for (const remote of [{ ...workItem(), rev: 0 }, { ...workItem(), fields: null }, { ...workItem(), fields: "bad" }]) {
    f.response("workitemsbatch", { value: [remote] });
    assert.equal((await f.command("import")).exit_code, 3);
    assert.equal((await f.pm.listAllComplete()).items.length, 0);
  }
  const withoutRelations = workItem();
  delete withoutRelations.relations;
  f.response("workitemsbatch", { value: [withoutRelations] });
  assert.equal((await f.command("import")).ok, true);
});

test("batch and limit apply to real command reads; explicit WIQL is sent verbatim", async (t) => {
  const f = await fixture(t, Array.from({ length: 201 }, (_, index) => workItem(index + 1)));
  const result = await f.command("import", { limit: 201, dryRun: true, wiql: "SELECT [System.Id] FROM WorkItems" });
  assert.equal(result.ok, true);
  assert.equal(result.plans.length, 201);
  assert.equal(f.requests.filter((req) => req.path.includes("workitemsbatch")).length, 2);
  assert.deepEqual(f.requests[0]!.body, { query: "SELECT [System.Id] FROM WorkItems" });
  const limited = await f.host(["ado", "import", "--limit", "1", "--json"]);
  assert.equal(limited.code, 0, limited.stderr);
  assert.equal((await f.pm.listAllComplete()).items.length, 1);
});

test("new remote identities export their relations in the same invocation and default type is configurable", async (t) => {
  const f = await fixture(t, []);
  const parent = await f.pm.create({ title: "Parent", type: "Task" });
  await f.pm.create({ title: "Child", type: "Task", parent: parent.item.id });
  f.env.ADO_WORK_ITEM_TYPE = "User Story";
  assert.equal((await f.command("sync")).ok, true);
  assert.ok([...f.items.values()].some((item) => item.relations!.some((edge) => edge.rel === "System.LinkTypes.Hierarchy-Reverse")));
  assert.ok([...f.items.values()].every((item) => item.fields["System.WorkItemType"] === "User Story"));
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(snapshot(f.pmRoot), before);
  delete f.env.ADO_WORK_ITEM_TYPE;
  await f.pm.create({ title: "Default type", type: "Task" });
  const result = await f.command("export");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.items.get(3)!.fields["System.WorkItemType"], "Task");
});

test("remote relation additions import, local removals export, and remote removal refuses additive data loss", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  await f.command("import");
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Related", 2)], true);
  assert.equal((await f.command("sync", { limit: 1 })).ok, true);
  const a = (await f.pm.listAllComplete()).items.find((item) => item.ado_id === 1)!;
  assert.ok(a.dependencies!.length);
  f.items.get(1)!.relations = [];
  f.items.get(1)!.rev++;
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("sync", { limit: 1 })).code, "ADO_CONFLICT");
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.equal((await f.command("export", { dryRun: true })).code, "ADO_CONFLICT");
});

test("write failures and disappearing conflicts preserve the local item", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Local pending" });
  const before = snapshot(f.pmRoot);
  f.failWrite(400);
  assert.equal((await f.command("export")).exit_code, 3);
  assert.deepEqual(snapshot(f.pmRoot), before);
  f.failWrite(0); f.vanish();
  const result = await f.command("export");
  assert.equal(result.code, "ADO_CONFLICT");
  assert.equal(result.conflicts[0]!.remote_rev, null);
  assert.deepEqual(result.conflicts[0]!.fields.title, { local: "Local pending", remote: null });
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("actual CLI import/export/sync apply changes and dry-run preserves authoritative files and server log", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.host(["ado", "import", "--json"])).code, 0);
  const item = await row(f.pm);
  await f.pm.update(item.id, { description: "CLI local edit" });
  assert.equal((await f.host(["ado", "export", "--json"])).code, 0);
  assert.equal(f.items.get(1)!.fields["System.Description"], "CLI local edit");
  f.items.get(1)!.fields["System.Title"] = "CLI remote edit";
  f.items.get(1)!.rev++;
  assert.equal((await f.host(["ado", "sync", "--json"])).code, 0);
  assert.equal((await row(f.pm)).title, "CLI remote edit");
  await f.pm.update(item.id, { title: "Pending CLI edit" });
  const before = snapshot(f.pmRoot);
  const start = f.requests.length;
  for (const mode of ["import", "export", "sync"]) {
    const result = await f.host(["ado", mode, "--dry-run", "--limit", "1", "--json"]);
    assert.equal(result.code, mode === "import" ? 4 : 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.dry_run, true);
    if (mode === "import") {
      assert.equal(receipt.kind, "sync_conflict");
      assert.deepEqual(receipt.sync_conflict.fields.title, { base: "CLI remote edit", current: "Pending CLI edit" });
    }
    assert.deepEqual(snapshot(f.pmRoot), before);
  }
  assert.ok(f.requests.slice(start).every((req) => /wiql|workitemsbatch/u.test(req.path)));
});

test("relation export plans from the same refreshed snapshot as scalar export", async (t) => {
  const { f, rows } = await importedFixture(t, [workItem(1), workItem(2), workItem(3)]);
  const child = rowForAzure(rows, 1);
  const oldParent = rowForAzure(rows, 2), currentParent = rowForAzure(rows, 3);
  await f.pm.update(child.id, { parent: oldParent.id });
  const list = f.pm.listAllComplete.bind(f.pm);
  let retargeted = false;
  t.mock.method(f.pm, "listAllComplete", async (...args: Parameters<typeof list>) => {
    const read = await list(...args);
    if (!retargeted) {
      // Return the older list only after committing a real peer edit that the fence will capture.
      retargeted = true;
      await f.pm.update(child.id, { parent: currentParent.id });
    }
    return read;
  });
  const result = await f.observed("export", () => {});
  assert.ok(retargeted);
  const relatedWrites = f.requests.filter(({ method }) => method === "PATCH")
    .flatMap(({ body }) => body as JsonPatchOperation[])
    .filter(({ op, path }) => op === "add" && path === "/relations/-")
    .map(({ value }) => value as AdoRelation);
  assert.deepEqual(relatedWrites.filter(({ rel }) => rel === "System.LinkTypes.Hierarchy-Reverse"),
    [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 3)], "never dispatch the stale parent to Azure");
  assert.equal(result.ok, true, JSON.stringify(result));
});

test("relation-only export removals use revision-checked JSON Patch", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Related", 2)]);
  setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Related", 1)]);
  await f.command("import");
  for (const item of (await f.pm.listAllComplete()).items) await f.pm.update(item.id, { clearDeps: true });
  assert.equal((await f.command("export")).ok, true);
  assert.ok([...f.items.values()].every((item) => item.relations!.length === 0));
  assert.ok(f.requests.some((req) => Array.isArray(req.body) && (req.body as JsonPatchOperation[]).some((op) => op.op === "remove")));
});

test("creation relation races retain identities across export retries and report revisions and fields", async (t) => {
  const f = await fixture(t, []);
  const a = await f.pm.create({ title: "Unlinked A", type: "Task" });
  await f.pm.create({ title: "Unlinked B", type: "Task", parent: a.item.id });
  f.race();
  const result = await f.command("export");
  assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
  assertConflictRevisions(result, 1, 2);
  assert.ok(result.conflicts[0]!.fields.title);
  assert.ok(result.conflicts[0]!.fields.relations);
  await assertRetainedCreates(f, result);
});

test("Azure can omit empty relation collections in successful create responses and diagnostic reads", async (t) => {
  const f = await fixture(t, []);
  await f.pm.create({ title: "No relations", type: "Task" });
  f.omitRelations();
  assert.equal((await f.command("export")).ok, true);
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Pending" });
  const before = snapshot(f.pmRoot);
  f.afterBatch(async () => { if (f.items.get(1)!.rev === 2) delete f.items.get(1)!.relations; });
  f.race(); // The revision changes after planning, so the conflict needs a diagnostic read.
  const conflict = await f.command("export");
  assertUnchangedConflict(f, conflict, before);
  assert.equal(conflict.conflicts[0]!.stored_rev, 1);
  assert.equal(conflict.conflicts[0]!.remote_rev, 2);
  assert.equal(f.items.get(1)!.relations, undefined);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("command hierarchy failures have stable conflict receipts", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  await f.command("import");
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 2)]);
  setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 1)]);
  const result = await f.command("import");
  assert.equal(result.code, "ADO_CONFLICT");
  assert.equal(result.exit_code, 4);
  assert.match(result.error!, /cycle/u);
});

test("shared Azure state mappings retain an agreed local status and tags preserve commas", async (t) => {
  const f = await fixture(t);
  f.items.get(1)!.fields["System.Tags"] = "BLUE; With,Comma; blue";
  await f.command("import");
  const item = await row(f.pm);
  assert.deepEqual(item.tags, ["blue", "with,comma"]);
  await f.pm.update(item.id, { status: "blocked", blockedReason: "Waiting for fixture" });
  assert.equal((await f.command("export")).ok, true);
  assert.equal(f.items.get(1)!.fields["System.State"], "Active");
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("sync")).ok, true);
  assert.equal((await row(f.pm)).status, "blocked");
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("export refuses import-only filters instead of silently exporting a broader selection", async (t) => {
  const f = await fixture(t);
  for (const options of [{ wiql: "SELECT 1" }, { areaPath: "Project" }, { iterationPath: "Project" }]) {
    assert.equal((await f.command("export", options)).exit_code, 2);
    assert.equal(f.requests.length, 0);
  }
});

test("relation publication server error after creation retains identities across export retries", async (t) => {
  const f = await fixture(t, []);
  const parent = await f.pm.create({ title: "Pending parent", type: "Task" });
  await f.pm.create({ title: "Pending child", type: "Task", parent: parent.item.id });
  f.failPatch(500);
  const result = await f.command("export");
  assert.equal(result.code, "ADO_REMOTE");
  await assertRetainedCreates(f, result);
});

test("terminal states import and failed new relation imports do not persist a false sync base", async (t) => {
  const f = await fixture(t, [workItem(1, { "System.State": "Closed" })]);
  const imported = await f.command("import");
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal((await row(f.pm)).status, "closed");
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("import")).ok, true);
  assert.deepEqual(snapshot(f.pmRoot), before);
  f.items.get(1)!.fields["System.State"] = "Active";
  f.items.get(1)!.rev++;
  assert.equal((await f.command("import")).ok, true);
  f.items.get(1)!.fields["System.State"] = "Closed";
  f.items.get(1)!.rev++;
  const closedAgain = await f.command("import");
  assert.equal(closedAgain.ok, true, JSON.stringify(closedAgain));
  assert.equal((await row(f.pm)).status, "closed");
  f.items.set(2, workItem(2));
  setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 2)]);
  assert.equal((await f.command("import")).code, "ADO_CONFLICT");
  const failed = (await f.pm.listAllComplete()).items.find((item) => item.ado_id === 2)!;
  assert.equal(failed.ado_sync_base, undefined);
  f.items.get(2)!.relations = [];
  const recovered = await f.command("import");
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.ok((await f.pm.listAllComplete()).items.find((item) => item.ado_id === 2)!.ado_sync_base);
});

/** Verify durable SDK links/history before retrying a partially completed export. */
async function assertRetainedCreates(f: Awaited<ReturnType<typeof fixture>>, result: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["command"]>>) {
  const created = result.plans.filter((plan) => plan.action === "create_remote");
  assert.ok(created.length > 0);
  const linked = (await f.pm.listAllComplete()).items;
  for (const plan of created) {
    const item = linked.find((candidate) => candidate.ado_id === plan.ado_id)!;
    assert.ok(item, "successful creates must be linked before the run stops");
    assert.equal(item.ado_rev, undefined, "creation identity alone does not acknowledge read-back agreement");
    assert.equal(item.ado_project, "Project");
    assert.equal(item.ado_org_url, f.org);
    assert.equal(item.ado_url, `${f.org}/_apis/wit/workItems/${plan.ado_id}`);
    assert.equal(item.ado_sync_base, undefined, "partial publication must not invent a shared base");
    assert.deepEqual(plan.linked_fields, ["ado_id", "ado_project", "ado_org_url", "ado_url"]);
    const history = readFileSync(join(f.pmRoot, "history", `${item.id}.jsonl`), "utf8");
    assert.match(history, /bulk-item-transaction ado-sync-/u);
    assert.match(history, /"path":"\/metadata\/ado_id"/u);
  }
  const count = f.items.size;
  await f.command("export");
  assert.equal(f.items.size, count, "retry must not allocate another work item");
  const posts = f.requests.filter((req) => req.method === "POST" && req.path.includes("/workitems/"));
  assert.equal(posts.length, created.length, "exactly one remote create per exported local item across both runs");
  for (const plan of created) assert.equal((await f.pm.listAllComplete()).items.filter((item) => item.ado_id === plan.ado_id).length, 1);
}

test("another entry's 412 retains created identity across export retries and preserves the existing linked item", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const existing = await row(f.pm);
  await f.pm.update(existing.id, { title: "Pending linked edit" });
  await f.pm.create({ title: "New unlinked item", type: "Task" });
  const before = Object.fromEntries(Object.entries(snapshot(f.pmRoot)).filter(([key]) => key.includes(existing.id)));
  f.race();
  const result = await f.command("export");
  assert.equal(result.code, "ADO_CONFLICT");
  await assertRetainedCreates(f, result);
  assert.equal(f.items.size, 2, "the one new local item creates exactly one remote work item");
  assert.deepEqual(Object.fromEntries(Object.entries(snapshot(f.pmRoot)).filter(([key]) => key.includes(existing.id))), before);
});

test("planning three linked pairs reads the real SDK tracker once", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2), workItem(3)]);
  assert.equal((await f.command("import")).ok, true);
  const reader = PmClient.prototype.listAllComplete;
  let reads = 0;
  t.mock.method(PmClient.prototype, "listAllComplete", function (this: PmClient, ...args: Parameters<typeof reader>) {
    reads++;
    return reader.apply(this, args);
  });
  const before = snapshot(f.pmRoot);
  const result = await f.command("sync", { dryRun: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.plans.length, 3);
  assert.equal(reads, 1, "planning must reuse its initial complete tracker snapshot");
  assert.deepEqual(snapshot(f.pmRoot), before);
});

// Resolution regressions share the real SDK tracker and revision-checking HTTP fixture.
import { loadResolutionSdk, validateResolutionPlan, runResolutionCommand } from "../resolution.ts";

/** Bind decisions to the existing non-git tracker and REST transport. */
function resolver(f: Awaited<ReturnType<typeof fixture>>, observer?: ResolutionObserver) {
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  return new AdoResolutionService(f.pmRoot, "fixture-agent", f.pm, new AdoClient(config, transport), config, runtimeSdk, observer);
}

/** Choose each differing value explicitly, with a selectable winning snapshot. */
function choices(plan: ResolutionPlan, take: "local" | "remote" = "local"): ResolutionPlan {
  return { ...plan, choices: plan.fields.filter((field) => field.local !== field.remote).map(({ field }) => ({ field, take })) };
}

/** Apply reviewed decisions twice and retain the exact native snapshot on replay. */
async function assertAppliedReplay(f: Awaited<ReturnType<typeof fixture>>, service: AdoResolutionService, plan: ResolutionPlan): Promise<void> {
  assert.equal((await service.apply(plan)).ok, true);
  await assertReplayUnchanged(f, service, plan);
}

/** Replay a settled decision and compare authoritative tracker bytes. */
async function assertReplayUnchanged(f: SyncFixture, service: AdoResolutionService, plan: ResolutionPlan) {
  const before = snapshot(f.pmRoot);
  assert.equal((await service.apply(plan)).replayed, true);
  assert.deepEqual(snapshot(f.pmRoot), before);
}

test("resolution plans bind two writers, refuse incomplete decisions before writes and replay without history changes", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Local decision" });
  f.items.set(1, JSON.parse(readFileSync(join(repo, "test/fixtures/resolutions/revision-2.json"), "utf8")) as AdoWorkItem);
  const service = resolver(f);
  const before = snapshot(f.pmRoot);
  const plan = await service.plan(item.id);
  assert.deepEqual(snapshot(f.pmRoot), before, "preview is read-only");
  assert.equal(plan.fields.length, 8);
  assert.equal(plan.fields.find((field) => field.field === "title")!.conflict, true);
  assert.equal(JSON.stringify(plan).includes("Local decision"), false);
  const patches = () => f.requests.filter((req) => req.method === "PATCH").length;
  await assert.rejects(service.apply(plan), { code: "invalid_choices" });
  const complete = choices(plan);
  for (const choice of [ [...complete.choices, complete.choices[0]!], [{ field: "unknown", take: "local" }],
    complete.choices.map((c) => ({ ...c, take: "both" })) ]) {
    await assert.rejects(service.apply({ ...plan, choices: choice }), { code: "invalid_choices" });
  }
  assert.equal(patches(), 0);
  assert.deepEqual(snapshot(f.pmRoot), before);
  const secondWriter = new PmClient({ pmRoot: f.pmRoot, author: "fixture-agent" });
  await secondWriter.comments(item.id, { add: "Second local writer" });
  const second = snapshot(f.pmRoot);
  await assert.rejects(service.apply(complete), { code: "stale_local" });
  assert.deepEqual(snapshot(f.pmRoot), second);
  assert.equal(patches(), 0);
  const fresh = choices(await service.plan(item.id));
  f.items.get(1)!.rev++;
  const remoteBefore = structuredClone(f.items.get(1));
  await assert.rejects(service.apply(fresh), { code: "stale_remote" });
  assert.deepEqual(snapshot(f.pmRoot), second);
  assert.deepEqual(f.items.get(1), remoteBefore);
  assert.equal(patches(), 0);
  const current = choices(await service.plan(item.id));
  const applied = await service.apply(current);
  assert.equal(applied.replayed, false);
  assert.equal(f.items.get(1)!.fields["System.Title"], "Local decision");
  assert.equal((await row(f.pm)).title, "Local decision");
  const after = snapshot(f.pmRoot);
  assert.equal((await service.apply(current)).replayed, true);
  assert.equal(patches(), 1);
  assert.deepEqual(snapshot(f.pmRoot), after);
});

test("remote field choices and same-value plans commit once; malformed coordinates refuse safely", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  const service = resolver(f);
  const same = await service.plan(item.id);
  assert.ok(same.fields.every((field) => !field.conflict));
  assert.equal((await service.apply(same)).ok, true);
  await f.pm.update(item.id, { title: "Local" });
  f.items.get(1)!.fields["System.Title"] = "Remote";
  f.items.get(1)!.rev++;
  const plan = choices(await service.plan(item.id), "remote");
  assert.equal((await service.apply(plan)).ok, true);
  assert.equal((await row(f.pm)).title, "Remote");
  assert.equal(f.requests.filter((req) => req.method === "PATCH").length, 0);
  const refusalBefore = snapshot(f.pmRoot), refusalRequests = f.requests.length;
  for (const normalization of ["pm-ado/fields/future", null, 1]) await assert.rejects(service.apply({ ...plan, normalization }), { code: "invalid_plan" });
  for (const invalid of [null, [], {}, { ...plan, schema: "future" }, { ...plan, fields: [] },
    { ...plan, remote: { ...plan.remote, id: 0 } }, { ...plan, local: { id: item.id, revision: "wrong" } },
    { ...plan, fields: plan.fields.map((field) => ({ ...field, base: "wrong" })) },
    { ...plan, fields: [null, ...plan.fields.slice(1)] }, { ...plan, fields: plan.fields.map(() => plan.fields[0]) },
    { ...plan, mapping: 5 }, { ...plan, choices: [null] }, { ...plan, scope: { ...plan.scope, org: "legacy" } }]) {
    assert.throws(() => validateResolutionPlan(invalid), ResolutionRefusal);
    await assert.rejects(service.apply(invalid), ResolutionRefusal);
  }
  assert.deepEqual(snapshot(f.pmRoot), refusalBefore); assert.equal(f.requests.length, refusalRequests);
});

test("portable choices reject scope changes, edited digests, missing links and REST races", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const service = resolver(f);
  await assert.rejects(service.plan("absent"), { code: "scope" });
  const unlinked = await f.pm.create({ title: "Unlinked", type: "Task" });
  await assert.rejects(service.plan(unlinked.item.id), { code: "scope" });
  const item = (await f.pm.listAllComplete()).items.find((row) => row.ado_id === 1)!;
  await f.pm.update(item.id, { title: "Local edit" });
  const plan = choices(await service.plan(item.id));
  await assert.rejects(service.apply({ ...plan, scope: { ref: "0".repeat(64) } }), { code: "scope" });
  const edited = structuredClone(plan);
  edited.fields[0]!.conflict = !edited.fields[0]!.conflict;
  await assert.rejects(service.apply(edited), { code: "invalid_plan" });
  const before = snapshot(f.pmRoot);
  f.race();
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  assert.equal((await row(f.pm)).title, "Local edit");
  assert.ok((await row(f.pm)).ado_resolution_intent);
  f.omit();
  await assert.rejects(service.plan(item.id), { code: "stale_remote" });
});

test("resolution commands save core Plan bodies and render JSON/TOON without git", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "CLI decision" });
  const overrides = { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot };
  const planned = await f.host(["ado", "resolve-plan", "--item", item.id, "--save", "--json"], overrides);
  assert.equal(planned.code, 0, planned.stderr + planned.stdout);
  const saved = JSON.parse(planned.stdout) as { plan_id: string; plan: ResolutionPlan };
  const plan = choices(saved.plan);
  await f.pm.update(saved.plan_id, { body: JSON.stringify(plan) });
  const applied = await f.host(["ado", "resolve-apply", "--plan", saved.plan_id, "--json"], overrides);
  assert.equal(applied.code, 0, applied.stderr + applied.stdout);
  const portable = join(f.pmRoot, "decision.json");
  writeFileSync(portable, JSON.stringify(plan));
  const replayed = await f.host(["ado", "resolve-apply", "--artifact", portable, "--json"], overrides);
  assert.equal(replayed.code, 0, replayed.stdout + replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).replayed, true);
  const toon = await f.host(["ado", "resolve-plan", "--item", item.id], overrides);
  assert.equal(toon.code, 0, toon.stderr);
  assert.match(toon.stdout, /schema:.*pm-ado\/resolution\/2/u);
  assert.equal((await f.host(["ado", "resolve-plan", "--json"], overrides)).code, 2, "pm refuses a call without the needed --item");
  for (const args of [["ado", "resolve-plan", "--item", " "], ["ado", "resolve-apply"],
    ["ado", "resolve-apply", "--plan", saved.plan_id, "--artifact", portable]]) {
    assert.equal((await f.host([...args, "--json"], overrides)).code, 4);
  }
  writeFileSync(portable, "{");
  assert.equal((await f.host(["ado", "resolve-apply", "--artifact", portable, "--json"])).code, 4);
  assert.equal((await f.host(["ado", "resolve-plan", "--item", item.id, "--json"], { ADO_TOKEN: "" })).code, 4);
});

test("resolution writes use pm's author precedence", async (t) => {
  for (const [expected, environment, option] of [
    ["agent-a", undefined, undefined],
    ["harness:codex", undefined, undefined],
    ["env-agent", "env-agent", undefined],
    ["option-agent", "env-agent", "option-agent"],
  ] as const) await t.test(expected, async (sub) => {
    const { f, item } = await importedFixture(sub);
    const settings = await runtimeSdk.readSettings(f.pmRoot);
    await runtimeSdk.writeSettings(f.pmRoot, { ...settings, author_default: environment === undefined ? expected : "agent-a" });
    if (environment === undefined) delete f.env.PM_AUTHOR;
    else f.env.PM_AUTHOR = environment;
    const author = option === undefined ? [] : ["--author", option];
    advanceAzureFields(f, 1, { "System.Title": "Reviewed remote change" });
    const planned = await f.host([...author, "ado", "resolve-plan", "--item", item.id, "--save", "--json"]);
    assert.equal(planned.code, 0, planned.stdout + planned.stderr);
    const { plan, plan_id } = JSON.parse(planned.stdout) as { plan: ResolutionPlan; plan_id: string };
    const artifact = join(f.root, "decision.json");
    writeFileSync(artifact, JSON.stringify(choices(plan, "remote")));
    const applied = await f.host([...author, "ado", "resolve-apply", "--artifact", artifact, "--json"]);
    assert.equal(applied.code, 0, applied.stdout + applied.stderr);
    assert.equal((await f.pm.get(item.id)).item.title, "Reviewed remote change");
    const history = await runtimeSdk.readHistorySnapshot(runtimeSdk.getHistoryPath(f.pmRoot, item.id), item.id);
    assert.equal(history.entries.at(-1)?.author, expected);
    const savedHistory = await runtimeSdk.readHistorySnapshot(runtimeSdk.getHistoryPath(f.pmRoot, plan_id), plan_id);
    assert.equal(savedHistory.entries[0]?.author, expected);
  });
});

test("import, export and sync write with the project author", async (t) => {
  const f = await fixture(t);
  const settings = await runtimeSdk.readSettings(f.pmRoot);
  await runtimeSdk.writeSettings(f.pmRoot, { ...settings, author_default: "harness:codex" });
  delete f.env.PM_AUTHOR;
  const imported = await f.host(["ado", "import", "--json"]);
  assert.equal(imported.code, 0, imported.stdout + imported.stderr);
  const item = await row(f.pm);
  const historyPath = runtimeSdk.getHistoryPath(f.pmRoot, item.id);
  const importedHistory = (await runtimeSdk.readHistorySnapshot(historyPath, item.id)).entries;
  assert.equal(importedHistory[0]?.author, "harness:codex");
  assert.equal(importedHistory.at(-1)?.author, "harness:codex");
  await f.pm.update(item.id, { title: "Local title to export" });
  const exported = await f.host(["ado", "export", "--json"]);
  assert.equal(exported.code, 0, exported.stdout + exported.stderr);
  assert.equal(f.items.get(1)?.fields["System.Title"], "Local title to export");
  assert.equal((await runtimeSdk.readHistorySnapshot(historyPath, item.id)).entries.at(-1)?.author, "harness:codex");
  advanceAzureFields(f, 1, { "System.Title": "Remote title to sync" });
  const synced = await f.host(["ado", "sync", "--json"]);
  assert.equal(synced.code, 0, synced.stdout + synced.stderr);
  assert.equal((await f.pm.get(item.id)).item.title, "Remote title to sync");
  assert.equal((await runtimeSdk.readHistorySnapshot(historyPath, item.id)).entries.at(-1)?.author, "harness:codex");
});

test("resolution handlers expose typed refusal remedies and core Plan artifacts through the host SDK", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  const preview = await f.command("resolve-plan", { item: item.id }) as unknown as { ok: boolean; plan: ResolutionPlan };
  assert.equal(preview.ok, true);
  const saved = await saveResolutionPlan(f, item.id);
  assert.ok(saved.plan_id);
  assert.equal((await f.command("resolve-apply", { plan: saved.plan_id })).ok, true);
  const portable = join(f.pmRoot, "artifact.json");
  writeFileSync(portable, JSON.stringify(preview.plan));
  assert.equal((await f.command("resolve-apply", { artifact: portable })).ok, true);
  writeFileSync(portable, "{");
  assert.equal((await f.command("resolve-apply", { artifact: portable })).code, "invalid_plan");
  assert.equal((await f.command("resolve-apply", { artifact: "missing.json" })).code, "apply_failed");
  await assert.rejects(f.command("resolve-plan"), { code: "missing_required_option" });
  // A caller without the host gets the refusal of the package.
  const direct = { pm_root: f.pmRoot, args: [], global: {}, options: {}, sdk: { client: f.pm } } as unknown as Parameters<typeof runResolutionCommand>[0];
  const environment = process.env;
  process.env = { ...environment, ...f.env };
  try { assert.match(JSON.stringify(await runResolutionCommand(direct, "plan")), /Supply --item with one linked pm item ID/u); } finally { process.env = environment; }
  assert.equal((await f.command("resolve-apply")).code, "configuration");
  assert.equal((await f.command("resolve-plan", { item: item.id }, { withoutSdk: true })).code, "configuration");
  f.env.ADO_STATUS_MAP = "{";
  assert.equal((await f.command("resolve-plan", { item: item.id })).code, "configuration");
  delete f.env.ADO_STATUS_MAP;
  f.env.ADO_TOKEN = "";
  assert.equal((await f.command("resolve-plan", { item: item.id })).code, "configuration");
});

test("resolution preserves agreed status aliases and validates scalar schema before an Azure patch", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  const service = resolver(f);
  await f.pm.update(item.id, { status: "blocked", blockedReason: "Fixture prerequisite" });
  await f.command("export");
  const plan = await service.plan(item.id);
  assert.equal(plan.fields.find((field) => field.field === "status")!.local, plan.fields.find((field) => field.field === "status")!.remote);
  assert.equal((await service.apply(plan)).ok, true);
  await f.setFields(item.id, {}, ["ado_sync_base"]);
  const legacy = choices(await service.plan(item.id), "remote");
  assert.ok(legacy.fields.every((field) => field.base === null));
  assert.equal((await service.apply(legacy)).ok, true);
  assert.deepEqual(JSON.parse(String((await row(f.pm)).ado_sync_base)).relations, [], "actual equal graph read-backs establish relation agreement");
  assert.equal((await f.command("sync")).ok, true, "existing sync can establish the complete base after scalar resolution");
  const former = await service.plan(item.id);
  await f.pm.update(item.id, { description: "Later decision" });
  assert.equal((await service.apply(choices(await service.plan(item.id)))).ok, true);
  // The immutable history receipt permits older successful plans to replay too.
  assert.equal((await service.apply(legacy)).replayed, true);
  await assert.rejects(service.apply(former), { code: "stale_local" });
  await f.setFields(item.id, { ado_org_url: "https://dev.azure.com/other" });
  await assert.rejects(service.plan(item.id), { code: "scope" });
});

test("resolution clears empty assignees and sanitizes local validation or transport failures", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  const service = resolver(f);
  delete f.items.get(1)!.fields["System.AssignedTo"];
  f.items.get(1)!.rev++;
  const empty = choices(await service.plan(item.id), "remote");
  assert.equal((await service.apply(empty)).ok, true);
  assert.equal((await row(f.pm)).assignee, undefined);
  await f.pm.update(item.id, { title: "Pending" });
  const plan = choices(await service.plan(item.id));
  f.failPatch(500);
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  delete f.env.PM_AUTHOR;
  assert.equal((await f.command("resolve-plan", { item: item.id })).ok, true, "read-only planning does not need a mutation author");
  assert.equal(typeof runtimeSdk.mutateItemWithHistoryContext, "function");
  for (const value of [undefined, null, "failed", { code: "OTHER" }]) assert.equal(ResolutionRefusal.from(value).code, "apply_failed");
  for (const code of ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"]) {
    assert.equal(ResolutionRefusal.from(Object.assign(new Error("Missing SDK"), { code })).code, "configuration");
  }
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  assert.doesNotThrow(() => new AdoResolutionService(f.pmRoot, "fixture-agent", f.pm, new AdoClient(config, transport), config));
  assert.doesNotThrow(() => new AdoResolutionService(f.pmRoot, "fixture-agent", f.pm, new AdoClient(config, transport), config, undefined));
  assert.throws(() => loadResolutionSdk([]), { code: "configuration" });
  assert.throws(() => loadResolutionSdk(["relative"]), { code: "configuration" });
  assert.equal(typeof loadResolutionSdk([join(tmpdir(), "ado-sdk-unavailable", "module.js"), import.meta.url]).readSettings, "function");
  assert.equal(typeof loadResolutionSdk([join(repo, "package.json")]).readSettings, "function");
});


test("resolution applies terminal and reopen lifecycle evidence while keeping graph metadata", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  const service = resolver(f);
  f.items.get(1)!.fields["System.State"] = "Closed";
  f.items.get(1)!.rev++;
  assert.equal((await service.apply(choices(await service.plan(item.id), "remote"))).ok, true);
  const closed = await row(f.pm);
  assert.equal(closed.status, "closed");
  assert.ok(closed.completed_at);
  assert.equal(closed.close_reason, "Azure conflict resolution");
  f.items.get(1)!.fields["System.State"] = "New";
  f.items.get(1)!.rev++;
  assert.equal((await service.apply(choices(await service.plan(item.id), "remote"))).ok, true);
  const reopened = await row(f.pm);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.closed_at, undefined);
  assert.equal(reopened.completed_at, undefined);
  assert.equal(reopened.close_reason, undefined);
});


test("resolution digests use portable Unicode key ordering and ignore object insertion order", () => {
  const expected = createHash("sha256").update('{"nested":{"z":1,"ä":2},"z":1,"ä":2}').digest("hex");
  assert.equal(resolutionDigest({ ä: 2, z: 1, nested: { ä: 2, z: 1 } }), expected);
  assert.equal(resolutionDigest({ nested: { z: 1, ä: 2 }, z: 1, ä: 2 }), expected);
  assert.deepEqual(localValues({ title: "T", status: "open", priority: 2, tags: ["ä", "z"] } as Parameters<typeof localValues>[0]).tags, ["z", "ä"]);
});

test("resolution recovery settles after lease expiry following PATCH without a second PATCH", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Reviewed lease recovery" });
  const service = resolver(f);
  const plan = choices(await service.plan(item.id));
  const sdk = runtimeSdk;
  let recorded: Record<string, unknown> | undefined;
  f.afterPatch(async () => {
    const raw = (await f.pm.get(item.id, { depth: "full" })).item.ado_resolution_intent;
    if (typeof raw === "string") recorded = JSON.parse(raw) as Record<string, unknown>;
    const lockPath = join(f.pmRoot, "locks", `${item.id}.lock`);
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    writeFileSync(lockPath, JSON.stringify({ ...lock, created_at: "2000-01-01T00:00:00Z", ttl_seconds: 1 }));
    const peer = await sdk.acquireLockLease(f.pmRoot, item.id, 1, "fixture-peer", true);
    await peer.release();
  });
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  assert.ok(recorded, "intent must be durable before Azure is called");
  const patch = f.requests.find((request) => request.method === "PATCH")!.body;
  assert.deepEqual(recorded.patch, patch, "durable intent contains the exact wire PATCH");
  assert.equal(recorded.local_revision, plan.local.revision);
  assert.equal(recorded.remote_revision, plan.remote.revision);
  assert.equal(recorded.expected_remote_revision, plan.remote.revision + 1);
  assert.equal((await row(f.pm)).ado_resolution_receipt, undefined);
  assert.ok((await row(f.pm)).ado_resolution_intent);
  assert.equal(f.items.get(1)!.rev, plan.remote.revision + 1);
  const recovered = await assertRecoveredPatch(f, plan);
  assert.equal((await row(f.pm)).ado_resolution_intent, undefined);
  assert.equal((await row(f.pm)).ado_resolution_receipt, recovered.decision);
  const settled = snapshot(f.pmRoot);
  assert.equal((await resolver(f).apply(plan)).replayed, true);
  assert.deepEqual(snapshot(f.pmRoot), settled);
});

test("resolution recovery settles after a real tracker write failure following PATCH", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Reviewed write recovery" });
  const service = resolver(f);
  const plan = choices(await service.plan(item.id));
  const located = await runtimeSdk.locateItem(f.pmRoot, item.id);
  assert.ok(located);
  const parent = dirname(located.itemPath);
  const mode = statSync(parent).mode & 0o777;
  let prepared = false;
  f.afterPatch(async () => {
    prepared = typeof (await f.pm.get(item.id, { depth: "full" })).item.ado_resolution_intent === "string";
    chmodSync(parent, 0o500);
  });
  try { await assert.rejects(service.apply(plan), { code: "ado_partial_apply" }); }
  finally { chmodSync(parent, mode); }
  assert.equal(prepared, true, "tracker intent predates the failed settlement write");
  assert.equal((await row(f.pm)).ado_resolution_receipt, undefined);
  const recovered = await assertRecoveredPatch(f, plan);
  assert.equal((await row(f.pm)).ado_rev, plan.remote.revision + 1);
  const history = readFileSync(join(f.pmRoot, "history", `${item.id}.jsonl`), "utf8");
  assert.match(history, /ado_resolution_prepare/u);
  assert.match(history, /Settle Azure resolution/u);
});

test("resolution saved Plan body and history contain no organization, project or credential-shaped values", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  const token = `${"a".repeat(75)}AZDO${"b".repeat(5)}`;
  f.env.ADO_TOKEN = token;
  const saved = await saveResolutionPlan(f, item.id);
  assert.equal(saved.plan.schema, "pm-ado/resolution/2");
  assert.deepEqual(Object.keys(saved.plan.scope), ["ref"]);
  const body = String((await f.pm.get(saved.plan_id, { depth: "full" })).item.body);
  const history = readFileSync(join(f.pmRoot, "history", `${saved.plan_id}.jsonl`), "utf8");
  for (const persisted of [body, history]) {
    for (const forbidden of [f.org, f.env.ADO_PROJECT!, token, Buffer.from(`:${token}`).toString("base64")]) {
      assert.equal(persisted.includes(forbidden), false, "saved Plan persistence must contain only opaque scope coordinates");
    }
    assert.doesNotMatch(persisted, /\b[A-Za-z0-9]{75}AZDO[A-Za-z0-9]{5}\b|\b[A-Za-z0-9]{52}\b|Basic [A-Za-z0-9+/=]+/u);
  }
});

test("resolution recovery recognizes an applied PATCH despite an error response and fences ambiguous drift", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Ambiguous response" });
  const service = resolver(f);
  const plan = choices(await service.plan(item.id));
  f.afterPatchStatus(500);
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  const pending = await row(f.pm);
  const expected = plan.remote.revision + 1;
  const peer = await runtimeSdk.acquireLockLease(f.pmRoot, item.id, 60, "fixture-peer");
  const previousWait = process.env.PM_LOCK_WAIT_MS;
  process.env.PM_LOCK_WAIT_MS = "0";
  try { await assert.rejects(resolver(f).apply(plan), { code: "ado_partial_apply" }); }
  finally {
    if (previousWait === undefined) delete process.env.PM_LOCK_WAIT_MS;
    else process.env.PM_LOCK_WAIT_MS = previousWait;
    await peer.release();
  }
  assert.equal(f.items.get(1)!.rev, expected);
  const applied = structuredClone(f.items.get(1)!);
  delete f.items.get(1)!.fields["System.History"];
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  f.items.set(1, structuredClone(applied));
  f.items.get(1)!.fields["System.Title"] = "Different outcome";
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  f.items.set(1, structuredClone(applied));
  f.items.get(1)!.rev++;
  await assert.rejects(service.apply(plan), (error: unknown) => error instanceof ResolutionRefusal &&
    error.code === "ado_partial_apply" && error.remedy.includes(`Azure revision ${expected}`) && error.remedy.includes("SAME"));
  f.items.set(1, applied);
  assert.equal((await service.apply(plan)).ok, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
  assert.ok(pending.ado_resolution_intent);
});

test("resolution recovery refuses changed local context and substituted intents", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Pending intent" });
  const service = resolver(f);
  const plan = choices(await service.plan(item.id));
  f.failPatch(500);
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  const raw = String((await row(f.pm)).ado_resolution_intent);
  const intent = JSON.parse(raw) as Record<string, unknown>;
  const different = structuredClone(plan);
  different.choices = different.choices.map((choice) => ({ ...choice, take: "remote" }));
  await assert.rejects(service.apply(different), { code: "ado_partial_apply" });
  for (const invalid of ["{", "null", JSON.stringify({ ...intent, values: {} }),
    ...[undefined, null, 1, [], {}, { ...intent.remote_values as Record<string, unknown>, title: "unreviewed" }].map((remote_values) => JSON.stringify({ ...intent, remote_values })),
    JSON.stringify({ ...intent, patch: [] }), JSON.stringify({ ...intent, expected_remote_revision: 0 }), JSON.stringify({ ...intent, plan_id: "invalid" })]) {
    await f.setFields(item.id, { ado_resolution_intent: invalid });
    await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  }
  await f.setFields(item.id, { ado_resolution_intent: raw });
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  await f.pm.comments(item.id, { add: "Another writer changed context after prepare" });
  const before = snapshot(f.pmRoot);
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("resolution recovery serializes two writers using the same prepared decision", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Concurrent reviewed decision" });
  const plan = choices(await resolver(f).plan(item.id));
  const results = await Promise.allSettled([resolver(f).apply(plan), resolver(f).apply(plan)]);
  assert.ok(results.some((result) => result.status === "fulfilled" && result.value.ok));
  for (const result of results) if (result.status === "rejected") {
    assert.ok(["ado_partial_apply", "apply_failed"].includes((result.reason as ResolutionRefusal).code), String(result.reason));
    assert.equal((result.reason as ResolutionRefusal).exitCode, 4);
  }
  assert.equal((await resolver(f).apply(plan)).replayed, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("resolution recovery reports a retryable agreement race after a peer replays the same decision", async (t) => {
  const { f, item, peer, plan } = await peerAgreementFixture(t);
  // Settlement has released its lease. The first writer currently owns a
  // read-back fence, and the replay can advance agreement before it publishes.
  const peerAgreed = afterResolutionReceipt(f, async () => {
      const replay = await peer.apply(plan);
      assert.equal(replay.replayed, true);
  });
  await assert.rejects(resolver(f).apply(plan), { code: "ado_partial_apply", exitCode: 4 });
  assert.ok(peerAgreed());
  const agreed = snapshot(f.pmRoot);
  assert.equal((await peer.apply(plan)).replayed, true);
  assert.deepEqual(snapshot(f.pmRoot), agreed);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("resolution recovery keeps a peer agreement followed by a local edit classified as stale_local", async (t) => {
  const { f, item, peer, plan } = await peerAgreementFixture(t);
  // The peer replays the matching agreement and then changes an unrelated field
  // before the first writer's read-back fence is checked.
  const peerEdited = afterResolutionReceipt(f, async () => {
      assert.equal((await peer.apply(plan)).replayed, true);
      await f.pm.update(item.id, { title: "Local edit after the agreement" });
  });
  await assert.rejects(resolver(f).apply(plan), (error: unknown) => {
    assert.notEqual((error as { code?: string }).code, "ado_partial_apply", "a mixed conflict must not be reported as retryable");
    return true;
  });
  assert.ok(peerEdited());
  assert.equal((await row(f.pm)).title, "Local edit after the agreement");
});

test("resolution recovery keeps an edit during the agreement write classified as stale_local", async (t) => {
  const { f, item, peer, plan } = await peerAgreementFixture(t);
  const update = NativeWriteFence.prototype.update;
  let peerEdited = false;
  t.mock.method(NativeWriteFence.prototype, "update", async function (this: NativeWriteFence, ...args: Parameters<typeof update>) {
    if (!peerEdited) {
      assert.equal(args[1].message, "Azure read-back agreement");
      // The caller has checked its full fence. Interleave before update projects the conflict.
      peerEdited = true;
      assert.equal((await peer.apply(plan)).replayed, true);
      await f.pm.update(item.id, { title: "Local edit during the agreement write" });
    }
    return update.apply(this, args);
  });
  await assert.rejects(resolver(f).apply(plan), { code: "stale_local", exitCode: 4 });
  assert.ok(peerEdited);
  assert.equal((await row(f.pm)).title, "Local edit during the agreement write");
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("resolution recovery handles a peer settling between prepare and settlement", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Peer settlement" });
  const plan = choices(await resolver(f).plan(item.id));
  let peerSettled = false;
  const result = await resolver(f, async (event) => {
    assert.equal(event.phase, "prepared");
    peerSettled = (await resolver(f).apply(plan)).ok;
  }).apply(plan);
  assert.equal(peerSettled, true);
  assert.equal(result.replayed, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("resolution recovery settles local-only decisions and rejects altered PATCH outcomes", async (t) => {
  const { f, item } = await importedFixture(t);
  advanceAzureFields(f, 1, { "System.Title": "Remote selected" });
  const plan = choices(await resolver(f).plan(item.id), "remote");
  const located = await runtimeSdk.locateItem(f.pmRoot, item.id);
  assert.ok(located);
  const parent = dirname(located.itemPath);
  const mode = statSync(parent).mode & 0o777;
  let failed = false;
  const service = resolver(f, async () => {
    if (!failed) { failed = true; chmodSync(parent, 0o500); }
  });
  try { await assert.rejects(service.apply(plan), { code: "ado_partial_apply" }); }
  finally { chmodSync(parent, mode); }
  assert.equal((await resolver(f).apply(plan)).ok, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
  await f.pm.update(item.id, { title: "Reviewed new title" });
  const exportPlan = choices(await resolver(f).plan(item.id));
  f.afterPatch(async (remote) => { remote.fields["System.Title"] = "Process rule changed title"; });
  await assert.rejects(resolver(f).apply(exportPlan), { code: "ado_partial_apply" });
  assert.equal((await row(f.pm)).ado_rev, exportPlan.remote.revision);
  f.items.get(1)!.fields["System.Title"] = "Reviewed new title";
  assert.equal((await resolver(f).apply(exportPlan)).ok, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
  assert.equal(ResolutionRefusal.from(new RevisionConflict(1, 1, undefined)).code, "stale_remote");
});

test("resolution recovery refuses an intent replaced by another writer between phases", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const item = await row(f.pm);
  await f.pm.update(item.id, { title: "Guard prepared intent" });
  const plan = choices(await resolver(f).plan(item.id));
  const service = resolver(f, async () => {
    const raw = String((await row(f.pm)).ado_resolution_intent);
    await f.setFields(item.id, { ado_resolution_intent: JSON.stringify(JSON.parse(raw), null, 2) });
  });
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
});


test("SDK lookup resolves custom nested type folders and keeps the whole-document guard without git", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.pm.schemaAddType("Delivery", { folder: "planning/deliveries" });
  await f.pm.update(item.id, { type: "Delivery", body: "Whole document guard includes this body." });
  const sdk = loadResolutionSdk();
  const settings = await sdk.readSettings(f.pmRoot);
  const located = await sdk.locateItem(f.pmRoot, item.id, settings.id_prefix, settings.item_format,
    sdk.resolveItemTypeRegistry(settings, sdk.getActiveExtensionRegistrations()).type_to_folder);
  assert.ok(located);
  const document = (await sdk.readLocatedItem(located, { schema: settings.schema })).document;
  const before = snapshot(f.pmRoot);
  const result = await f.host(["ado", "resolve-plan", "--item", item.id, "--json"],
    { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot });
  assert.equal(result.code, 0, result.stderr);
  const planned = JSON.parse(result.stdout) as { ok: boolean; plan: ResolutionPlan };
  assert.equal(planned.ok, true, result.stdout);
  assert.equal(planned.plan.local.revision, resolutionDigest(document));
  assert.deepEqual(snapshot(f.pmRoot), before);
  await f.pm.update(item.id, { body: "A later body edit invalidates this decision." });
  const changed = snapshot(f.pmRoot);
  await assert.rejects(resolver(f).apply(choices(planned.plan)), { code: "stale_local" });
  assert.deepEqual(snapshot(f.pmRoot), changed);
});

test("SDK sync match refuses a local edit after Azure PATCH without overwriting item or history", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.pm.update(item.id, { title: "Planned export" });
  let changed: Record<string, string> = {};
  f.afterPatch(async () => {
    await f.pm.update(item.id, { title: "Concurrent local writer", body: "Keep the new context." });
    changed = snapshot(f.pmRoot);
  });
  const result = await f.command("sync");
  assert.equal(result.ok, false);
  assert.equal(result.code, "ADO_CONFLICT");
  assert.equal(result.exit_code, 4);
  assert.match(result.error!, /re-read both trackers/u);
  // The SDK journal is runtime evidence; authoritative item/history bytes stay intact.
  const after = snapshot(f.pmRoot);
  for (const [name, value] of Object.entries(changed)) assert.equal(after[name], value, name);
  assert.equal((await row(f.pm)).title, "Concurrent local writer");
  assert.equal(f.items.get(1)!.fields["System.Title"], "Planned export", "remote success is explicitly partial");
  const converged = await f.command("sync");
  assert.equal(converged.ok, true, JSON.stringify(converged));
  assert.equal((await f.pm.get(item.id, { depth: "full" })).item.body, "Keep the new context.");
  assert.equal(f.items.get(1)!.fields["System.Title"], "Concurrent local writer");
});

test("SDK sync match refuses a stale import before relation and base persistence without git", async (t) => {
  const { f, rows } = await importedFixture(t, [workItem(1), workItem(2)]);
  const item = rowForAzure(rows, 1);
  f.items.get(1)!.fields["System.Title"] = "Remote changed";
  f.items.get(1)!.rev++;
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 2)]);
  let changed: Record<string, string> = {};
  f.afterBatch(async () => {
    await f.pm.update(item.id, { title: "Concurrent import edit" });
    changed = snapshot(f.pmRoot);
  });
  const result = await f.host(["ado", "import", "--json"], { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot });
  assert.equal(result.code, 4, result.stderr);
  const receipt = JSON.parse(result.stdout) as { code: string; error: string };
  assert.equal(receipt.code, "ADO_CONFLICT");
  const after = snapshot(f.pmRoot);
  for (const [name, value] of Object.entries(changed)) assert.equal(after[name], value, name);
  assert.equal((await f.pm.get(item.id)).item.parent, undefined);
});


test("SDK sync failures preserve valid items for invalid state mappings and unusable journal storage", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("import", {}, { author: "explicit-agent" })).ok, true);
  const item = await row(f.pm);
  const historyPath = join(f.pmRoot, "history", `${item.id}.jsonl`);
  assert.equal(JSON.parse(readFileSync(historyPath, "utf8").trim().split("\n").at(-1)!).author, "explicit-agent");
  const before = readFileSync(historyPath, "utf8");
  f.env.ADO_STATUS_MAP = '{"New":"unregistered-state"}';
  f.items.get(1)!.rev++;
  const invalid = await f.command("import");
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "ADO_REMOTE");
  assert.equal(readFileSync(historyPath, "utf8"), before);
  delete f.env.ADO_STATUS_MAP;
  // A filesystem collision exercises real transaction I/O failure, without SDK mocks.
  const journal = join(f.pmRoot, "transactions");
  rmSync(journal, { recursive: true, force: true });
  writeFileSync(journal, "Synthetic storage collision");
  const unusable = await f.command("import");
  assert.equal(unusable.ok, false);
  assert.equal(unusable.code, "ADO_REMOTE");
  assert.equal(readFileSync(historyPath, "utf8"), before);
  rmSync(journal);
  delete f.env.PM_AUTHOR;
  await f.pm.config("project", "set", "author-default", "configured-agent");
  assert.equal((await f.command("import")).ok, true);
  assert.equal(JSON.parse(readFileSync(historyPath, "utf8").trim().split("\n").at(-1)!).author, "configured-agent");
});


test("blocking review: a local status edit between scalar import and close is never overwritten", async (t) => {
  const { f, item } = await importedFixture(t);
  advanceAzureFields(f, 1, { "System.State": "Closed" });
  let edited = false;
  const result = await f.observed("import", async (event) => {
    if (!edited && event.boundary === "local" && event.phase === "after" && event.operation === "update") {
      edited = true;
      await f.pm.update(item.id, { status: "blocked", body: "Keep the concurrent status context." });
    }
  });
  assert.equal(edited, true);
  assert.equal(result.ok, false);
  assert.equal(result.code, "ADO_CONFLICT");
  const kept = (await f.pm.get(item.id, { depth: "full" })).item;
  assert.equal(kept.status, "blocked");
  assert.equal(kept.body, "Keep the concurrent status context.");
  assert.equal(kept.closed_at, undefined);
  const retry = await f.command("import");
  assert.equal(retry.kind, "sync_conflict", "fresh import never silently overrides the peer's status");
  assert.equal((await f.pm.get(item.id)).item.status, "blocked");
  assert.equal((await f.pm.get(item.id, { depth: "full" })).item.body, "Keep the concurrent status context.");
  const service = resolver(f);
  assert.equal((await service.apply(choices(await service.plan(item.id), "remote"))).ok, true, "an explicit reviewed choice can close");
  assert.equal((await f.pm.get(item.id)).item.status, "closed");
  assert.equal((await f.pm.get(item.id, { depth: "full" })).item.body, "Keep the concurrent status context.");
});

test("blocking review: local edits during Azure create retain identity and export retry never creates twice", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Original export", type: "Task" });
  let edited = false;
  f.afterCreate(async () => {
    if (!edited) { edited = true; await f.pm.update(item.id, { title: "Concurrent export", body: "Keep the local edit." }); }
  });
  const refused = await f.command("export");
  assert.equal(refused.code, "ADO_CONFLICT");
  assert.equal((await row(f.pm)).ado_id, undefined);
  assert.equal((await row(f.pm)).title, "Concurrent export");
  const retried = await f.command("export");
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(f.items.size, 1);
  assert.equal(f.requests.filter((request) => request.method === "POST" && request.path.includes("/workitems/$")).length, 1);
  const linked = (await f.pm.get(item.id, { depth: "full" })).item;
  assert.equal(linked.ado_id, 1); assert.equal(linked.title, "Concurrent export");
  assert.equal(linked.body, "Keep the local edit.");
  assert.equal(f.items.get(1)!.fields["System.Title"], "Concurrent export");
  assert.equal((await f.command("export")).ok, true);
  assert.equal(f.items.size, 1);
});

/** Kill a real SDK command process at one observed boundary; the REST fixture stays alive. */
async function crashAt(f: Awaited<ReturnType<typeof fixture>>, mode: "import" | "export" | "sync", target: number | ((event: SyncBoundary) => boolean), options: Record<string, unknown> = {}, peer?: () => Promise<void>) {
  const child = fork(join(repo, "test/helpers/sync-crash-worker.ts"), [f.pmRoot, mode, JSON.stringify(options)], {
    cwd: f.root, env: { ...f.env, GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot },
    execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = ""; let hit = false;
  let peerEdit: Promise<void> = Promise.resolve();
  child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on("message", (input: unknown) => {
    const message = input as { kind: string; index: number; event: SyncBoundary };
    if (message.kind === "boundary") {
      if (typeof target === "number" ? message.index === target : target(message.event)) {
        hit = true;
        peerEdit = Promise.resolve().then(peer).finally(() => { child.kill("SIGKILL"); });
        void peerEdit.catch(() => {});
      }
      else child.send("continue");
    }
  });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => done({ code, signal }));
  });
  await peerEdit;
  assert.equal(hit, true, stderr);
  assert.equal(exit.signal, "SIGKILL");
}

/** Seed distinct create/import/link/recovery paths with real SDK metadata and server identities. */
async function matrixFixture(t: test.TestContext, scenario: string) {
  const fresh = scenario === "export-create" || scenario === "export-recover";
  const f = await fixture(t, fresh ? [] : ["export-relations", "sync-concurrent-link", "sync-patch-recover"].includes(scenario) ? [workItem(1), workItem(2)] : [workItem()]);
  let mode: "import" | "export" | "sync";
  if (fresh) {
    await f.pm.create({ title: "Matrix export", type: "Task" });
    mode = "export";
    if (scenario === "export-recover") {
      const item = await row(f.pm);
      f.afterCreate(async () => { await f.pm.update(item.id, { title: "Edited during first POST" }); });
      assert.equal((await f.command("export")).code, "ADO_CONFLICT");
    }
  } else if (scenario === "sync-mixed") {
    await f.pm.create({ title: "Matrix unlinked", type: "Task" }); mode = "sync";
  } else {
    assert.equal((await f.command("import")).ok, true);
    if (scenario === "sync-concurrent-link" || scenario === "sync-patch-recover") {
      const linked = (await f.pm.listAllComplete()).items.find((item) => item.ado_id === 1)!;
      await f.pm.update(linked.id, { title: "Matrix concurrent scalar" });
      setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Related", 2)], true);
      queryAzureIds(f, [1]);
      mode = "sync";
      if (scenario === "sync-patch-recover") {
        let hit = false;
        const interrupted = await f.observed("sync", (event) => {
          if (event.boundary === "remote" && event.phase === "after" && event.operation.startsWith("PATCH")) { hit = true; throw new Error("Scalar accepted before relation import"); }
        });
        assert.equal(hit, true); assert.equal(interrupted.ok, false);
      }
    } else if (scenario === "export-close") {
      await f.pm.update((await row(f.pm)).id, { status: "closed", closeReason: "Planned terminal export" }); mode = "export";
    } else if (scenario === "import-close") {
      advanceAzureFields(f, 1, { "System.State": "Closed" }); mode = "import";
    } else {
      const items = (await f.pm.listAllComplete()).items;
      const child = items.find((item) => item.ado_id === 1)!;
      await f.pm.update(child.id, { title: "Matrix relation export", parent: items.find((item) => item.ado_id === 2)!.id });
      mode = "export";
    }
  }
  return { f, mode, edited: (await row(f.pm)).id, expected: ["sync-mixed", "export-relations", "sync-concurrent-link", "sync-patch-recover"].includes(scenario) ? 2 : 1 };
}

for (const scenario of ["import-close", "export-close", "export-create", "export-relations", "export-recover", "sync-mixed", "sync-concurrent-link", "sync-patch-recover"]) {
  test(`boundary matrix ${scenario}: every REST/local/intent boundary preserves edits or holds an ambiguous create safely`, async (t) => {
    const probe = await matrixFixture(t, scenario);
    const trace: SyncBoundary[] = [];
    const normal = await probe.f.observed(probe.mode, (event) => { trace.push(event); });
    assert.equal(normal.ok, true, JSON.stringify(normal));
    // Include native SDK lifecycle policy (close clears assignee) in the settled oracle.
    assert.equal((await probe.f.command("sync")).ok, true);
    const intended = new Map([...probe.f.items].map(([id, remote]) => [id, remoteValues(remote, IMPORT_STATE_MAP)]));
    const boundaries = trace.map((event, index) => ({ event, index }));
    assert.ok(boundaries.length >= 6);
    for (const fault of ["edit", "crash"] as const) {
      for (const { event: boundary, index } of boundaries) {
        await t.test(`${fault} ${index} ${boundary.phase} ${boundary.boundary} ${boundary.operation}`, async (sub) => {
          const { f, mode, edited, expected } = await matrixFixture(sub, scenario);
          const label = `Concurrent context ${scenario} ${index}`;
          if (fault === "crash") await crashAt(f, mode, index);
          else {
            let position = 0; let changed = false;
            const result = await f.observed(mode, async () => {
              if (position++ === index) {
                changed = true;
                await f.pm.update(edited, { body: label, comment: [`text=${label}`] });
              }
            });
            assert.equal(changed, true);
            assert.ok(result.ok || result.code === "ADO_CONFLICT", JSON.stringify(result));
            const kept = (await f.pm.get(edited, { depth: "full" })).item;
            assert.equal(kept.body, label);
            assert.ok((kept.comments as { text: string }[]).some((comment) => comment.text === label));
          }
          // Recovery must use ordinary three-way sync, not force the interrupted direction again.
          let retried = await f.command("sync");
          if (!retried.ok && fault === "crash" && boundary.boundary === "intent" && boundary.operation === "dispatched" && boundary.phase === "after" && retried.error?.includes("outcome is uncertain")) {
            // A durable dispatch without an observed POST cannot authorize another create.
            const journal = intentFiles(f).map((file) => JSON.parse(readFileSync(file, "utf8")) as {
              operation: string; state: string; response?: unknown; scope: string; key: string; fields: Record<string, unknown>;
            }).find((intent) => intent.operation === "create" && intent.state === "dispatched" && intent.response === undefined)!;
            assert.ok(journal);
            const creates = f.requests.filter((request) => request.path.includes("/workitems/$")).length;
            assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
            assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, creates);
            sub.diagnostic("Ambiguous dispatch is held without another POST; recovery resumes only after provider visibility.");
            // If the original request later becomes visible, lookup finishes recovery without a POST.
            const id = Math.max(0, ...f.items.keys()) + 1;
            const marker = `pm-ado-idempotency-${resolutionDigest([journal.scope, journal.key])}`;
            f.items.set(id, workItem(id, { ...journal.fields, "System.Tags": [String(journal.fields["System.Tags"] ?? ""), marker].filter(Boolean).join("; ") }));
            retried = await f.command("sync");
          }
          assert.equal(retried.ok, true, JSON.stringify(retried));
          assert.equal(f.items.size, expected, "no duplicate Azure work item across retries");
          const items = (await f.pm.listAllComplete()).items;
          const linked = items.flatMap((item) => item.ado_id === undefined ? [] : [item.ado_id]);
          assert.equal(new Set(linked).size, expected, "retry completes all local links");
          assert.equal(linked.length, expected, "no duplicate local imports");
          if (fault === "edit") assert.equal((await f.pm.get(edited, { depth: "full" })).item.body, label);
          const count = f.requests.filter((request) => request.method === "POST" && request.path.includes("/workitems/$")).length;
          assert.equal((await f.command("sync")).ok, true);
          for (const [id, expectedValues] of intended) {
            assert.deepEqual(remoteValues(f.items.get(id)!, IMPORT_STATE_MAP), expectedValues, "restart never reverses Azure's intended values");
            if (scenario === "import-close" || scenario === "export-close") {
              for (const request of f.requests.filter((entry) => entry.method === "PATCH")) {
                assertNoReopeningPatch(request.body);
              }
            }
            const kept = (await f.pm.listAllComplete()).items.find((item) => item.ado_id === id)!;
            assert.deepEqual(localValues(kept), expectedValues, "both sides converge to the intended values");
          }
          assert.equal(f.requests.filter((request) => request.method === "POST" && request.path.includes("/workitems/$")).length, count);
        });
      }
    }
  });
}


/** Bind the outbox to the same real recording server, with an optional network-response boundary. */
function outbox(f: Awaited<ReturnType<typeof fixture>>, observer?: SyncObserver, wire = transport) {
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  return new SyncOutbox(f.pmRoot, "fixture-agent", config, new AdoClient(config, wire), observer);
}

/** Read a bounded disposable journal directory for acceptance assertions and corruption refusals. */
function intentFiles(f: Awaited<ReturnType<typeof fixture>>) {
  const directory = join(f.pmRoot, "transactions/pm-ado-sync");
  return readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => join(directory, name));
}

/** Seed one PATCH that writes both a scalar and the mapped relation set. */
async function settlementFixture(t: test.TestContext, divergence?: "title" | "description" | "relations") {
  const { f, rows } = await importedFixture(t, [workItem(1), workItem(2)]);
  const local = rows.find((item) => item.ado_id === 1)!;
  const parent = rows.find((item) => item.ado_id === 2)!;
  const original = structuredClone(f.items.get(1)!);
  await f.pm.update(local.id, { title: "Accepted title", parent: parent.id });
  if (divergence !== undefined) f.afterPatch(async () => {
    const current = f.items.get(1)!;
    f.items.set(1, { ...current, rev: current.rev + 1,
      fields: divergence === "relations" ? current.fields : { ...current.fields, [ADO_FIELD_MAP[divergence]]: "Azure peer edit" },
      relations: divergence === "relations" ? [] : current.relations });
  });
  queryAzureIds(f, [1]);
  return { f, local, parent, original };
}

/** Enumerate archive files only in the test oracle, independently of command recovery. */
function settledIntentFiles(f: SyncFixture) {
  const directory = join(f.pmRoot, "transactions/pm-ado-sync/settled-patches");
  return existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => join(directory, name)) : [];
}

/** Write a released PATCH record with the exact key and marker of its original plan. */
function legacyBatchIntent(f: SyncFixture, local: runtimeSdk.ItemMetadata, remote: AdoWorkItem, revision: number, state: OutboxState,
  relations: JsonPatchOperation[] = []) {
  const directory = join(f.pmRoot, "transactions/pm-ado-sync");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const scope = resolutionDigest([f.org, "Project"]);
  const plan = { item: local.id, operation: "patch", type: "", fields: { "System.Title": `Accepted ${revision}` },
    base: localValues(local), relations, remote: remote.id, revision };
  const key = `${local.id}:patch:${resolutionDigest([scope, plan])}`;
  const name = `${resolutionDigest([scope, local.id, "patch", key])}.json`;
  const accepted = { ...remote, rev: revision + 1, fields: { ...remote.fields, ...plan.fields, "System.History": `pm-ado operation ${key}` } };
  const path = join(directory, name);
  const bytes = JSON.stringify({ ...plan, schema: "pm-ado/outbox/1", scope, key, state, response: state === "observed" ? accepted : undefined });
  writeFileSync(path, bytes, { mode: 0o600 });
  return { path, name, bytes, plan, accepted };
}

/** Publish durable agreement before inserting prior-revision journal records. */
async function legacyBatchFixture(t: test.TestContext) {
  const { f } = await importedFixture(t);
  const remote = f.items.get(1)!;
  remote.rev = 50;
  assert.equal((await f.command("import")).ok, true);
  return { f, local: rowForAzure((await f.pm.listAllComplete()).items, 1), remote };
}

test("fully witnessed legacy PATCHes defer historical proof from each preview to settlement", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const relation = { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/2` };
  const intent = legacyBatchIntent(f, local, remote, 1, "dispatched",
    [{ op: "add", path: "/relations/-", value: relation }]);
  const observed = legacyBatchIntent(f, local, remote, 2, "observed");
  const base = JSON.parse(String(local.ado_sync_base)) as ReturnType<typeof localValues>;
  await f.setFields(local.id, { ado_rev: 1, ado_sync_base: JSON.stringify({ ...base,
    ado_agreed_revisions: JSON.stringify({ title: 50, relations: 50, description: 1 }) }) });

  const unavailable = await f.observed("sync", (event) => {
    if (event.operation.endsWith("/revisions/2")) f.fail(event.phase === "before" ? 503 : 0);
  }, { dryRun: true });
  assert.equal(unavailable.ok, true, JSON.stringify(unavailable));
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, 0);

  for (const [mode, format] of [["import", "--json"], ["export", "--json"], ["sync", "--output-format=toon"]] as const) {
    const preview = await f.host(["ado", mode, "--dry-run", format]);
    assert.equal(preview.code, 0, preview.stderr || preview.stdout);
    assert.match(preview.stdout, /"?ok"?:\s*true/u);
  }
  assert.deepEqual(settledIntentFiles(f), []);
  assert.equal(readFileSync(intent.path, "utf8"), intent.bytes);
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, 0);

  let published = false;
  const failedSettlement = await f.observed("sync", (event) => {
    if (event.operation === "agreement" && event.phase === "after") published = true;
    if (!event.operation.endsWith("/revisions/2")) return;
    assert.equal(published, true, "durable agreement precedes the historical proof used for settlement");
    f.fail(event.phase === "before" ? 503 : 0);
  });
  assert.equal(failedSettlement.code, "ADO_REMOTE");
  assert.deepEqual(settledIntentFiles(f), []);
  assert.equal(readFileSync(intent.path, "utf8"), intent.bytes);
  assert.equal(readFileSync(observed.path, "utf8"), observed.bytes);
  // The next command can settle the same active bytes once the provider serves proof.
  f.response("2", { ...intent.accepted, relations: [relation] });
  assert.equal((await f.command("import")).ok, true);
  assert.deepEqual(intentFiles(f), []);
  assert.deepEqual(settledIntentFiles(f).map((file) => basename(file)).sort(), [intent.name, observed.name].sort());
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, 2);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 0);
});

test("a fully witnessed legacy PATCH leaves an unrelated explicit export behind the stored revision fence", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const accepted = legacyBatchIntent(f, local, remote, 49, "observed");
  remote.fields["System.Title"] = accepted.plan.fields["System.Title"];
  const base = JSON.parse(String(local.ado_sync_base)) as ReturnType<typeof localValues>;
  await f.setFields(local.id, { ado_rev: 49, ado_sync_base: JSON.stringify({ ...base,
    title: remote.fields["System.Title"], ado_agreed_revisions: JSON.stringify({ title: 50, description: 49 }) }) });
  await f.pm.update(local.id, { title: String(remote.fields["System.Title"]), description: "Unrelated local edit" });
  f.response("50", accepted.accepted);

  const result = await f.command("export");
  assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
  assertConflictRevisions(result, 49, 50);
  assert.equal(readFileSync(accepted.path, "utf8"), accepted.bytes);
  assert.ok(f.requests.every(({ method, path }) => method !== "PATCH" && !path.includes("/revisions/")));
});

test("a missing or same-revision witness on any written key still needs planning proof", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const intent = legacyBatchIntent(f, local, remote, 1, "dispatched",
    [{ op: "remove", path: "/relations/0" }]);
  const base = JSON.parse(String(local.ado_sync_base)) as ReturnType<typeof localValues>;
  f.response("2", intent.accepted);
  for (const [title, relations] of [[50, 1], [1, 50], [50, undefined]] as const) {
    await f.setFields(local.id, { ado_rev: 1, ado_sync_base: JSON.stringify({ ...base,
      ado_agreed_revisions: JSON.stringify({ title, relations }) }) });
    const result = await outbox(f).recoverEffects([remote], [await row(f.pm)]);
    assert.deepEqual(result.get(local.id)?.[0]?.accepted, intent.accepted);
  }
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, 3);
  assert.equal(readFileSync(intent.path, "utf8"), intent.bytes);
});

test("recovery docs condition interrupted archive cleanup on settlement and the intent lease", () => {
  const docs = readFileSync(new URL("../docs/sync-recovery.md", import.meta.url), "utf8");
  assert.match(docs, /A later applying command validates the\s+archived copy and completes removal\s+once the item reaches settlement and the\s+intent lease is available/u);
});

test("legacy PATCH migration resumes interrupted batches within the count and time budgets", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const settled = Array.from({ length: 35 }, (_, index) => legacyBatchIntent(f, local, remote, index + 1, "observed"));
  const unresolved = legacyBatchIntent(f, local, remote, remote.rev, "prepared");

  await crashAt(f, "sync", (event) => event.operation === "archive-patch" && event.phase === "after");
  assert.equal(intentFiles(f).length, 36, "a crash between publication and removal retains the active copy");
  assert.equal(basename(settledIntentFiles(f)[0]!), settled[0]!.name);

  let removed = 0;
  let time = performance.now();
  const clock = t.mock.method(performance, "now", () => time);
  try {
    const resumed = await f.observed("sync", (event) => {
      if (event.operation === "remove-patch" && event.phase === "after") {
        removed++;
        time += 800;
      }
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(removed, 1, "once the time budget is spent, leave the rest of the batch for another command");
    assert.equal(intentFiles(f).length, 35);

    const next = await f.command("sync");
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(settledIntentFiles(f).length, 33, "one command may migrate at most 32 legacy records");
    assert.equal(intentFiles(f).length, 3);

    const final = await f.command("sync");
    assert.equal(final.ok, true, JSON.stringify(final));
  } finally { clock.mock.restore(); }
  assert.deepEqual(intentFiles(f), [unresolved.path]);
  assert.equal(readFileSync(unresolved.path, "utf8"), unresolved.bytes);
  const archived = new Map(settledIntentFiles(f).map((file) => [basename(file), readFileSync(file, "utf8")]));
  assert.equal(archived.size, settled.length);
  for (const { name, accepted } of settled) assert.deepEqual(JSON.parse(archived.get(name)!).response, accepted);
  const { plan, accepted } = settled[0]!;
  assert.deepEqual(await outbox(f).patch(local.id, { ...remote, rev: plan.revision }, plan.fields, [], plan.base), accepted);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 0);
});

test("legacy PATCH migration defers slow proof and contended leases while archiving other records", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const dispatched = legacyBatchIntent(f, local, remote, 1, "dispatched");
  const unavailable = await f.observed("sync", (event) => {
    if (event.operation.endsWith("/revisions/2")) f.fail(event.phase === "before" ? 503 : 0);
  });
  assert.equal(unavailable.ok, false, JSON.stringify(unavailable));
  assert.equal(unavailable.code, "ADO_REMOTE");
  assert.match(unavailable.error!, /Azure DevOps returned 503/u);
  assert.deepEqual(settledIntentFiles(f), []);
  assert.equal(readFileSync(dispatched.path, "utf8"), dispatched.bytes);
  const locked = legacyBatchIntent(f, local, remote, 2, "observed");
  const movable = legacyBatchIntent(f, local, remote, 3, "observed");
  f.response("2", dispatched.accepted);
  let unblock!: () => void;
  let queried = false;
  const delayed = new Promise<void>((done) => { unblock = done; });
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  f.beforeRevision(async () => {
    queried = true;
    watchdog ??= setTimeout(unblock, 1_500);
    await delayed;
  });
  const held = await runtimeSdk.acquireLockLease(f.pmRoot, `ado-outbox-${locked.name.slice(0, -5)}`, 30, "peer");
  try {
    assert.equal(watchdog, undefined, "command setup must not arm the proof watchdog");
    const result = await f.command("sync");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(queried, true);
    assert.deepEqual(intentFiles(f).sort(), [dispatched.path, locked.path].sort());
    assert.equal(readFileSync(dispatched.path, "utf8"), dispatched.bytes);
    assert.equal(readFileSync(locked.path, "utf8"), locked.bytes);
    assert.deepEqual(settledIntentFiles(f).map((file) => basename(file)), [movable.name]);
  } finally {
    clearTimeout(watchdog);
    unblock();
    await held.release();
  }
  let time = performance.now();
  const clock = t.mock.method(performance, "now", () => time);
  try {
    const lateProof = await f.observed("sync", (event) => {
      if (event.phase === "after" && event.operation.endsWith("/revisions/2")) time += 800;
    });
    assert.equal(lateProof.ok, true, JSON.stringify(lateProof));
    assert.deepEqual(intentFiles(f).sort(), [dispatched.path, locked.path].sort());
  } finally { clock.mock.restore(); }
  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(intentFiles(f), []);
  assert.deepEqual(settledIntentFiles(f).map((file) => basename(file)).sort(), [dispatched.name, locked.name, movable.name].sort());
});

test("legacy PATCH migration carries deferred historical proof into the next command", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const first = legacyBatchIntent(f, local, remote, 1, "dispatched");
  const deferred = legacyBatchIntent(f, local, remote, 2, "dispatched");
  const proven = legacyBatchIntent(f, local, remote, 3, "observed");
  f.response("2", first.accepted);
  f.response("3", deferred.accepted);
  let time = performance.now();
  const clock = t.mock.method(performance, "now", () => time);
  try {
    const result = await f.observed("sync", (event) => {
      if (event.phase === "after" && event.operation.endsWith("/revisions/2")) time += 200;
    });
    assert.equal(result.ok, true, JSON.stringify(result));
  } finally { clock.mock.restore(); }
  assert.deepEqual(intentFiles(f), [deferred.path]);
  assert.equal(readFileSync(deferred.path, "utf8"), deferred.bytes);
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/3?")).length, 0);
  assert.deepEqual(settledIntentFiles(f).map((file) => basename(file)).sort(), [first.name, proven.name].sort());

  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(intentFiles(f), []);
  const archive = settledIntentFiles(f).find((file) => basename(file) === deferred.name)!;
  assert.deepEqual(JSON.parse(readFileSync(archive, "utf8")).response, deferred.accepted);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 0);
});

test("legacy PATCH proof interruption after the deadline fails the command and preserves the intent", async (t) => {
  for (const phase of ["before", "after"] as const) await t.test(phase, async (sub) => {
    const { f, local, remote } = await legacyBatchFixture(sub);
    const dispatched = legacyBatchIntent(f, local, remote, 1, "dispatched");
    f.response("2", dispatched.accepted);
    let interrupted = false;
    const result = await f.observed("sync", async (event) => {
      if (event.phase !== phase || !event.operation.endsWith("/revisions/2")) return;
      await new Promise<void>((done) => { setTimeout(done, 200); });
      interrupted = true;
      throw new Error("Model process interruption");
    });
    assert.equal(interrupted, true);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, "ADO_REMOTE");
    assert.equal(readFileSync(dispatched.path, "utf8"), dispatched.bytes);
    assert.deepEqual(settledIntentFiles(f), []);

    assert.equal((await f.command("sync")).ok, true);
    assert.deepEqual(intentFiles(f), []);
    const [archived] = settledIntentFiles(f);
    assert.equal(basename(archived!), dispatched.name);
    assert.deepEqual(JSON.parse(readFileSync(archived!, "utf8")).response, dispatched.accepted);
    assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 0);
  });
});

test("legacy PATCH migration starts after the directed import publishes agreement", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const legacy = legacyBatchIntent(f, local, remote, 1, "dispatched");
  f.response("2", legacy.accepted);
  advanceAzureFields(f, 1, { "Microsoft.VSTS.Common.Priority": 1 });
  let beforeArchive: runtimeSdk.ItemMetadata | undefined;
  const result = await f.observed("import", async (event) => {
    if (event.phase === "before" && event.operation.endsWith("/revisions/2")) {
      beforeArchive = rowForAzure((await f.pm.listAllComplete()).items, 1);
      throw new Error("Interrupted after directed import");
    }
  });
  assert.equal(result.ok, false);
  assert.equal(beforeArchive?.priority, 1);
  assert.equal(beforeArchive?.ado_rev, remote.rev);
  assert.equal(readFileSync(legacy.path, "utf8"), legacy.bytes);
  assert.equal((await f.command("sync")).ok, true);
  assert.equal(f.items.get(1)!.fields["Microsoft.VSTS.Common.Priority"], 1);
});

test("exact PATCH replay keeps the immediate snapshot when archival needs different historical proof", async (t) => {
  for (const legacy of [false, true]) await t.test(legacy ? "interrupted old-format archive" : "interrupted archive publication", async (sub) => {
    const { f, item } = await importedFixture(sub);
    const original = structuredClone(f.items.get(1)!);
    const base = localValues(await row(f.pm));
    const fields = { "System.Title": "Accepted replay title" };
    await f.pm.update(item.id, { title: fields["System.Title"] });
    f.afterPatch(async (response) => {
      f.items.set(response.id, structuredClone(response));
      delete response.fields["System.History"];
      delete response.relations;
    });
    const immediate = await outbox(f).patch(item.id, original, fields, [], base);
    const historical = structuredClone(f.items.get(1)!);
    assert.notDeepEqual(immediate, historical);
    assert.deepEqual(await outbox(f).patch(item.id, original, fields, [], base), immediate);

    await crashAt(f, "sync", (event) => event.operation === "archive-patch" && event.phase === "after");
    const [file] = settledIntentFiles(f);
    assert.ok(file);
    assert.equal(intentFiles(f).length, 1);
    if (legacy) {
      // Released versions archived the proof in the response slot before unlinking the active record.
      const { proof: _proof, ...previous } = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...previous, response: historical }));
    }
    assert.deepEqual(await outbox(f).patch(item.id, original, fields, [], base), immediate);
    const result = await f.command("sync");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(intentFiles(f), []);
    const replay = outbox(f);
    assert.deepEqual(await replay.patch(item.id, original, fields, [], base), immediate);
    const archived = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(archived.response, immediate);
    assert.deepEqual(archived.proof, historical);
    const durable = JSON.parse(String((await row(f.pm)).ado_sync_base)) as ReturnType<typeof localValues>;
    const historyReads = f.requests.filter(({ path }) => path.includes("/revisions/")).length;
    await replay.settlePatches(item.id, original.id, durable);
    assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, historyReads);
    assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 1);
  });
});

test("exact archived replay falls back to the proven historical snapshot when the PATCH response was lost", async (t) => {
  const { f, item } = await importedFixture(t);
  const original = structuredClone(f.items.get(1)!);
  const base = localValues(await row(f.pm));
  const fields = { "System.Title": "Accepted without a response" };
  await f.pm.update(item.id, { title: fields["System.Title"] });
  f.effect("network-after");
  await assert.rejects(outbox(f).patch(item.id, original, fields, [], base));
  const historical = structuredClone(f.items.get(1)!);
  const [active] = intentFiles(f);
  assert.equal(JSON.parse(readFileSync(active!, "utf8")).response, undefined);
  await crashAt(f, "sync", (event) => event.operation === "archive-patch" && event.phase === "after");
  assert.deepEqual(intentFiles(f), [active]);
  assert.deepEqual(await outbox(f).patch(item.id, original, fields, [], base), historical);
  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(intentFiles(f), []);
  assert.deepEqual(await outbox(f).patch(item.id, original, fields, [], base), historical);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 1);
});

test("a fresh PATCH can settle from historical proof when the immediate response omits its marker", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.pm.update(item.id, { title: "Fresh title" });
  f.afterPatch(async (response) => {
    f.items.set(response.id, structuredClone(response));
    delete response.fields["System.History"];
  });
  const result = await f.command("sync");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(intentFiles(f), []);
  const [archived] = settledIntentFiles(f);
  assert.ok(archived);
  const { response, proof } = JSON.parse(readFileSync(archived, "utf8"));
  assert.equal(response.fields["System.History"], undefined);
  assert.match(proof.fields["System.History"], /^pm-ado operation /u);
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, 1);
});

for (const scenario of ["unresolved", "partial", "partial-relations", "settled"] as const) {
  test(`PATCH settlement matrix ${scenario}: crash and peer boundaries preserve the original effect and per-key witnesses`, async (t) => {
    const divergence = scenario === "partial" ? "title" : scenario === "partial-relations" ? "relations"
      : scenario === "settled" ? "description" : undefined;
    const probe = await settlementFixture(t, divergence);
    const trace: SyncBoundary[] = [];
    const result = await probe.f.observed("sync", (event) => { trace.push(event); });
    if (scenario.startsWith("partial")) {
      assert.equal(result.code, "ADO_CONFLICT");
      assert.equal(intentFiles(probe.f).length, 1, "partial agreement leaves the full intent active");
      assert.deepEqual(settledIntentFiles(probe.f), []);
    }
    const boundaries = scenario === "unresolved" ? [
      { boundary: "intent", operation: "dispatched", phase: "after", active: 1, archived: 0 },
      { boundary: "intent", operation: "observed", phase: "before", active: 1, archived: 0 },
      { boundary: "remote", operation: "/_apis/wit/workitemsbatch", phase: "before", last: true, active: 1, archived: 0 },
      { boundary: "local", operation: "agreement", phase: "before", active: 1, archived: 0 },
    ] : scenario.startsWith("partial") ? [
      { boundary: "local", operation: "agreement", phase: "after", active: 1, archived: 0 },
    ] : [
      { boundary: "local", operation: "agreement", phase: "after", active: 1, archived: 0 },
      { boundary: "intent", operation: "archive-patch", phase: "before", active: 1, archived: 0 },
      { boundary: "intent", operation: "archive-patch", phase: "after", active: 1, archived: 1 },
      { boundary: "intent", operation: "remove-patch", phase: "before", active: 1, archived: 1 },
      { boundary: "intent", operation: "remove-patch", phase: "after", active: 0, archived: 1 },
    ];
    for (const boundary of boundaries) for (const peer of [false, true]) {
      await t.test(`${boundary.phase} ${boundary.operation}, peer=${peer}`, async (sub) => {
        const { f, local, parent, original } = await settlementFixture(sub, divergence);
        const matches = (event: SyncBoundary) => event.boundary === boundary.boundary &&
          event.phase === boundary.phase && event.operation.endsWith(boundary.operation);
        const matching = trace.flatMap((event, index) => matches(event) ? [index] : []);
        const index = ("last" in boundary ? matching.at(-1) : matching[0]) ?? -1;
        assert.ok(index >= 0, `missing boundary: ${JSON.stringify(boundary)}`);
        await crashAt(f, "sync", index, {}, peer ? async () => {
          const edit = await f.host(["update", local.id, "--body", "Concurrent peer body", "--json"],
            { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot });
          assert.equal(edit.code, 0, edit.stderr);
        } : undefined);
        const active = intentFiles(f), archived = settledIntentFiles(f);
        assert.equal(active.length, boundary.active);
        assert.equal(archived.length, boundary.archived);
        if (scenario !== "unresolved") {
          const actual = (await f.pm.get(local.id)).item;
          const witnesses = JSON.parse(JSON.parse(String(actual.ado_sync_base)).ado_agreed_revisions) as Record<string, number>;
          assert.equal(actual.ado_rev, 1, "an unrelated divergent key prevents global acknowledgement");
          assert.equal(witnesses.title, scenario === "partial" ? 1 : 3);
          assert.equal(witnesses.relations, scenario === "partial-relations" ? 1 : 3);
        }
        // Capture the original intent bytes before ordinary restart can remove its active name.
        const plan = JSON.parse(readFileSync((active[0] ?? archived[0])!, "utf8")) as {
          fields: Record<string, unknown>; base: ReturnType<typeof localValues>; relations: JsonPatchOperation[];
        };
        if (scenario === "partial-relations") {
          const protectedGraph = await f.command("sync");
          assert.equal(protectedGraph.code, "ADO_CONFLICT");
          assert.equal((await f.pm.get(local.id)).item.parent, parent.id);
          assert.equal(intentFiles(f).length, 1, "restart preserves the unresolved relation effect");
          assert.deepEqual(settledIntentFiles(f), []);
          await f.pm.update(local.id, { unset: ["parent"] }); // Explicitly accept the newer remote graph.
        }
        for (let retry = 0; retry < 2; retry++) {
          const result = await f.command("sync");
          assert.equal(result.ok, true, JSON.stringify(result));
          assert.equal(intentFiles(f).length, 0);
          assert.equal(settledIntentFiles(f).length, 1);
        }
        const actual = (await f.pm.get(local.id, { depth: "full" })).item;
        assert.equal(actual.title, scenario === "partial" ? "Azure peer edit" : "Accepted title");
        assert.equal(actual.parent, scenario === "partial-relations" ? undefined : parent.id);
        if (peer) assert.equal(actual.body, "Concurrent peer body");
        assert.equal(f.items.get(1)!.relations!.length, scenario === "partial-relations" ? 0 : 1);
        assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 1);
        assert.equal((await outbox(f).patch(local.id, original, plan.fields, plan.relations, plan.base)).rev, 2);
        assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 1);
      });
    }
  });
}

/** An older provider read cannot reopen settled work or remove archived acceptance. */
async function assertArchivedReplayRefused(f: SyncFixture, remote: AdoWorkItem, patches: number) {
  const archived = settledIntentFiles(f);
  f.response("workitemsbatch", { count: 1, value: [remote] });
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  assert.deepEqual(settledIntentFiles(f), archived);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, patches);
}

/** Complete a PATCH and locate both names of its durable proof. */
async function archivedFixture(t: test.TestContext) {
  const scenario = await settlementFixture(t);
  const completed = await scenario.f.command("sync");
  assert.equal(completed.ok, true, JSON.stringify(completed));
  const [archived] = settledIntentFiles(scenario.f);
  assert.ok(archived, "successful publication must retire the active PATCH");
  const journal = join(scenario.f.pmRoot, "transactions/pm-ado-sync");
  return { ...scenario, journal, archived, active: join(journal, basename(archived)) };
}

test("settled PATCH legacy migration stays out of previews and preserves exact replay under stale Azure reads", async (t) => {
  const { f, original, journal, active, archived } = await archivedFixture(t);
  renameSync(archived, active); // Released trackers have only this active name.
  for (const mode of ["sync", "export", "import"] as const) {
    const preview = await f.command(mode, { dryRun: true });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.deepEqual(intentFiles(f), [active]);
    assert.deepEqual(settledIntentFiles(f), []);
  }
  const previous = rowForAzure((await f.pm.listAllComplete()).items, 1);
  const peer = outbox(f);
  await peer.recoverEffects([f.items.get(1)!], [previous]); // The peer lists the active name before the first move.
  assert.equal((await f.command("import")).ok, true);
  await peer.settlePatches(previous.id, 1, JSON.parse(String(previous.ado_sync_base)) as ReturnType<typeof localValues>);
  assert.deepEqual(intentFiles(f), []);
  assert.deepEqual(settledIntentFiles(f), [archived]);
  const unread = join(journal, "settled-patches", "unrelated.json");
  writeFileSync(unread, "must never be opened by planning");
  const historyReads = f.requests.filter(({ path }) => path.includes("/revisions/")).length;
  assert.equal((await f.command("sync", { dryRun: true })).ok, true);
  assert.equal(f.requests.filter(({ path }) => path.includes("/revisions/")).length, historyReads);
  rmSync(unread);
  await assertArchivedReplayRefused(f, original, 1);
});

test("settled PATCH keeps successive scalar and relation snapshots alongside an unresolved plan", async (t) => {
  const { f, local } = await settlementFixture(t);
  assert.equal((await f.command("sync")).ok, true);
  const old = structuredClone(f.items.get(1)!);
  const prepared = outbox(f, (event) => {
    if (event.operation === "prepared" && event.phase === "after") throw new Error("Unsent plan");
  });
  const inspected = rowForAzure((await f.pm.listAllComplete()).items, 1);
  await assert.rejects(prepared.patch(local.id, old, { "System.Title": "Unsent title" }, [], localValues(inspected)), /Unsent plan/u);
  const [unresolved] = intentFiles(f);
  assert.ok(unresolved);
  const bytes = readFileSync(unresolved, "utf8");
  await f.pm.update(local.id, { title: "Later title", unset: ["parent"] });
  const synced = await f.command("sync");
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.deepEqual(intentFiles(f), [unresolved]);
  assert.equal(readFileSync(unresolved, "utf8"), bytes);
  const versions = settledIntentFiles(f).map((file) => (JSON.parse(readFileSync(file, "utf8")) as { response: AdoWorkItem }).response)
    .sort((left, right) => left.rev - right.rev);
  assert.deepEqual(versions.map((response) => [response.rev, response.fields["System.Title"], response.relations?.length]),
    [[2, "Accepted title", 1], [3, "Later title", 0]]);
  await assertArchivedReplayRefused(f, old, 2);
});

test("PATCH archive validates settled copies and keeps active bytes on an archive refusal", async (t) => {
  const { f, local, original, active, archived } = await archivedFixture(t);
  const acceptedBytes = readFileSync(archived, "utf8");
  const plan = JSON.parse(acceptedBytes) as {
    fields: Record<string, unknown>; base: ReturnType<typeof localValues>; relations: JsonPatchOperation[]; state: OutboxState; response: AdoWorkItem;
  };
  for (const corrupt of [{ ...plan, state: "dispatched" }, { ...plan, response: { ...plan.response, rev: 99 } },
    { ...plan, response: undefined, proof: plan.response }, { ...plan, proof: { ...plan.response, rev: 99 } }]) {
    writeFileSync(archived, JSON.stringify(corrupt));
    await assert.rejects(outbox(f).patch(local.id, original, plan.fields, plan.relations, plan.base), /archived PATCH is invalid/u);
    writeFileSync(active, acceptedBytes);
    assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
    assert.equal(readFileSync(active, "utf8"), acceptedBytes);
    rmSync(active);
  }

  const archiveDirectory = dirname(archived);
  const parked = `${archiveDirectory}.parked`;
  renameSync(archiveDirectory, parked);
  try {
    writeFileSync(archiveDirectory, "Obstructed archive");
    await assert.rejects(outbox(f).patch(local.id, original, plan.fields, plan.relations, plan.base), /real private directory/u);
    assert.equal(readFileSync(archiveDirectory, "utf8"), "Obstructed archive");
    assert.deepEqual(intentFiles(f), []);
  } finally {
    rmSync(archiveDirectory, { force: true });
    renameSync(parked, archiveDirectory);
  }
  writeFileSync(archived, acceptedBytes);
  writeFileSync(active, acceptedBytes);
  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(intentFiles(f), []);
  assert.equal(readFileSync(archived, "utf8"), acceptedBytes);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 1);

  // A legacy active name may be found by two commands while only one can move it.
  renameSync(archived, active);
  const displaced = `${active}.displaced`;
  const peer = outbox(f);
  const inspected = rowForAzure((await f.pm.listAllComplete()).items, 1);
  const base = JSON.parse(String(inspected.ado_sync_base)) as ReturnType<typeof localValues>;
  const current = f.items.get(1)!;
  await peer.recoverEffects([current], [inspected]);
  await peer.settlePatches(local.id, 2, base);
  await peer.settlePatches(local.id, 1, { ...base, ado_base_fields: ["title"] });
  await peer.settlePatches(local.id, 1, { ...base, ado_agreed_revisions: "{}" });
  assert.deepEqual(intentFiles(f), [active]);
  assert.equal(readFileSync(active, "utf8"), acceptedBytes);
  renameSync(active, displaced);
  await assert.rejects(peer.settlePatches(local.id, 1, base), /disappeared without an archive/u);
  const wrongName = join(dirname(active), "other-intent.json");
  renameSync(displaced, wrongName);
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  assert.equal(readFileSync(wrongName, "utf8"), acceptedBytes);

  // An old dispatched record with no corresponding marker remains active despite local agreement.
  renameSync(wrongName, active);
  writeFileSync(active, JSON.stringify({ ...plan, state: "dispatched", response: undefined }));
  f.response("2", { ...current, fields: { ...current.fields, "System.History": "Unrelated operation" } });
  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(intentFiles(f), [active]);
  assert.deepEqual(settledIntentFiles(f), []);
});

test("PATCH archival refuses a different valid intent substituted after recovery", async (t) => {
  const { f, local, remote } = await legacyBatchFixture(t);
  const original = legacyBatchIntent(f, local, remote, 1, "observed");
  const replacement = legacyBatchIntent(f, local, remote, 2, "prepared");
  const base = JSON.parse(String(local.ado_sync_base)) as ReturnType<typeof localValues>;
  const service = outbox(f);
  await service.recoverEffects([remote], [local]);
  renameSync(replacement.path, original.path);
  await assert.rejects(service.settlePatches(local.id, remote.id, base), /PATCH changed before archival/u);
  assert.equal(readFileSync(original.path, "utf8"), replacement.bytes);
  assert.deepEqual(settledIntentFiles(f), []);

  renameSync(original.path, replacement.path);
  writeFileSync(original.path, original.bytes);
  await service.settlePatches(local.id, remote.id, base);
  assert.deepEqual(intentFiles(f), [replacement.path]);
  assert.equal(readFileSync(replacement.path, "utf8"), replacement.bytes);
  const [archived] = settledIntentFiles(f);
  assert.equal(basename(archived!), original.name);
  assert.deepEqual(JSON.parse(readFileSync(archived!, "utf8")).response, original.accepted);
  assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 0);
});

test("PATCH recovery validates the archive of an active name moved by a peer after listing", async (t) => {
  for (const corrupt of [false, true]) await t.test(corrupt ? "invalid archive" : "valid archive", async (sub) => {
    const { f, local, journal, active, archived } = await archivedFixture(sub);
    const acceptedBytes = readFileSync(archived, "utf8");
    const archiveBytes = corrupt ? JSON.stringify({ ...JSON.parse(acceptedBytes), state: "dispatched" }) : acceptedBytes;
    renameSync(archived, active);
    advanceAzureFields(f, 1, { "Microsoft.VSTS.Common.Priority": 1 });
    const current = f.items.get(1)!;
    const inspected = rowForAzure((await f.pm.listAllComplete()).items, 1);
    const base = JSON.parse(String(inspected.ado_sync_base)) as ReturnType<typeof localValues>;
    const peer = outbox(f);
    await peer.recoverEffects([current], [inspected]);
    const list = fs.readdir;
    let retiredByPeer = false;
    const boundary = sub.mock.method(fs, "readdir", async (...args: unknown[]) => {
      if (args.length !== 1 || args[0] !== journal) return Reflect.apply(list, fs, args);
      const names = await list(journal);
      if (names.includes(basename(active))) {
        await peer.settlePatches(local.id, current.id, base);
        retiredByPeer = true;
        if (corrupt) writeFileSync(archived, archiveBytes);
      }
      return names;
    });
    syncBuiltinESMExports();
    try {
      const result = await f.observed("sync", () => {});
      assert.equal(result.ok, !corrupt, JSON.stringify(result));
      if (corrupt) {
        assert.equal(result.code, "ADO_CONFLICT");
        assert.match(result.error!, /archived PATCH is invalid/u);
      }
    } finally {
      boundary.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(retiredByPeer, true);
    assert.equal(rowForAzure((await f.pm.listAllComplete()).items, 1).priority, corrupt ? inspected.priority : 1);
    assert.deepEqual(intentFiles(f), []);
    assert.equal(readFileSync(archived, "utf8"), archiveBytes);
    assert.equal(f.requests.filter(({ method }) => method === "PATCH").length, 1);
  });
});

test("outbox creation preserves its first key, resolves cached identities and refuses deleted or corrupt evidence", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Journal owner", type: "Task" });
  const service = outbox(f);
  assert.equal(isProtocolTag("ordinary-user-tag"), false);
  assert.equal(isProtocolTag(` PM-ADO-IDEMPOTENCY-${"A".repeat(64)} `), true);
  const first = await service.create(item.id, "Task", { "System.Title": "Original plan" });
  assert.equal(first.recovered, false);
  const file = intentFiles(f)[0]!;
  const raw = readFileSync(file, "utf8");
  const locals = (await f.pm.listAllComplete()).items;
  assert.equal((await service.owners([first.remote], locals)).get(1)!.item, item.id);
  assert.equal((await service.owners([{ id: 99, rev: 1, fields: {}, relations: [] }], locals)).size, 0);
  const intent = JSON.parse(raw) as Record<string, unknown>;
  assert.ok(String(intent.key).startsWith(`${item.id}:create:`));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await service.create(item.id, "Bug", { "System.Title": "A later edited plan" })).remote.id, first.remote.id);
  f.items.get(1)!.fields["System.Tags"] = "A manually edited tag";
  assert.equal((await service.create(item.id, "Task", {})).remote.id, 1, "durable identity survives a removed marker");
  f.items.set(1, structuredClone(first.remote));
  for (const patch of [{ id: 99 }, { rev: 0 }, { fields: { "System.Tags": "wrong marker" } }]) {
    writeFileSync(file, JSON.stringify({ ...intent, response: { ...first.remote, ...patch } }));
    await assert.rejects(service.create(item.id, "Task", {}), /acceptance does not prove/u);
  }
  writeFileSync(file, raw);
  f.items.clear();
  await assert.rejects(service.create(item.id, "Task", {}), /Recorded Azure creation is unavailable/u);
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
  for (const patch of [{ schema: "bad" }, { scope: "wrong" }, { item: "another-item" }, { operation: "patch" }, { key: "bad" }, { state: "invalid" }]) {
    writeFileSync(file, JSON.stringify({ ...intent, ...patch }));
    await assert.rejects(service.create(item.id, "Task", {}), /outbox intent is invalid/u);
  }
  writeFileSync(file, "invalid JSON");
  await assert.rejects(service.create(item.id, "Task", {}), SyntaxError);
  await assert.rejects(service.owners([], locals), SyntaxError);
  writeFileSync(file, raw);
});

test("outbox marker collisions and dishonest or missing lookup rows refuse before any POST", async (t) => {
  for (const kind of ["collision", "wrong-marker", "missing-row"]) {
    await t.test(kind, async (sub) => {
      const f = await fixture(sub, []);
      const { item } = await f.pm.create({ title: "Lookup owner", type: "Task" });
      const service = outbox(f);
      await service.create(item.id, "Task", { "System.Tags": "blue" });
      if (kind === "collision") {
        f.items.set(2, { ...structuredClone(f.items.get(1)!), id: 2 });
        await assert.rejects(service.owners([...f.items.values()], (await f.pm.listAllComplete()).items), /ownership is ambiguous/u);
      }
      else {
        queryAzureIds(f, [1]);
        if (kind === "missing-row") f.response("workitemsbatch", { value: [] });
        else f.items.get(1)!.fields["System.Tags"] = "wrong marker";
      }
      await assert.rejects(service.create(item.id, "Task", {}), CommandError);
      assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
    });
  }
});

test("create dispatch ambiguity never permits a second POST and converges when its marker becomes visible", async (t) => {
  const probe = await matrixFixture(t, "export-create");
  const trace: SyncBoundary[] = [];
  assert.equal((await probe.f.observed("export", (event) => { trace.push(event); })).ok, true);
  const boundary = trace.findIndex((event) => event.boundary === "intent" && event.operation === "dispatched" && event.phase === "after");
  assert.ok(boundary >= 0);
  const { f } = await matrixFixture(t, "export-create");
  await crashAt(f, "export", boundary);
  const pending = await f.command("export");
  assert.equal(pending.code, "ADO_CONFLICT");
  assert.match(pending.error!, /outcome is uncertain/u);
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 0);
  const intent = JSON.parse(readFileSync(intentFiles(f)[0]!, "utf8")) as { scope: string; key: string; fields: Record<string, unknown> };
  const marker = `pm-ado-idempotency-${resolutionDigest([intent.scope, intent.key])}`;
  // Simulate delayed provider visibility after an outcome that the process could not observe.
  f.items.set(1, workItem(1, { ...intent.fields, "System.Tags": marker }));
  assert.equal((await f.command("export")).ok, true);
  assert.equal(f.items.size, 1);
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 0);
});

test("conditional outbox PATCH replay proves revision markers, preserves protocol tags and never repeats a comment or link", async (t) => {
  for (const fault of ["before", "after", "foreign", "untagged"]) {
    await t.test(fault, async (sub) => {
      const f = await fixture(sub);
      const initial = structuredClone(f.items.get(1)!);
      if (fault === "untagged") delete initial.fields["System.Tags"];
      else initial.fields["System.Tags"] = `blue; pm-ado-idempotency-${"a".repeat(64)}`;
      f.items.set(1, structuredClone(initial));
      const fields = { "System.Title": "Outbox PATCH", "System.Tags": "green" };
      let interrupted = false;
      const service = outbox(f, async (event) => {
        if (fault !== "after" && !interrupted && event.boundary === "intent" && event.operation === "dispatched" && event.phase === "after") {
          interrupted = true; throw new Error("Interrupted before conditional PATCH");
        }
      }, async (method, url, body, headers) => {
        const response = await transport(method, url, body, headers);
        if (fault === "after" && !interrupted && method === "PATCH") { interrupted = true; throw new Error("Response lost after PATCH"); }
        return response;
      });
      await assert.rejects(service.patch("fixture-owner", initial, fields, []), /Interrupted|Response lost/u);
      const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
      if (fault === "foreign") {
        await new AdoClient(config, transport).updateWorkItem(1, 1, { "System.History": "Another writer" });
        await assert.rejects(outbox(f).patch("fixture-owner", initial, fields, []), RevisionConflict);
        assert.equal(JSON.parse(readFileSync(intentFiles(f)[0]!, "utf8")).state, "rejected");
        return;
      }
      const response = await outbox(f).patch("fixture-owner", initial, fields, []);
      assert.equal(response.rev, 2);
      if (fault !== "untagged") assert.match(String(response.fields["System.Tags"]), /pm-ado-idempotency-/u);
      assert.equal((await outbox(f).patch("fixture-owner", initial, fields, [])).rev, 2);
      assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
      if (fault === "after") assert.ok(f.requests.some((request) => request.path.includes("/revisions/2") && request.path.includes("$expand=relations")));
    });
  }
});


test("pending export owners prevent duplicate local imports and refuse competing ownership", async (t) => {
  for (const kind of ["import", "linked-elsewhere", "duplicate-owner"]) {
    await t.test(kind, async (sub) => {
      const f = await fixture(sub, []);
      const owner = (await f.pm.create({ title: "Pending owner", type: "Task" })).item;
      const service = outbox(f);
      await service.create(owner.id, "Task", { "System.Title": "Exported pending object" });
      if (kind === "import") {
        assert.equal((await f.command("import")).ok, true);
        assert.equal((await f.pm.listAllComplete()).items.length, 1);
        assert.equal((await row(f.pm)).id, owner.id);
        assert.equal((await row(f.pm)).ado_id, 1);
      } else {
        const other = (await f.pm.create({ title: "Other owner", type: "Task" })).item;
        if (kind === "linked-elsewhere") {
          await f.setFields(other.id, { ado_id: 1, ado_rev: 1, ado_project: "Project", ado_org_url: f.org });
          assert.equal((await f.command("import")).code, "ADO_CONFLICT");
        } else {
          await service.create(other.id, "Task", { "System.Title": "Another pending object" });
          for (const file of intentFiles(f)) {
            const intent = JSON.parse(readFileSync(file, "utf8")) as { item: string; response: { id: number } };
            if (intent.item === other.id) { intent.response.id = 1; writeFileSync(file, JSON.stringify(intent)); }
          }
          await assert.rejects(service.owners([f.items.get(1)!], (await f.pm.listAllComplete()).items), /ownership is ambiguous/u);
        }
      }
    });
  }
});

test("new imports guard every write after creation and keep concurrent annotations across retry", async (t) => {
  const f = await fixture(t);
  let edited: string | undefined;
  const result = await f.observed("import", async (event) => {
    if (event.boundary === "local" && event.operation === "create" && event.phase === "after") {
      edited = event.item!;
      await f.pm.update(edited, { body: "Preserve context after create", comment: ["text=Concurrent annotation"] });
    }
  });
  assert.equal(result.code, "ADO_CONFLICT");
  assert.ok(edited);
  assert.equal((await f.command("import")).ok, true);
  const items = (await f.pm.listAllComplete()).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]!.id, edited);
  const kept = (await f.pm.get(edited, { depth: "full" })).item;
  assert.equal(kept.body, "Preserve context after create");
  assert.ok((kept.comments as { text: string }[]).some((comment) => comment.text === "Concurrent annotation"));
});

test("round-9 birth witnesses preserve every post-create edit before relation import", async (t) => {
  for (const [implementation, execute] of syncImplementations) {
    for (const mode of ["import", "sync"] as const) for (const edit of ["parent", "parent-aba", "related", "scalar", "context", "mixed", "audit"] as const) {
      await t.test(`${implementation}:${mode}:${edit}`, async (sub) => {
        const f = await fixture(sub, [workItem(2), workItem(3)]);
        assert.equal((await f.command("import")).ok, true);
        const parents = (await f.pm.listAllComplete()).items;
        const a = parents.find((item) => item.ado_id === 2)!, b = parents.find((item) => item.ado_id === 3)!;
        seedSelectedChild(f);
        sub.mock.timers.enable({ apis: ["Date"], now: new Date("2030-01-01T00:00:00.000Z") });
        let created: string | undefined, peer: Record<string, string> | undefined;
        try {
          const result = await f.observed(mode, async (event) => {
            if (event.boundary !== "local" || event.phase !== "after" || event.operation !== "create") return;
            created = event.item!;
            if (edit === "parent" || edit === "parent-aba" || edit === "mixed") await f.pm.update(created, { parent: b.id });
            if (edit === "parent-aba") await f.pm.update(created, { unset: ["parent"] });
            if (edit === "related" || edit === "mixed") await f.pm.update(created, { dep: [`id=${b.id},kind=related,source_kind=System.LinkTypes.Related`] });
            if (edit === "scalar" || edit === "mixed") await f.pm.update(created, { title: "Peer title", tags: '["peer"]', priority: 0, status: "blocked" });
            if (edit === "context" || edit === "mixed") await f.pm.update(created, { body: "Peer body", comment: ["text=Peer context"] });
            if (edit === "audit") await runtimeSdk.mutateItemWithHistoryContext({ pmRoot: f.pmRoot, settings: await readSettings(f.pmRoot),
              id: created, author: "fixture-agent", op: "update", historyContext: { peer_birth_audit: true }, mutate: () => ({ changedFields: [] }) });
            peer = snapshot(f.pmRoot);
          }, { limit: 1 }, undefined, execute);
          assert.ok(created); assert.ok(peer);
          const actual = (await f.pm.get(created, { depth: "full" })).item;
          if (edit === "parent" || edit === "mixed") assert.equal(actual.parent, b.id, "the peer's parent B must survive even when a later step conflicts");
          assert.notEqual(actual.parent, a.id, "Azure parent A must not overwrite the post-create peer state");
          assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
          assert.deepEqual(snapshot(f.pmRoot), peer, "a post-birth edit cannot become an owned creation baseline");
          assert.equal((await f.pm.listAllComplete()).items.length, 3);
          assert.equal(f.requests.filter((request) => request.method === "PATCH" || request.path.includes("/workitems/$")).length, 0);
        } finally { sub.mock.timers.reset(); }
      });
    }
  }
});

test("round-9 uncontended births import relations and replay through JSON and TOON without git", async (t) => {
  for (const mode of ["import", "sync"]) await t.test(mode, async (sub) => {
    const f = await fixture(sub, [workItem(2)]);
    assert.equal((await f.command("import")).ok, true);
    const parent = await row(f.pm);
    seedSelectedChild(f);
    const options = { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot };
    const imported = await f.host(["ado", mode, "--limit", "1", "--json"], options);
    assert.equal(imported.code, 0, imported.stdout + imported.stderr);
    assert.equal((JSON.parse(imported.stdout) as { ok: boolean }).ok, true);
    const child = (await f.pm.listAllComplete()).items.find((item) => item.ado_id === 1)!;
    assert.equal(child.parent, parent.id);
    const before = snapshot(f.pmRoot);
    const replay = await f.host(["ado", mode, "--limit", "1", "--output-format", "toon"], options);
    assert.equal(replay.code, 0, replay.stdout + replay.stderr);
    assert.match(replay.stdout, /ok: true/u);
    assert.deepEqual(snapshot(f.pmRoot), before);
    assert.equal((await f.pm.listAllComplete()).items.length, 2);
  });
});

test("sync reconnects its own pending export before import pairing and preserves edited mapped fields", async (t) => {
  const f = await fixture(t);
  const { item } = await f.pm.create({ title: "Original mixed export", type: "Task" });
  let edited = false;
  f.afterCreate(async () => {
    if (!edited) { edited = true; await f.pm.update(item.id, { title: "New mixed context", body: "Keep mixed context" }); }
  });
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  const retried = await f.command("sync");
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const items = (await f.pm.listAllComplete()).items;
  assert.equal(items.length, 2);
  assert.equal(new Set(items.map((entry) => entry.ado_id)).size, 2);
  const kept = (await f.pm.get(item.id, { depth: "full" })).item;
  assert.equal(kept.title, "New mixed context");
  assert.equal(kept.body, "Keep mixed context");
  assert.equal(f.items.get(Number(kept.ado_id))!.fields["System.Title"], "New mixed context");
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
});


test("unobserved creation recovers its accepted first revision after later remote changes", async (t) => {
  const f = await fixture(t, []);
  const metadata = (await f.pm.create({ title: "Unobserved accepted plan", type: "Task" })).item;
  const values = localValues(metadata);
  const fields = { "System.Title": metadata.title, "System.State": "New", "System.Description": "",
    "System.Tags": "", "System.AssignedTo": "", "Microsoft.VSTS.Common.Priority": 2 };
  let interrupted = false;
  await assert.rejects(outbox(f, (event) => {
    if (!interrupted && event.boundary === "remote" && event.operation === "create" && event.phase === "after") {
      interrupted = true; throw new Error("Lost creation response");
    }
  }).create(metadata.id, "Task", fields, values), /Lost creation response/u);
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  await new AdoClient(config, transport).updateWorkItem(1, 1, { "System.History": "A later provider comment" });
  const recovered = await f.command("sync");
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal((await row(f.pm)).ado_id, 1);
  assert.equal((await f.pm.listAllComplete()).items.length, 1);
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
  assert.ok(f.requests.some((request) => request.path.includes("/revisions/1") && request.path.includes("$expand=relations")));
});


test("pending create recovery refuses competing mapped edits and handles intents without a local projection", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Original before create", type: "Task" });
  let edited = false;
  f.afterCreate(async () => { if (!edited) { edited = true; await f.pm.update(item.id, { title: "Local competing title" }); } });
  assert.equal((await f.command("export")).code, "ADO_CONFLICT");
  advanceAzureFields(f, 1, { "System.Title": "Remote competing title" });
  assert.equal((await f.command("export")).code, "ADO_CONFLICT");
  assert.equal((await row(f.pm)).title, "Local competing title");
  assert.equal(f.items.get(1)!.fields["System.Title"], "Remote competing title");
  assert.equal(f.items.size, 1);
  const legacy = await fixture(t, []);
  const owner = (await legacy.pm.create({ title: "Owner without projection", type: "Task" })).item;
  await legacy.setFields(owner.id, { ado_area_path: "Project\\Area", ado_iteration_path: "Project\\Sprint" });
  await outbox(legacy).create(owner.id, "Task", { "System.Title": owner.title });
  assert.equal((await legacy.command("export")).ok, true);
  assert.equal(legacy.items.size, 1);
});


test("pending PATCH bases ignore unrelated or unapplied records and prove only their own historical effect", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const local = await row(f.pm);
  const remote = structuredClone(f.items.get(1)!);
  const projection = localValues(local);
  assert.equal((await outbox(f).recoverEffects([remote], [local])).size, 0);
  for (const phase of ["prepared", "dispatched"]) {
    const service = outbox(f, (event) => {
      if (event.boundary === "intent" && event.phase === "after" && event.operation === phase) throw new Error("Interrupted journal");
    });
    const fields = { "System.Title": `Planned ${phase}` };
    await assert.rejects(service.patch(local.id, remote, fields, [], projection), /Interrupted journal/u);
    assert.equal((await outbox(f).recoverEffects([remote], [local])).size, 0);
  }
  f.effect(400);
  await assert.rejects(outbox(f).patch(local.id, remote, { "System.Title": "Rejected projected effect" }, [], projection), CommandError);
  assert.equal((await outbox(f).recoverEffects([remote], [local])).size, 0);
  // An effect made without a local projection cannot silently invent a merge base.
  await outbox(f).patch(local.id, remote, { "System.Title": "Unprojected effect" }, []);
  assert.equal((await outbox(f).recoverEffects([f.items.get(1)!], [local])).size, 0);
  const current = structuredClone(f.items.get(1)!);
  await f.setFields(local.id, { ado_rev: current.rev });
  const inspected = await row(f.pm);
  await outbox(f).patch(local.id, current, { "System.Title": "Known effect" }, [], localValues(inspected));
  const latest = f.items.get(1)!;
  assert.equal((await outbox(f).recoverEffects([latest], [])).size, 0);
  assert.equal((await outbox(f).recoverEffects([latest], [{ ...inspected, ado_rev: "invalid" }])).size, 0);
  assert.equal((await outbox(f).recoverEffects([], [inspected])).size, 0);
  await f.setFields(local.id, { ado_id: 2 });
  assert.equal((await outbox(f).recoverEffects([latest], [await row(f.pm)])).size, 0);
  await f.setFields(local.id, { ado_id: 1, ado_rev: latest.rev });
  assert.equal((await outbox(f).recoverEffects([latest], [await row(f.pm)])).size, 0);
  const directory = join(f.pmRoot, "transactions/pm-ado-sync");
  writeFileSync(join(directory, "note.txt"), "not an intent");
  writeFileSync(join(directory, "foreign.json"), JSON.stringify({ operation: "patch", scope: "another scope" }));
  writeFileSync(join(directory, "other.json"), JSON.stringify({ operation: "another operation" }));
  const recovered = await outbox(f).recoverEffects([latest], [inspected]);
  assert.equal(recovered.get(local.id)!.at(-1)!.accepted.fields["System.Title"], "Known effect");
});

test("a dispatched PATCH whose work item Azure now omits refuses as a typed conflict and keeps its intent", async (t) => {
  // CodeRabbit on #46: getWorkItems uses errorPolicy "omit", so a deleted or newly unreadable item returns no row.
  // Reading current.rev then threw a TypeError that surfaced as a generic ADO_REMOTE with no recovery guidance.
  const { f, item: local } = await importedFixture(t);
  const remote = structuredClone(f.items.get(1)!);
  const interrupted = outbox(f, (event) => {
    if (event.boundary === "intent" && event.phase === "after" && event.operation === "dispatched") throw new Error("Interrupted after dispatch");
  });
  await assert.rejects(interrupted.patch(local.id, remote, { "System.Title": "Dispatched then omitted" }, [], localValues(local)), /Interrupted after dispatch/u);
  f.items.delete(1);
  const patches = () => f.requests.filter((request) => request.method === "PATCH").length;
  const before = patches();
  await assert.rejects(outbox(f).patch(local.id, remote, { "System.Title": "Dispatched then omitted" }, [], localValues(local)),
    (error: unknown) => error instanceof CommandError && error.exitCode === EXIT_CODE.conflict && /no longer readable/u.test(error.message));
  assert.equal(patches(), before, "no second PATCH");
  const directory = join(f.pmRoot, "transactions/pm-ado-sync");
  const intents = readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as { operation: string; state: string });
  assert.ok(intents.some((intent) => intent.operation === "patch" && intent.state === "dispatched"), "the dispatched intent is kept");
});

test("two real export processes share one creation intent and never issue another create POST", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Concurrent exporters", type: "Task" });
  f.afterCreate(() => new Promise<void>((done) => { setTimeout(done, 300); }));
  const results = await Promise.all([f.host(["ado", "export", "--json"]), f.host(["ado", "export", "--json"])]);
  for (const result of results) assert.ok(result.code === 0 || result.code === 4, result.stdout + result.stderr);
  assert.equal(f.items.size, 1);
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
  assert.equal((await f.command("export")).ok, true);
  assert.equal((await f.pm.get(item.id)).item.ado_id, 1);
});


test("successive mapped edits after PATCH recover the entire proven effect chain before retry", async (t) => {
  const f = await fixture(t);
  await f.command("import");
  const local = await row(f.pm);
  await f.pm.update(local.id, { title: "First planned title" });
  let edits = 0;
  f.afterPatch(async () => {
    if (edits < 2) { edits++; await f.pm.update(local.id, { title: `New context ${edits}`, body: `Keep context ${edits}` }); }
  });
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  // Azure may omit empty relation collections in historical snapshots too.
  f.response("2", { ...structuredClone(f.items.get(1)!), relations: undefined });
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  const converged = await f.command("sync");
  assert.equal(converged.ok, true, JSON.stringify(converged));
  const kept = (await f.pm.get(local.id, { depth: "full" })).item;
  assert.equal(kept.title, "New context 2");
  assert.equal(kept.body, "Keep context 2");
  assert.equal(f.items.get(1)!.fields["System.Title"], "New context 2");
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 3);
  assert.equal((await f.command("sync")).ok, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 3);
});

test("round-2 fixed case: SIGKILL between scalar import and close never reopens Azure on next sync", async (t) => {
  const probe = await matrixFixture(t, "import-close");
  const trace: SyncBoundary[] = [];
  assert.equal((await probe.f.observed("import", (event) => { trace.push(event); })).ok, true);
  const position = trace.findIndex((event) => event.boundary === "local" && event.operation === "update" && event.phase === "after");
  const { f } = await matrixFixture(t, "import-close");
  await crashAt(f, "import", position);
  const before = await row(f.pm);
  const restarted = await f.command("sync");
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  assert.equal(f.items.get(1)!.fields["System.State"], "Closed", "a stale local status must never reverse the imported close");
  assert.equal((await row(f.pm)).status, "closed");
  assert.equal(JSON.parse(String(before.ado_sync_base)).status, "open", "agreement stayed behind the unfinished close");
  assert.equal(JSON.parse(String((await row(f.pm)).ado_sync_base)).status, "closed");
  assert.equal((await f.command("sync")).ok, true);
  for (const request of f.requests.filter((entry) => entry.method === "PATCH")) {
    assertNoReopeningPatch(request.body);
  }
});

test("round-2 fixed case: definitive create rejection permits a corrected export with a new plan key", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Rejected input", type: "Task" });
  f.effect(400);
  const refused = await f.command("export");
  assert.equal(refused.code, "ADO_REMOTE");
  assert.match(refused.error!, /returned 400/u);
  const file = intentFiles(f)[0]!;
  const rejected = JSON.parse(readFileSync(file, "utf8")) as { state: OutboxState; key: string };
  assert.equal(f.items.size, 0);
  await f.pm.update(item.id, { title: "Corrected input" });
  const retried = await f.command("export");
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const observed = JSON.parse(readFileSync(file, "utf8")) as { state: OutboxState; key: string };
  assert.equal(rejected.state, "rejected");
  assert.equal(observed.state, "observed");
  assert.notEqual(observed.key, rejected.key);
  assert.equal(f.items.size, 1);
  assert.equal(f.items.get(1)!.fields["System.Title"], "Corrected input");
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 2, "one rejected request and one accepted creation");
  assert.equal((await f.command("sync")).ok, true);
  assert.equal(f.items.size, 1);
});

/** Independent deterministic source of fault/input sequences for the durable model. */
function modelRandom(seed: number) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state >>> 8; };
}

/** Inspect actual private journal knowledge; never substitute SDK state or transport. */
function modelIntent(f: Awaited<ReturnType<typeof fixture>>, owner: string, operation: "create" | "patch", title?: string) {
  return intentFiles(f).map((file) => JSON.parse(readFileSync(file, "utf8")) as {
    item: string; operation: string; state: OutboxState; key: string; scope: string; type: string; fields: Record<string, unknown>;
  }).find((intent) => intent.item === owner && intent.operation === operation && (title === undefined || intent.fields["System.Title"] === title))!;
}

test("round-2 model: random create outcomes and corrected plans preserve identity and converge after proof", async (t) => {
  const f = await fixture(t, []);
  const random = modelRandom(0x10262026);
  const outcomes = ["success", "http-500", "http-408", "http-302", "network-before", "network-after", "server-after", "malformed", "crash-prepared", "crash-dispatched", "crash-after", "crash-observed"] as const;
  const refusals = [400, 401, 403, 404, 409, 412, 422, 429];
  let rejected = 0; let held = 0; let calls = 0;
  for (let sequence = 0; sequence < 36; sequence++) {
    const owner = `model-create-${sequence}`;
    let fields = { "System.Title": `Original ${sequence}`, "System.Tags": "model" };
    let type = "Task";
    const prefix = random() % 4;
    const outcome = outcomes[sequence < outcomes.length ? sequence : random() % outcomes.length]!;
    const before = f.items.size;
    for (let attempt = 0; attempt < prefix; attempt++) {
      f.effect(refusals[(sequence + attempt) % refusals.length]!);
      await assert.rejects(outbox(f).create(owner, type, fields), CommandError);
      const refused = modelIntent(f, owner, "create");
      assert.equal(refused.state, "rejected", "a definitive refusal must not become an unknown dispatch");
      assert.equal(f.items.size, before);
      const previousKey = refused.key;
      fields = { ...fields, "System.Title": `Corrected ${sequence}-${attempt}` };
      type = attempt % 2 === 0 ? "Bug" : "Task";
      if (attempt === prefix - 1) assert.ok(previousKey.includes(":create:"));
      rejected++;
    }
    setModelResponse(f, outcome);
    let interrupted = false;
    const service = outbox(f, (event) => {
      if (!interrupted && (outcome === `crash-${event.operation}` && event.boundary === "intent" && event.phase === "after" ||
          outcome === "crash-after" && event.boundary === "remote" && event.operation === "create" && event.phase === "after")) {
        interrupted = true; throw new Error("Model crash at a durable boundary");
      }
    });
    const attemptsBefore = f.requests.filter((request) => request.path.includes("/workitems/$")).length;
    if (outcome === "success") await service.create(owner, type, fields);
    else await assert.rejects(service.create(owner, type, fields));
    let intent = modelIntent(f, owner, "create");
    const expected = outcome === "success" || outcome === "crash-observed" ? "observed" : outcome === "crash-prepared" ? "prepared" : "dispatched";
    assert.equal(intent.state, expected);
    const marker = `pm-ado-idempotency-${resolutionDigest([intent.scope, intent.key])}`;
    const visible = () => [...f.items.values()].filter((item) => String(item.fields["System.Tags"]).split(";").some((tag) => tag.trim() === marker));
    const dispatchedAttempts = f.requests.filter((request) => request.path.includes("/workitems/$")).length;
    if (expected === "dispatched" && visible().length === 0) {
      // Unknown dispatch cannot be made safe by changing inputs or blindly retrying.
      for (let query = 0; query < 1 + random() % 3; query++) {
        await assert.rejects(outbox(f).create(owner, "Task", { "System.Title": "A later unconfirmed edit" }), /outcome is uncertain/u);
        assert.equal(modelIntent(f, owner, "create").key, intent.key);
        assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, dispatchedAttempts);
      }
      held++;
      // The model now supplies authoritative provider visibility of the original key.
      // This is an explicit fairness condition, not permission to resend an unsent POST.
      const id = Math.max(0, ...f.items.keys()) + 1;
      f.items.set(id, workItem(id, { ...intent.fields, "System.WorkItemType": intent.type,
        "System.Tags": [String(intent.fields["System.Tags"]), marker].join("; ") }));
    }
    const accepted = await outbox(f).create(owner, type, fields);
    intent = modelIntent(f, owner, "create");
    assert.equal(intent.state, "observed", "no rejected or provably accepted plan remains stuck");
    assert.equal(visible().length, 1);
    assert.equal(f.items.size, before + 1);
    assert.equal(accepted.remote.fields["System.Title"], fields["System.Title"]);
    const settledCalls = f.requests.filter((request) => request.path.includes("/workitems/$")).length;
    for (let replay = 0; replay < 1 + random() % 3; replay++) assert.equal((await outbox(f).create(owner, "Task", { "System.Title": "Later edit cannot allocate another identity" })).remote.id, accepted.remote.id);
    assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, settledCalls);
    assert.ok(settledCalls - attemptsBefore <= 1, "all replays together perform at most one non-rejected POST");
    calls += settledCalls - attemptsBefore;
  }
  t.diagnostic(`36 seeded create sequences; ${rejected} definitive rejections corrected; ${held} ambiguous outcomes held until proof; ${calls} non-rejected POST attempts; 36 unique observed identities.`);
});

test("round-2 model: random conditional PATCH outcomes recover exactly one link and history effect", async (t) => {
  const f = await fixture(t);
  const random = modelRandom(0x52621026);
  const outcomes = ["success", "http-500", "http-408", "http-302", "network-before", "network-after", "server-after", "malformed", "crash-prepared", "crash-dispatched", "crash-observed"] as const;
  let rejected = 0;
  for (let sequence = 0; sequence < 33; sequence++) {
    const owner = `model-patch-${sequence}`;
    const original = structuredClone(f.items.get(1)!);
    const fields = { "System.Title": `Patch plan ${sequence}` };
    const relation: JsonPatchOperation = { op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/${100 + sequence}` } };
    if (random() % 2 === 0) {
      f.effect(400);
      await assert.rejects(outbox(f).patch(owner, original, fields, [relation]), CommandError);
      assert.equal(modelIntent(f, owner, "patch", fields["System.Title"]).state, "rejected");
      assert.equal(f.items.get(1)!.rev, original.rev);
      rejected++;
    }
    const outcome = outcomes[sequence < outcomes.length ? sequence : random() % outcomes.length]!;
    setModelResponse(f, outcome);
    let interrupted = false;
    const service = outbox(f, (event) => {
      if (!interrupted && outcome === `crash-${event.operation}` && event.boundary === "intent" && event.phase === "after") {
        interrupted = true; throw new Error("Model PATCH crash");
      }
    });
    if (outcome === "success") await service.patch(owner, original, fields, [relation]);
    else await assert.rejects(service.patch(owner, original, fields, [relation]));
    const response = await outbox(f).patch(owner, original, fields, [relation]);
    assert.equal(response.rev, original.rev + 1);
    assert.equal(modelIntent(f, owner, "patch", fields["System.Title"]).state, "observed");
    assert.equal(f.items.get(1)!.rev, original.rev + 1, "link and generated comment commit only once");
    assert.equal(f.items.get(1)!.relations!.filter((link) => link.url === (relation.value as AdoRelation).url).length, 1);
    assert.equal(f.items.get(1)!.fields["System.Title"], fields["System.Title"]);
    const calls = f.requests.filter((request) => request.method === "PATCH").length;
    for (let replay = 0; replay < 1 + random() % 3; replay++) assert.equal((await outbox(f).patch(owner, original, fields, [relation])).rev, response.rev);
    assert.equal(f.requests.filter((request) => request.method === "PATCH").length, calls);
  }
  assert.equal(f.items.size, 1);
  assert.equal(f.items.get(1)!.relations!.length, 33);
  t.diagnostic(`33 seeded PATCH sequences; ${rejected} definitive refusals retried; 33 accepted revisions, 33 unique links and no duplicate history effects.`);
});

test("round-2 rejection crash boundaries preserve known refusals and hold lost proof without another POST", async (t) => {
  const probe = await fixture(t, []);
  await probe.pm.create({ title: "Rejected crash input", type: "Task" });
  probe.effect(400);
  const trace: SyncBoundary[] = [];
  assert.equal((await probe.observed("export", (event) => { trace.push(event); })).code, "ADO_REMOTE");
  const positions = trace.flatMap((event, index) => event.boundary === "remote" && event.operation === "create" && event.phase === "after" ||
    event.boundary === "intent" && event.operation === "rejected" ? [{ event, index }] : []);
  assert.equal(positions.length, 3);
  for (const { event, index } of positions) {
    await t.test(`${event.phase} ${event.boundary} ${event.operation}`, async (sub) => {
      const f = await fixture(sub, []);
      const { item } = await f.pm.create({ title: "Rejected crash input", type: "Task" });
      f.effect(400);
      await crashAt(f, "export", index);
      await f.pm.update(item.id, { title: "Corrected crash input" });
      const saved = modelIntent(f, item.id, "create");
      if (event.boundary === "intent" && event.phase === "after") {
        assert.equal(saved.state, "rejected");
        const retry = await f.command("sync");
        assert.equal(retry.ok, true, JSON.stringify(retry));
        assert.equal(f.items.size, 1);
        assert.equal(f.items.get(1)!.fields["System.Title"], "Corrected crash input");
        assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 2);
      } else {
        assert.equal(saved.state, "dispatched", "a rejection response lost before durable recording is unknown");
        assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
        assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
        assert.equal(f.items.size, 0);
        assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
      }
    });
  }
});

test("round-2 undispatched create retries use corrected inputs and preserve the latest local context", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Before undispatched interruption", type: "Task" });
  let interrupted = false;
  await f.observed("export", (event) => {
    if (!interrupted && event.boundary === "intent" && event.operation === "prepared" && event.phase === "after") {
      interrupted = true; throw new Error("Stop before any dispatch");
    }
  });
  assert.equal(modelIntent(f, item.id, "create").state, "prepared");
  assert.equal(f.items.size, 0);
  await f.pm.update(item.id, { title: "Latest undispatched input", body: "Keep the latest context" });
  const result = await f.command("export", { type: "Bug" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.items.get(1)!.fields["System.Title"], "Latest undispatched input");
  assert.equal(f.items.get(1)!.fields["System.WorkItemType"], "Bug");
  const kept = (await f.pm.get(item.id, { depth: "full" })).item;
  assert.equal(kept.title, "Latest undispatched input");
  assert.equal(kept.body, "Keep the latest context");
  assert.equal(f.requests.filter((request) => request.path.includes("/workitems/$")).length, 1);
});
/** Seeded operation sequences use SDK storage as the normalization oracle, never a handwritten trim/CRLF model. */
test("500 seeded import/export/sync sequences preserve every owned field, relationships and older replay refusals", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  f.items.get(1)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/2` },
    { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/2` }];
  f.items.get(2)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Forward", url: `${f.org}/_apis/wit/workItems/1` },
    { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/1` }];
  assert.equal((await f.command("import")).ok, true);
  const initial = (await f.pm.listAllComplete()).items;
  const ids = new Map(initial.map((item) => [Number(item.ado_id), item.id]));
  // Independent reference tracker applies desired native state through the SDK.
  const modelRoot = mkdtempSync(join(tmpdir(), "ado-reference-"));
  t.after(() => rmSync(modelRoot, { recursive: true, force: true }));
  const model = new PmClient({ cwd: modelRoot, pmRoot: join(modelRoot, ".agents/pm"), author: "fixture-agent" });
  await model.run("init", { prefix: "model" });
  const reference = new Map<number, string>();
  for (const item of initial) reference.set(Number(item.ado_id), (await model.create({ title: item.title, type: "Task", description: item.description,
    priority: item.priority, tags: JSON.stringify(item.tags), assignee: item.assignee })).item.id);
  await model.update(reference.get(1)!, { parent: reference.get(2)!, dep: [`id=${reference.get(2)},kind=related,source_kind=System.LinkTypes.Related`] });
  let seed = 0x5a17c0de;
  /** Deterministic bounded pseudo-random choices make failures reproducible. */
  const random = (bound: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % bound; };
  const statuses = Array.from({ length: 5 }, (_, index) => `stage_${random(100000)}_${index}`);
  const roles = [["active"], ["blocked"], ["terminal", "terminal_done"], ["terminal", "terminal_canceled"], ["draft"]];
  for (let index = 0; index < statuses.length; index++) {
    await f.pm.schemaAddStatus(statuses[index]!, { role: roles[index] });
    await model.schemaAddStatus(statuses[index]!, { role: roles[index] });
  }
  const registry = resolveRuntimeStatusRegistry((await readSettings(f.pmRoot)).schema);
  f.env.ADO_STATUS_MAP = JSON.stringify(Object.fromEntries(statuses.map((status, index) => [`Remote${index}`, status])));
  f.env.ADO_EXPORT_STATE_MAP = JSON.stringify(Object.fromEntries(statuses.map((status, index) => [status, `Remote${index}`])));
  await model.update(reference.get(2)!, { dep: [`id=${reference.get(1)},kind=related,source_kind=System.LinkTypes.Related`] });
  let remoteMirrored = true, localMirrored = true;
  let mirrorMetadata: unknown;
  const archive: AdoWorkItem[] = [];
  const modeCounts: Record<string, number> = { import: 0, export: 0, sync: 0 };
  for (let sequence = 0; sequence < testDepth(500); sequence++) {
    const remote = f.items.get(1)!;
    const mode = ["import", "export", "sync"][random(3)]!;
    modeCounts[mode]++;
    const title = `Sequence ${sequence} ${random(1000)}`;
    const description = random(2) ? `  details ${sequence}\r\nnext line  ` : `details ${sequence}\nnext line`;
    const priority = random(5);
    const statusIndex = random(5), status = statuses[statusIndex]!;
    const closeReason = registry.terminal_statuses.has(status) ? "Model transition" : undefined;
    const tags = ["blue", `tag-${random(7)}`];
    const assignee = `agent-${random(5)}@example.invalid`;
    const area = `Project\\Area${random(4)}`, iteration = `Project\\Sprint${random(4)}`;
    const beforeRemote = structuredClone(remote);
    archive.push(beforeRemote);
    await model.update(reference.get(1)!, { title, description, status, closeReason, priority, tags: JSON.stringify(tags), assignee });
    if (mode === "export") {
      await f.pm.update(ids.get(1)!, { title, description, status, closeReason, priority, tags: JSON.stringify(tags), assignee });
      await f.setFields(ids.get(1)!, { ado_area_path: area, ado_iteration_path: iteration });
    } else {
      remote.rev++;
      Object.assign(remote.fields, { "System.Title": title, "System.Description": description, "Microsoft.VSTS.Common.Priority": priority,
        "System.Tags": tags.join("; "), "System.State": `Remote${statusIndex}`, "System.AssignedTo": { uniqueName: assignee }, "System.AreaPath": area, "System.IterationPath": iteration });
    }
    // Azure related links export symmetrically; additive import materializes the inverse on its next import.
    if (mode === "import" && remoteMirrored && !localMirrored) {
      await model.update(reference.get(2)!, { dep: [`id=${reference.get(1)},kind=related,source_kind=System.LinkTypes.Related`] });
      localMirrored = true;
    }
    if (mode !== "import") remoteMirrored = true;
    const result = await f.command(mode);
    if (!result.ok) {
      assert.equal(result.code, "ADO_CONFLICT", `seed ${seed} sequence ${sequence}: ${JSON.stringify(result)}`);
      const normalized = (await model.get(reference.get(1)!, { depth: "full" })).item;
      const accepted = f.items.get(1)!;
      Object.assign(accepted.fields, { "System.Description": normalized.description ?? "", "System.AssignedTo": normalized.assignee ?? "" });
      accepted.rev++;
      assert.equal((await f.command("import")).ok, true);
    }
    const actualRows = (await f.pm.listAllComplete()).items;
    const expectedRows = (await model.listAllComplete()).items;
    const actual = actualRows.find((item) => item.id === ids.get(1))!;
    const expected = expectedRows.find((item) => item.id === reference.get(1))!;
    const actualOther = actualRows.find((item) => item.id === ids.get(2))!;
    const expectedOther = expectedRows.find((item) => item.id === reference.get(2))!;
    for (const field of ["title", "description", "status", "priority", "tags", "assignee", "parent"] as const) assert.deepEqual(actualOther[field], expectedOther[field], `${sequence}: peer ${field}`);
    assert.deepEqual(actualOther.dependencies?.map((edge) => ({ id: reference.get(1), kind: edge.kind, source_kind: edge.source_kind })),
      expectedOther.dependencies?.map((edge) => ({ id: edge.id, kind: edge.kind, source_kind: edge.source_kind })));
    if (localMirrored && mirrorMetadata === undefined) mirrorMetadata = actualOther.dependencies;
    if (localMirrored) assert.deepEqual(actualOther.dependencies, mirrorMetadata);
    for (const field of ["title", "description", "status", "priority", "tags", "assignee"] as const) assert.deepEqual(actual[field], expected[field], `${sequence}: ${field}`);
    assert.equal(actual.parent, ids.get(2));
    assert.equal(actual.dependencies?.length, expected.dependencies?.length);
    assert.deepEqual(actual.dependencies?.map((edge) => ({ id: reference.get(2), kind: edge.kind, source_kind: edge.source_kind })),
      expected.dependencies?.map((edge) => ({ id: edge.id, kind: edge.kind, source_kind: edge.source_kind })));
    // Creation metadata belongs to each tracker; it must stay stable within its own tracker.
    assert.deepEqual(actual.dependencies, initial.find((item) => item.id === ids.get(1))!.dependencies);
    assert.equal(actual.ado_id, 1); assert.equal(actual.ado_type, "Task");
    assert.equal(actual.ado_org_url, f.org); assert.equal(actual.ado_project, "Project");
    assert.equal(actual.ado_url, `${f.org}/_apis/wit/workItems/1`);
    assert.equal(actual.ado_area_path, area); assert.equal(actual.ado_iteration_path, iteration);
    assert.equal(actual.ado_rev, f.items.get(1)!.rev);
    const before = snapshot(f.pmRoot);
    assert.equal((await f.command(mode)).ok, true);
    assert.deepEqual(snapshot(f.pmRoot), before, `${sequence}: exact replay must not mutate history`);
    if (sequence % 10 === 0) {
      const latest = f.items.get(1)!;
      const old = archive[random(archive.length)]!;
      f.items.set(1, structuredClone(old));
      const replay = await f.command("import");
      assert.equal(replay.ok, false, `${sequence}: older revision input must be refused`);
      assert.deepEqual(snapshot(f.pmRoot), before);
      f.items.set(1, latest);
    }
  }
  t.diagnostic(JSON.stringify({ sequences: testDepth(500), mode_counts: modeCounts, exact_replays: testDepth(500), older_replays: Math.ceil(testDepth(500) / 10) }));
});

test("refresh-plan host JSON and TOON work without git and leave item/history bytes unchanged", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("import")).ok, true);
  const before = snapshot(f.pmRoot);
  const env = { PATH: "", GIT_CEILING_DIRECTORIES: tmpdir() };
  const json = await f.host(["ado", "refresh-plan", "--fields", "title,status,relations", "--json"], env);
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const plan = JSON.parse(json.stdout) as { cost: { pm_mutations: number; hydrate_reads: number }; unchanged: number[] };
  assert.equal(plan.cost.pm_mutations, 0); assert.equal(plan.cost.hydrate_reads, 0); assert.deepEqual(plan.unchanged, [1]);
  const toon = await f.host(["ado", "refresh-plan", "--fields", "title,status", "--output-format", "toon"], env);
  assert.equal(toon.code, 0, toon.stdout + toon.stderr); assert.match(toon.stdout, /pm_mutations: 0/u);
  const refused = await f.host(["ado", "refresh-plan", "--fields", "unknown", "--json"], env);
  assert.equal(refused.code, 2); assert.equal(JSON.parse(refused.stdout).code, "invalid_input");
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("older remote revision snapshots refuse import, export and sync before any mutations", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("import")).ok, true);
  f.items.get(1)!.rev = 2; f.items.get(1)!.fields["System.Title"] = "Newer snapshot";
  assert.equal((await f.command("import")).ok, true);
  const before = snapshot(f.pmRoot);
  f.items.get(1)!.rev = 1; f.items.get(1)!.fields["System.Title"] = "Older snapshot";
  for (const mode of ["import", "export", "sync"]) {
    assert.equal((await f.command(mode)).code, "ADO_CONFLICT"); assert.deepEqual(snapshot(f.pmRoot), before);
  }
  await assert.rejects(resolver(f).plan((await row(f.pm)).id), { code: "stale_remote" });
});

test("an older Azure reply is refused by the observed history or the per-field agreement alone", async (t) => {
  /** Refuse the first Azure snapshot in every mode although the stored item revision permits it. */
  const refuses = async (prepare: (f: SyncFixture, item: runtimeSdk.ItemMetadata) => Promise<void>) => {
    const { f, item } = await importedFixture(t);
    const older = structuredClone(f.items.get(1)!);
    await prepare(f, item);
    f.items.set(1, older);
    const before = snapshot(f.pmRoot);
    for (const mode of ["import", "export", "sync"]) {
      const refused = await f.command(mode);
      assert.equal(refused.code, "ADO_CONFLICT");
      assert.match(refused.error!, /older revision than durable local recovery/u);
      assert.deepEqual(snapshot(f.pmRoot), before);
    }
  };
  /** Store field agreements at one revision outside sync, which history does not count as observed. */
  const agree = (item: runtimeSdk.ItemMetadata, revision: number) => {
    const base = JSON.parse(String(item.ado_sync_base)) as Record<string, unknown>;
    const revisions = JSON.parse(String(base.ado_agreed_revisions)) as Record<string, number>;
    return JSON.stringify({ ...base, ado_agreed_revisions: JSON.stringify(Object.fromEntries(Object.keys(revisions).map((key) => [key, revision]))) });
  };
  await refuses(async (f, item) => {
    advanceAzureFields(f, 1, { "System.Title": "Newer observation" });
    assert.equal((await f.command("import")).ok, true);
    await f.setFields(item.id, { ado_rev: 1, ado_sync_base: agree(await row(f.pm), 1) });
  });
  await refuses(async (f, item) => { await f.setFields(item.id, { ado_sync_base: agree(item, 2) }); });
});

/** Independent projections for the two-sided, interruptible three-way reference model. */
/**
 * Random two-sided sequences on one item. Four tests share the 512 sequences: every sequence adds to the history of the item,
 * and with all of them in one tracker the last ones take several times as long as the first ones.
 */
async function twoSidedModel(t: test.TestContext, start: number): Promise<void> {
  const { f, rows } = await importedFixture(t, [1, 2, 3].map((id) => workItem(id, { "System.AssignedTo": "" })));
  const root = rows[0]!, remoteId = Number(root.ado_id);
  const peers = rows.filter((item) => item.id !== root.id);
  const byId = new Map(rows.map((item) => [item.id, Number(item.ado_id)]));
  f.response("wiql", { workItems: [{ id: remoteId }] });
  const options = { limit: 1 };
  const modelSettings = await readSettings(f.pmRoot);
  const located = (await runtimeSdk.locateItem(f.pmRoot, root.id, modelSettings.id_prefix, modelSettings.item_format, runtimeSdk.resolveItemTypeRegistry(modelSettings).type_to_folder))!;
  /** Read the real authoritative document using the SDK parser without command presentation overhead. */
  const readModelItem = async () => (await runtimeSdk.readLocatedItem(located, { schema: modelSettings.schema,
    extensionFieldNames: ["ado_id", "ado_rev", "ado_project", "ado_org_url", "ado_sync_base", "ado_area_path", "ado_iteration_path", "ado_url", "ado_type", "ado_sync_intent"] })).document.metadata;
  type State = Record<string, string | number | string[]>;
  /** Reference local projection reads native storage, independently of the production graph adapter. */
  const local = async (): Promise<State> => {
    const item = await readModelItem();
    const relations = (item.dependencies ?? []).filter((edge) => edge.kind === "related").map((edge) => JSON.stringify(["System.LinkTypes.Related", byId.get(edge.id)]));
    if (item.parent !== undefined) relations.push(JSON.stringify(["System.LinkTypes.Hierarchy-Reverse", byId.get(item.parent)]));
    return { title: item.title!, description: item.description ?? "", status: item.status!, priority: item.priority!,
      tags: [...item.tags!].sort(), assignee: item.assignee ?? "", ado_area_path: String(item.ado_area_path ?? ""), ado_iteration_path: String(item.ado_iteration_path ?? ""), relations: [...new Set(relations)].sort() };
  };
  /** Reference Azure projection reads the recording server's authoritative objects. */
  const remote = (): State => {
    const item = f.items.get(remoteId)!, fields = item.fields;
    return { title: String(fields["System.Title"]), description: String(fields["System.Description"] ?? ""),
      status: ({ New: "open", Active: "in_progress", Closed: "closed", Blocked: "blocked" } as Record<string, string>)[String(fields["System.State"])],
      priority: Number(fields["Microsoft.VSTS.Common.Priority"]), tags: String(fields["System.Tags"] ?? "").split(";").map((v) => v.trim()).filter(Boolean).sort(),
      assignee: String(fields["System.AssignedTo"] ?? ""), ado_area_path: String(fields["System.AreaPath"] ?? ""), ado_iteration_path: String(fields["System.IterationPath"] ?? ""),
      relations: (item.relations ?? []).map((edge) => JSON.stringify([edge.rel, Number(edge.url.split("/").at(-1))])).sort() };
  };
  /** Equality is defined by the independent canonical reference representation. */
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  /** Read the persisted base without using its production decoder. */
  const base = async (): Promise<State> => JSON.parse(String((await readModelItem()).ado_sync_base));
  let seed = start;
  /** Reproducible LCG covers edits, directions and interruption positions. */
  const random = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  let pending = new Map<string, Map<string, State[string]>>();
  const witnesses = new Map<string, Set<string>>();
  let invariantFailure: Error | undefined;
  /** Only paired actual reads can certify a new value; requests and accepted snapshots cannot. */
  const witness = async () => {
    const l = await local(), r = remote();
    for (const key of Object.keys(l)) if (same(l[key], r[key])) {
      if (!witnesses.has(key)) witnesses.set(key, new Set());
      witnesses.get(key)!.add(JSON.stringify(l[key]));
      for (const [side, value] of pending.get(key) ?? []) if (same(value, l[key])) pending.get(key)!.delete(side);
    }
  };
  /** Every newly published base key must have a real post-operation equality witness. */
  const invariant = async () => {
    const b = await base();
    for (const [key, value] of Object.entries(b)) if (!["ado_base_partial", "ado_base_fields", "ado_agreed_revisions"].includes(key) && !witnesses.get(key)?.has(JSON.stringify(value))) {
      invariantFailure = new Error(`unwitnessed base ${key}: ${JSON.stringify(value)}`); throw invariantFailure;
    }
  };
  await witness();
  const wireNames: Record<string, string> = { title: "System.Title", description: "System.Description", status: "System.State", priority: "Microsoft.VSTS.Common.Priority", tags: "System.Tags", assignee: "System.AssignedTo", ado_area_path: "System.AreaPath", ado_iteration_path: "System.IterationPath" };
  /** Explicit operator resolution after a reported conflict aligns Azure to the retained local state. */
  const resolve = async () => {
    const l = await local(), item = f.items.get(remoteId)!;
    const saved = await readModelItem();
    if (same(l, remote()) && Object.keys(l).every((key) => same(l[key], (JSON.parse(String(saved.ado_sync_base)) as State)[key])) && saved.ado_rev === item.rev && saved.ado_sync_intent === undefined) { await witness(); await invariant(); return; }
    for (const [key, wire] of Object.entries(wireNames)) item.fields[wire] = key === "status" ? ({ open: "New", in_progress: "Active", closed: "Closed", blocked: "Blocked" } as Record<string, string>)[String(l[key])] : key === "tags" ? (l.tags as string[]).join("; ") : l[key];
    item.relations = (l.relations as string[]).map((edge) => { const [rel, id] = JSON.parse(edge) as [string, number]; return { rel, url: `${f.org}/_apis/wit/workItems/${id}` }; });
    item.rev++;
    await witness();
    const result = await f.observed("sync", async () => { await witness(); }, options);
    assert.equal(result.ok, true, JSON.stringify(result));
    await invariant();
  };
  const operations = ["title", "description", "assignee", "priority", "tags", "ado_area_path", "ado_iteration_path", "status", "relations"];
  const counts: Record<string, number> = {}, boundaries = new Set<string>();
  let interrupted = 0, conflicts = 0, successes = 0;
  /** Apply an actor edit through the real SDK or the authoritative fake server, then record its actual value. */
  const edit = async (side: "local" | "remote", key: string, sequence: number): Promise<State[string]> => {
    const value = key === "priority" ? random(5) : key === "tags" ? (random(3) ? [`${side}-${sequence}`] : []) : key === "status" ? ["open", "in_progress", "closed"][random(3)]! : key === "relations" ? random(3) : key === "title" ? `${side} ${sequence}` : random(3) ? `${side} ${sequence}` : "";
    counts[`${side}:${key}`] = (counts[`${side}:${key}`] ?? 0) + 1;
    if (side === "local") {
      if (key === "relations") {
        await f.pm.update(root.id, { unset: ["parent"], depRemove: [...new Set((await readModelItem()).dependencies?.map((edge) => edge.id) ?? [])] });
        if (value !== 0) await f.pm.update(root.id, random(2) ? { parent: peers[Number(value) - 1]!.id } : { dep: [`id=${peers[Number(value) - 1]!.id},kind=related,source_kind=System.LinkTypes.Related`] });
      } else if (key.startsWith("ado_")) await f.setFields(root.id, { [key]: String(value) });
      else await f.pm.update(root.id, key === "status" ? { status: String(value), closeReason: "Reference close", force: true } : key === "tags" ? { tags: JSON.stringify(value) } : key === "assignee" && value === "" ? { unset: ["assignee"] } : { [key]: value });
      return (await local())[key];
    }
    const item = f.items.get(remoteId)!;
    if (key === "relations") item.relations = value === 0 ? [] : [{ rel: random(2) ? "System.LinkTypes.Related" : "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/${byId.get(peers[Number(value) - 1]!.id)}` }];
    else item.fields[wireNames[key]] = key === "status" ? ({ open: "New", in_progress: "Active", closed: "Closed" } as Record<string, string>)[String(value)] : key === "tags" ? (value as string[]).join("; ") : value;
    item.rev++;
    return remote()[key];
  };
  await f.pm.update(root.id, { title: "Reference interrupted scalar" });
  f.items.get(remoteId)!.relations = [{ rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/${byId.get(peers[0]!.id)}` }];
  f.items.get(remoteId)!.rev++;
  let reviewed = false;
  await f.observed("sync", async (event) => {
    await witness(); await invariant();
    if (event.phase === "after" && event.boundary === "remote" && event.operation.startsWith("PATCH")) { reviewed = true; throw new Error("Reviewed interruption"); }
  }, options);
  assert.equal(reviewed, true);
  const recovered = await f.observed("sync", async () => { await witness(); await invariant(); }, options);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal((remote().relations as string[]).length, 1, "recovery must import, never erase, the remote edit");
  assert.deepEqual(await local(), remote());
  for (let sequence = 0; sequence < testDepth(128); sequence++) {
    await resolve();
    const mode = (["import", "export", "sync"] as const)[sequence % 3]!;
    pending = new Map<string, Map<string, State[string]>>();
    /** Keep each actor's latest edit for a key; a typed conflict is the only permitted unresolved result. */
    const actor = async (side: "local" | "remote", key: string) => {
      const before = side === "local" ? await local() : remote();
      await edit(side, key, sequence);
      const after = side === "local" ? await local() : remote();
      for (const changed of Object.keys(before)) if (!same(before[changed], after[changed])) {
        const existing = pending.get(changed) ?? new Map<string, State[string]>();
        existing.set(side, after[changed]); pending.set(changed, existing);
      }
      await witness();
    };
    // Directed commands start with an edit on their source; sync starts with edits on both sides.
    await actor(mode === "import" ? "remote" : "local", operations[sequence % operations.length]!);
    if (mode === "sync") await actor("remote", operations[random(operations.length)]!);
    const l0 = await local(), r0 = remote(), b0 = await base();
    const expectedImports: string[] = [], expectedExports: string[] = [], expectedConflicts: string[] = [];
    for (const key of Object.keys(l0)) {
      if (same(l0[key], r0[key])) continue;
      if (mode === "import") expectedImports.push(key);
      else if (mode === "export") expectedExports.push(key);
      else if (same(l0[key], b0[key])) {
        if (key === "relations" && (l0[key] as string[]).some((edge) => !(r0[key] as string[]).includes(edge))) expectedConflicts.push(key);
        else expectedImports.push(key);
      } else if (same(r0[key], b0[key])) expectedExports.push(key);
      else expectedConflicts.push(key);
    }
    const selectedOptions = mode === "export" ? { limit: 3 } : options;
    const preview = await f.command(mode, { ...selectedOptions, dryRun: true });
    const rootPlan = preview.plans.find((entry) => entry.ado_id === remoteId)!;
    if (expectedConflicts.length) {
      assert.equal(preview.code, "ADO_CONFLICT");
      assert.deepEqual(Object.keys(preview.conflicts[0]!.fields).sort(), expectedConflicts.sort());
    } else {
      assert.ok(preview.ok || mode === "export" && preview.code === "ADO_CONFLICT", JSON.stringify(preview));
      assert.deepEqual(rootPlan.import_fields.sort(), expectedImports.sort());
      assert.deepEqual(rootPlan.export_fields.sort(), expectedExports.sort());
    }
    const target = Math.floor(sequence / 3) % 36;
    let position = 0;
    let interruptedBoundary: SyncBoundary | undefined;
    const result = await f.observed(mode, async (event) => {
      await witness();
      await invariant();
      boundaries.add(`${mode}:${event.phase}:${event.boundary}:${event.operation}`);
      if (position++ === target) {
        interruptedBoundary = event; interrupted++;
        // Both actors can edit while the command is suspended, including after an accepted PATCH.
        await actor("local", operations[random(operations.length)]!);
        await actor("remote", operations[random(operations.length)]!);
        throw new Error("Model process interruption");
      }
    }, selectedOptions);
    // An interrupted command cannot report success. Subsequent ordinary sync must preserve or conflict.
    if (interruptedBoundary !== undefined) assert.equal(result.ok, false,
      `interruption seed=${seed} sequence=${sequence} mode=${mode} position=${target} boundary=${JSON.stringify(interruptedBoundary)}`);
    const resumed = await f.observed("sync", async () => { await witness(); await invariant(); }, options);
    await invariant();
    assert.ifError(invariantFailure);
    if (resumed.ok) { successes++; assert.deepEqual(await local(), remote(), `success mismatch seed=${seed} sequence=${sequence}`); }
    else { conflicts++; assert.equal(resumed.code, "ADO_CONFLICT", JSON.stringify(resumed)); }
    const l = await local(), r = remote();
    for (const [key, edits] of pending) for (const value of edits.values()) {
      assert.ok(same(l[key], value) || same(r[key], value) || !resumed.ok && (resumed.error !== undefined || resumed.conflicts.some((conflict) => Object.hasOwn(conflict.fields, key))), `lost ${key} edit seed=${seed} sequence=${sequence}: ${JSON.stringify({ value, l, r, result, resumed, pending: [...pending].map(([k,v])=>[k,[...v]]) })}`);
    }
    // Further edits after restart exercise a fresh plan rather than only immediate replay.
    await resolve();
    const k = operations[random(operations.length)]!;
    const retained = await edit(sequence % 2 ? "local" : "remote", k, sequence + 1000);
    await witness();
    const further = await f.observed("sync", async () => { await witness(); await invariant(); }, options);
    assert.ok(further.ok || further.code === "ADO_CONFLICT", JSON.stringify(further));
    if (further.ok) assert.deepEqual(await local(), remote());
    assert.ok(same((await local())[k], retained) || same(remote()[k], retained) || !further.ok);
    assert.equal(f.items.size, 3, "model must never create a duplicate object");
    if ((sequence + 1) % 64 === 0) t.diagnostic(`two-sided model completed ${sequence + 1}/128 sequences`);
  }
  assert.ok(interrupted >= Math.ceil(testDepth(128) * 200 / 512));
  assert.ok(successes > 0 && conflicts > 0);
  for (const side of ["local", "remote"]) for (const key of operations) assert.ok(counts[`${side}:${key}`], `${side} ${key} missing`);
  t.diagnostic(JSON.stringify({ sequences: testDepth(128), seed: `0x${start.toString(16)}`, interrupted, successes, conflicts, boundaries: [...boundaries].sort(), actor_operations: counts }));
}

test("round-3 model: 128 of 512 two-sided sequences (part 1 of 4) preserve edits and witness every base advance", (t) => twoSidedModel(t, 0x37a9c521));
test("round-3 model: 128 of 512 two-sided sequences (part 2 of 4) preserve edits and witness every base advance", (t) => twoSidedModel(t, 0x5be0cd19));
test("round-3 model: 128 of 512 two-sided sequences (part 3 of 4) preserve edits and witness every base advance", (t) => twoSidedModel(t, 0x1f83d9ab));
test("round-3 model: 128 of 512 two-sided sequences (part 4 of 4) preserve edits and witness every base advance", (t) => twoSidedModel(t, 0x9b05688c));

test("explicit status aliases override defaults but ambiguous user maps refuse before remote effects", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ title: "Explicit alias", type: "Task" });
  await f.pm.update(item.id, { status: "closed", closeReason: "Alias export fixture" });
  f.env.ADO_EXPORT_STATE_MAP = JSON.stringify({ " CLOSED ": "Done" });
  assert.equal((await f.command("export")).ok, true);
  assert.equal(f.items.get(1)!.fields["System.State"], "Done");
  f.env.ADO_EXPORT_STATE_MAP = JSON.stringify({ closed: "Done", " CLOSED ": "Closed" });
  const before = snapshot(f.pmRoot), calls = f.requests.length;
  assert.equal((await f.command("sync")).code, "ADO_USAGE");
  assert.equal(f.requests.length, calls);
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("round-8 fixed: a peer edit to a captured but unselected item refuses before a neighboring Azure create", async (t) => {
  const f = await fixture(t, []);
  await f.pm.create({ title: "Selected neighbor", type: "Task" });
  await f.pm.create({ title: "Unselected peer target", type: "Task" });
  // The command selects the first listed local item only; the peer edits the other captured head.
  const rows = (await f.pm.listAllComplete()).items;
  assert.equal(rows.length, 2);
  const selected = rows[0]!, unselected = rows[1]!, original = selected.title;
  let edited = false;
  const result = await f.observed("sync", async (event) => {
    // Edit after the fence captured every head but before the query selects only the first item.
    if (!edited && event.boundary === "remote" && event.phase === "before" && event.operation.includes("wiql")) {
      edited = true;
      await f.pm.update(unselected.id, { title: "Peer edit during planning" });
    }
  }, { limit: 1 });
  assert.equal(edited, true);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, "ADO_CONFLICT");
  assert.equal(f.items.size, 0, "no Azure item may be created after an undetected peer edit");
  assert.equal((await f.pm.get(unselected.id)).item.title, "Peer edit during planning");
  assert.equal((await f.pm.get(selected.id)).item.title, original);
});

test("round-3 fixed: interrupted scalar PATCH never promotes an unimported remote relation", async (t) => {
  const { f, root, peer } = await importedPair(t);
  await f.pm.update(root.id, { title: "Local scalar edit" });
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Related", 2)], true);
  await interruptAcceptedSyncPatch(f, "Lost response after scalar acceptance", { limit: 1 });
  assert.deepEqual(JSON.parse(String((await f.pm.get(root.id)).item.ado_sync_base)).relations, []);
  const result = await f.command("sync", { limit: 1 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.items.get(1)!.fields["System.Title"], "Local scalar edit");
  assert.equal(f.items.get(1)!.relations!.length, 1);
  assert.ok((await f.pm.get(root.id)).item.dependencies!.some((edge) => edge.id === peer.id));
});

test("round-3 read-back fences refuse missing and older Azure state without advancing agreement", async (t) => {
  for (const outcome of ["missing", "older"] as const) await t.test(outcome, async (sub) => {
    const { f, item } = await importedFixture(sub);
    const originalBase = item.ado_sync_base;
    advanceAzureFields(f, 1, { "System.Title": "New remote title" });
    let batches = 0;
    f.afterBatch(async () => {
      if (++batches === 1) f.response("workitemsbatch", { value: outcome === "missing" ? [] : [workItem(1)] });
    });
    const result = await f.command("import");
    assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
    const kept = (await f.pm.get(item.id)).item;
    assert.equal(kept.title, "New remote title");
    assert.equal(kept.ado_sync_base, originalBase);
    assert.equal(kept.ado_rev, 1);
  });
  const f = await fixture(t, [workItem(1), workItem(2)]);
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  assert.equal((await f.command("import")).ok, true);
  await assert.rejects(readLocalAgreement(f.pm, "fixture-missing", config), /disappeared/u);
  const rows = (await f.pm.listAllComplete()).items, root = rows[0]!, peer = rows[1]!;
  assert.equal((await readLocalAgreement(f.pm, root.id, config)).identities.size, 2);
  await f.setFields(peer.id, { ado_org_url: "https://dev.azure.com/other" });
  assert.equal((await readLocalAgreement(f.pm, root.id, config)).identities.size, 1);
  await f.setFields(peer.id, { ado_org_url: f.org, ado_id: 1.5 });
  assert.equal((await readLocalAgreement(f.pm, root.id, config)).identities.size, 1);
  await f.setFields(root.id, { ado_project: "Other" });
  await assert.rejects(readLocalAgreement(f.pm, root.id, config, root.updated_at), { exitCode: 4 });
});

test("round-3 SDK validation refusal preserves synced data and its agreed base", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("import")).ok, true);
  const before = (await row(f.pm));
  const history = readFileSync(join(f.pmRoot, "history", `${before.id}.jsonl`), "utf8");
  advanceAzureFields(f, 1, { "System.Title": "" });
  const result = await f.command("import");
  assert.equal(result.code, "ADO_REMOTE", JSON.stringify(result));
  const after = await row(f.pm);
  assert.ok(after.ado_sync_intent, "failed apply keeps its durable integration intent");
  const unchanged = (value: typeof before) => Object.fromEntries(Object.entries(value).filter(([key]) => !["updated_at", "ado_sync_intent"].includes(key)));
  assert.deepEqual(unchanged(after), unchanged(before));
  assert.ok(readFileSync(join(f.pmRoot, "history", `${before.id}.jsonl`), "utf8").startsWith(history));
});

test("round-3 scalar resolution acknowledges only agreed keys and leaves remote links for sync", async (t) => {
  const { f, root, peer } = await importedPair(t);
  await f.pm.update(root.id, { title: "Resolved local scalar" });
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Related", 2)], true);
  const service = resolver(f), plan = choices(await service.plan(root.id));
  await assert.rejects(service.apply(plan), { code: "ado_partial_apply" });
  const partial = (await f.pm.get(root.id)).item, base = JSON.parse(String(partial.ado_sync_base));
  assert.equal(base.title, "Resolved local scalar");
  assert.deepEqual(base.relations, []);
  assert.equal(partial.ado_rev, 1);
  assert.equal(f.items.get(1)!.relations!.length, 1);
  assert.equal((await f.command("sync", { limit: 1 })).ok, true);
  assert.ok((await f.pm.get(root.id)).item.dependencies!.some((edge) => edge.id === peer.id));
  assert.equal((await service.apply(plan)).replayed, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
});

test("round-3 local scalar reversion during partial import remains a conflict after restart", async (t) => {
  const { f, item } = await importedFixture(t);
  const original = item.title;
  advanceAzureFields(f, 1, { "System.Title": "New remote scalar" });
  let hit = false;
  const interrupted = await f.observed("import", async (event) => {
    if (!hit && event.boundary === "local" && event.phase === "after" && event.operation === "update") {
      hit = true; await f.pm.update(item.id, { title: original });
    }
  });
  assert.equal(hit, true); assert.equal(interrupted.code, "ADO_CONFLICT");
  const resumed = await f.command("sync");
  assert.equal(resumed.code, "ADO_CONFLICT");
  assert.ok(resumed.conflicts[0]!.fields.title);
  assert.equal((await f.pm.get(item.id)).item.title, original);
  assert.equal(f.items.get(1)!.fields["System.Title"], "New remote scalar");
  const service = resolver(f), plan = choices(await service.plan(item.id));
  assert.equal((await service.apply(plan)).ok, true);
  assert.equal((await f.pm.get(item.id)).item.ado_sync_intent, undefined);
  assert.equal((await f.command("sync")).ok, true);
});

test("guarded SDK commands name a removed module link while bound read-only refresh works", async (t) => {
  const f = await fixture(t);
  const { item } = await f.pm.create({ title: "Read-only linked seed", type: "Task" });
  await f.setFields(item.id, { ado_id: 1, ado_rev: 1, ado_project: "Project", ado_org_url: f.org });
  rmSync(join(f.root, "node_modules/@unbrained/pm-cli"));
  const before = snapshot(f.pmRoot);
  const sourceRefusal = await f.observed("import", () => {}, {}, [join(f.root, "package.json")]);
  assert.equal(sourceRefusal.code, "ADO_USAGE");
  assert.match(sourceRefusal.error!, /host links its SDK/u);
  for (const mode of ["import", "export", "sync"]) {
    const result = await f.host(["ado", mode, "--json"], { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot });
    assert.equal(result.code, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /ADO_USAGE[\s\S]*host links its SDK/u);
  }
  assert.deepEqual(snapshot(f.pmRoot), before);
  const refresh = await f.host(["ado", "refresh-plan", "--fields", "title,status,relations", "--json"], { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot });
  assert.equal(refresh.code, 0, refresh.stdout + refresh.stderr);
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("forward-only recovery discards malformed or obsolete intents and replans without manual repair", async (t) => {
  const { f, item } = await importedFixture(t);
  advanceAzureFields(f, 1, { "System.Title": "Awaiting local apply" });
  let hit = false;
  await f.observed("import", (event) => {
    if (event.boundary === "local" && event.phase === "after" && event.operation === "local-prepared") { hit = true; throw new Error("Stop after durable plan"); }
  });
  assert.equal(hit, true);
  const original = String((await f.pm.get(item.id)).item.ado_sync_intent);
  const plan = JSON.parse(original) as Record<string, unknown>;
  const missingProof: Record<string, unknown> = { ...plan, version: "different-inspected-revision" };
  missingProof.plan = resolutionDigest([plan.scope, item.id, missingProof.version]);
  const invalid = ["{", "null", "[]", ...[{ ...plan, schema: "invalid" }, { ...plan, scope: "wrong" }, { ...plan, version: 7 }, { ...plan, plan: "wrong" },
    { ...plan, wanted: null }, { ...plan, wanted: 7 }, { ...plan, wanted: [] }, { ...plan, wanted: { status: "not-a-status" } }, { ...plan, seen: null }, { ...plan, seen: 7 }, { ...plan, seen: [] },
    { ...plan, remote: null }, { ...plan, remote: 7 }, { ...plan, remote: { id: 0, revision: 1 } }, { ...plan, remote: { id: 1.5, revision: 1 } }, { ...plan, remote: { id: 99, revision: 1 } }, { ...plan, remote: { id: 1, revision: 0 } }, { ...plan, remote: { id: 1, revision: 1.5 } }, { ...plan, close: null }, { ...plan, close: 7 },
    { ...plan, close: { status: 7, assignee: "", transaction: "invalid" } }, { ...plan, close: { status: "closed", assignee: 7, transaction: "invalid" } },
    { ...plan, close: { status: "closed", assignee: "", transaction: "invalid" } }, missingProof].map((value) => JSON.stringify(value)), original];
  for (const value of invalid) {
    await f.setFields(item.id, { ado_sync_intent: value }, [], "bulk-item-transaction ado-local-obsolete apply");
    const result = await f.command("sync");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal((await f.pm.get(item.id)).item.title, "Awaiting local apply");
    await assertObsoleteIntentRetired(f, item.id);
  }
});

test("native close recovery finishes assignment before any export can reverse it", async (t) => {
  for (const mode of ["sync", "import", "export"] as const) await t.test(mode, async (sub) => {
    const { f, item } = await importedFixture(sub);
    const intended = f.items.get(1)!.fields["System.AssignedTo"];
    advanceAzureFields(f, 1, { "System.State": "Closed" });
    let hit = false;
    await f.observed("import", (event) => {
      if (event.boundary === "local" && event.phase === "after" && event.operation === "close") { hit = true; throw new Error("Native close durable, assignment not finished"); }
    });
    assert.equal(hit, true);
    assert.equal((await f.pm.get(item.id)).item.assignee, undefined);
    const dry = await f.command(mode, { dryRun: true });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.ok(dry.plans[0]!.import_fields.includes("assignee"), "preview replans the remaining forward assignment");
    const result = await f.command(mode);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal((await f.pm.get(item.id)).item.assignee, "fixture@example.invalid");
    assert.deepEqual(f.items.get(1)!.fields["System.AssignedTo"], intended);
    assert.equal((await f.pm.get(item.id)).item.ado_sync_intent, undefined);
    assert.ok(f.requests.every((request) => request.method !== "PATCH"));

  });
});

test("forward-only reviewer intent fixture accepts legacy compensation history and preserves the peer on every command", async (t) => {
  const { f, item } = await importedFixture(t);
  advanceAzureFields(f, 1, { "System.State": "Closed" });
  let hit = false;
  const stopped = await f.observed("import", async (event) => {
    if (!hit && event.boundary === "local" && event.phase === "before" && event.operation === "close-prepared") {
      hit = true; await f.pm.update(item.id, { title: "Peer during close preparation" });
    }
  });
  assert.ok(hit);
  assert.equal(stopped.kind, "sync_conflict");
  assert.equal(stopped.sync_conflict!.pm_id, item.id);
  assert.equal(stopped.sync_conflict!.fields.title.current, "Peer during close preparation");
  const checkpoint = JSON.parse(String((await f.pm.get(item.id)).item.ado_sync_intent)) as { scope: string; remote: { id: number; revision: number } };
  const legacy = { schema: "pm-ado/local/1", scope: checkpoint.scope, version: item.updated_at,
    plan: resolutionDigest([checkpoint.scope, item.id, item.updated_at]), remote: checkpoint.remote,
    wanted: remoteValues(f.items.get(1)!, IMPORT_STATE_MAP), seen: remoteValues(f.items.get(1)!, IMPORT_STATE_MAP) };
  const priorIntent = JSON.stringify(legacy);
  await writeLegacySyncIntent(f, item.id, priorIntent, { message: `bulk-item-transaction ado-local-${legacy.plan} apply` });
  // Actual older schema: close preparation changed the intent before its own compensation restored it.
  await writeLegacySyncIntent(f, item.id, JSON.stringify({
    ...legacy, close: { status: "closed", assignee: "fixture@example.invalid", transaction: `close-${"a".repeat(64)}` },
  }), { message: `bulk-item-transaction ado-sync-${legacy.plan}-close-prepared apply` });
  await writeLegacySyncIntent(f, item.id, priorIntent, {
    skipNoop: false, message: "Verify native Azure mutation", historyContext: { ado_native_conflict: true, ado_native_write: "a".repeat(64) },
  });
  for (const mode of ["import", "export", "sync"] as const) {
    const result = await f.observed(mode, () => {});
    assert.ok(result.ok || result.code === "ADO_CONFLICT", JSON.stringify(result));
    assert.doesNotMatch(result.error ?? "", /history proof|Invalid local sync intent|repair/iu);
    assert.equal((await f.pm.get(item.id)).item.title, "Peer during close preparation");
  }
  assert.equal((await f.command("sync")).ok, true);
  await assertObsoleteIntentRetired(f, item.id);
});

test("forward-only JSON and TOON conflicts expose item/base/current evidence without git", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.pm.update(item.id, { title: "Peer title" });
  advanceAzureFields(f, 1, { "System.Title": "Remote title" });
  const before = snapshot(f.pmRoot), isolated = { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot };
  const json = await f.host(["ado", "sync", "--json"], isolated);
  assert.equal(json.code, 4, json.stdout + json.stderr);
  const receipt = JSON.parse(json.stdout) as { kind: string; sync_conflict: { pm_id: string; fields: Record<string, { base: unknown; current: unknown }> } };
  assert.equal(receipt.kind, "sync_conflict"); assert.equal(receipt.sync_conflict.pm_id, item.id);
  assert.deepEqual(receipt.sync_conflict.fields.title, { base: "Remote 1", current: "Peer title" });
  const toon = await f.host(["ado", "sync", "--output-format", "toon"], isolated);
  assert.equal(toon.code, 4, toon.stdout + toon.stderr);
  assert.match(toon.stdout, /kind: "?sync_conflict"?/u);
  assert.match(toon.stdout, /Peer title/u);
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("forward-only post-birth retries preserve mapped peer edits after the original invocation stopped", async (t) => {
  const f = await fixture(t, [workItem(2), workItem(3)]);
  assert.equal((await f.command("import")).ok, true);
  const rows = (await f.pm.listAllComplete()).items, b = rows.find((item) => item.ado_id === 3)!;
  seedSelectedChild(f);
  let created = "";
  const stopped = await f.observed("import", async (event) => {
    if (event.boundary === "local" && event.phase === "after" && event.operation === "create") {
      created = event.item!; await f.pm.update(created, { parent: b.id, title: "Peer after birth" });
    }
  }, { limit: 1 });
  assert.equal(stopped.kind, "sync_conflict");
  for (const mode of ["import", "sync"] as const) {
    const result = await f.observed(mode, () => {}, { limit: 1 });
    assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
    const actual = (await f.pm.get(created)).item;
    assert.equal(actual.title, "Peer after birth"); assert.equal(actual.parent, b.id);
  }
  assert.equal((await f.pm.listAllComplete()).items.length, 3);
});

test("forward-only native dispatch crash points replan with no compensation or intent repair", async (t) => {
  for (const phase of ["before", "dispatched", "after"]) for (const edit of [false, true]) await t.test(`${phase}:${edit}`, async (sub) => {
    const { f, item } = await importedFixture(sub);
    f.items.get(1)!.fields["System.Description"] = "Forward native value"; f.items.get(1)!.rev++;
    let prepared = false;
    await f.observed("import", (event) => {
      if (event.boundary === "local" && event.operation === "local-prepared" && event.phase === "after") { prepared = true; throw new Error("Stop after prepare"); }
    });
    assert.ok(prepared);
    const pending = JSON.parse(String((await f.pm.get(item.id)).item.ado_sync_intent)) as { plan: string };
    const child = fork(join(repo, "test/helpers/forward-write-crash-worker.ts"), [f.pmRoot, item.id, pending.plan, phase],
      { cwd: f.root, env: { ...f.env, GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot }, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "", hit = false;
    child.stderr!.on("data", (data: Buffer) => { stderr += data.toString(); });
    sub.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    child.on("message", () => { hit = true; child.kill("SIGKILL"); });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => { child.once("error", reject); child.once("exit", (_code, signal) => resolve(signal)); });
    assert.equal(signal, "SIGKILL", stderr); assert.ok(hit);
    if (edit) await f.pm.update(item.id, { title: "Peer after native crash" });
    for (const mode of ["sync", "import", "export"] as const) {
      const result = await f.observed(mode, () => {});
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.doesNotMatch(result.error ?? "", /history proof|repair/iu);
    }
    const settled = (await f.pm.get(item.id)).item;
    assert.equal(settled.description, "Forward native value");
    assert.equal(f.items.get(1)!.fields["System.Description"], "Forward native value", "a typed conflict retains the unapplied remote edit");
    if (edit) assert.equal(settled.title, "Peer after native crash");
    assert.equal(settled.ado_sync_intent, undefined);
    assert.equal((await f.pm.listAllComplete()).items.length, 1); assert.equal(f.items.size, 1);
    assert.ok((await runtimeSdk.readHistorySnapshot(runtimeSdk.getHistoryPath(f.pmRoot, item.id), item.id)).entries.every((event) => event.message !== "Verify native Azure mutation"));
  });
});

for (const mode of ["import", "export", "sync"] as const) test(`forward-only boundary matrix ${mode}: every crash and second-process peer edit resumes without rollback or repair`, async (t) => {
  /** Prepare one linked item and two real mapped hierarchy endpoints. */
  const setup = async (sub: test.TestContext, mode: "import" | "export" | "sync") => {
    const { f, rows } = await importedFixture(sub, [workItem(1), workItem(2), workItem(3)]);
    const item = mode === "export" ? rows[0]! : rows.find((row) => row.ado_id === 1)!;
    const parent = rows.find((row) => row.id !== item.id)!;
    if (mode === "export") await f.pm.update(item.id, { title: "Planned title" });
    else { f.items.get(1)!.fields["System.Title"] = "Planned title"; advanceAzureFields(f, 1, { "System.State": "Closed" }); }
    f.response("wiql", { workItems: [{ id: Number(item.ado_id) }] });
    return { f, item, parent };
  };
    const probe = await setup(t, mode), trace: SyncBoundary[] = [];
    assert.equal((await probe.f.observed(mode, (event) => { trace.push(event); }, { limit: 1 })).ok, true);
    assert.ok(trace.length >= 6, "the fixture must exercise an applied sync plan");
    if (mode === "export") assert.ok(probe.f.requests.some((request) => request.method === "PATCH"), "export must exercise a remote write");
    for (let index = 0; index < trace.length; index++) for (const fault of ["crash", "peer"] as const) {
      await t.test(`${mode}:${index}:${fault}`, async (sub) => {
        const { f, item, parent } = await setup(sub, mode);
        let peer: runtimeSdk.GetResult["item"] | undefined;
        if (fault === "crash") await crashAt(f, mode, index, { limit: 1 });
        else {
          let position = 0;
          const result = await f.observed(mode, async () => {
            if (position++ !== index) return;
            const child = await f.host(["update", item.id, "--title", "Peer title", "--parent", parent.id,
              "--dep", `id=${parent.id},kind=related`, "--assignee", "peer-agent", "--force", "--json"],
              { GIT_CEILING_DIRECTORIES: tmpdir(), PATH: f.pmRoot });
            assert.equal(child.code, 0, child.stderr);
            peer = (await f.pm.get(item.id, { depth: "full" })).item;
          }, { limit: 1 });
          assert.ok(peer);
          assert.ok(result.ok || result.code === "ADO_CONFLICT", JSON.stringify(result));
        }
        for (let retry = 0; retry < 2; retry++) {
          const result = await f.observed("sync", () => {}, { limit: 1 });
          assert.ok(result.ok || result.code === "ADO_CONFLICT", JSON.stringify(result));
          assert.doesNotMatch(result.error ?? "", /history proof|Invalid local sync intent|repair/iu);
        }
        const actual = (await f.pm.get(item.id, { depth: "full" })).item;
        if (peer !== undefined) {
          for (const key of ["title", "parent", "dependencies", "assignee"]) assert.deepEqual(actual[key], peer[key], "no rollback may overwrite any peer field");
        }
        const rows = (await f.pm.listAllComplete()).items;
        assert.equal(rows.length, 3); assert.equal(f.items.size, 3);
        for (const row of rows) {
          const seen = new Set<string>(); let current: string | undefined = row.id;
          while (current !== undefined) { assert.ok(!seen.has(current)); seen.add(current); current = rows.find((entry) => entry.id === current)?.parent; }
        }
        for (const remote of f.items.values()) assert.equal(new Set((remote.relations ?? []).map((relation) => JSON.stringify([relation.rel, relation.url]))).size, (remote.relations ?? []).length);
      });
    }
    t.diagnostic(JSON.stringify({ mode, boundaries: trace.length, faults: 2, fields_per_peer: 4, cases: trace.length * 2 }));
});

test("inverse local relation writes retain an intent until that item's own read-back agrees", async (t) => {
  const { f, root, peer: child } = await importedPair(t);
  await f.setFields(child.id, {}, ["ado_rev"]);
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)], true);
  const imported = await f.command("import", { limit: 1 });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  const pending = (await f.pm.get(child.id)).item;
  assert.equal(pending.parent, root.id);
  assert.ok(pending.ado_sync_intent);
  assert.equal(pending.ado_rev, undefined);
  assert.deepEqual(JSON.parse(String(pending.ado_sync_base)).relations, []);
  // Observe Azure's inverse endpoint before acknowledging that endpoint's state.
  await acknowledgeInverse(f, child.id);
});

test("remote reversions after a partial local import propagate or conflict without an Azure reversal", async (t) => {
  for (const key of ["title", "relations"] as const) await t.test(key, async (sub) => {
    const { f, rows } = await importedFixture(sub, [workItem(1), workItem(2)]);
    const item = rowForAzure(rows, 1);
    const initialRevision = f.items.get(1)!.rev;
    if (key === "title") advanceAzureFields(f, 1, { "System.Title": "Remote transient title" });
    else setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Related", 2)], true);
    assert.equal(f.items.get(1)!.rev, initialRevision + 1, "the transient remote edit has its own revision");
    let hit = false;
    const partial = await f.observed("import", (event) => {
      if (!hit && event.boundary === "local" && event.phase === "after" && event.operation === "update") {
        hit = true;
        if (key === "title") f.items.get(1)!.fields["System.Title"] = item.title;
        else f.items.get(1)!.relations = [];
        f.items.get(1)!.rev++;
      }
    }, { limit: 1 });
    assert.equal(hit, true); assert.equal(partial.code, "ADO_CONFLICT");
    assert.equal(f.items.get(1)!.rev, initialRevision + 2, "the reversal is a second remote revision");
    const resumed = await f.command("sync", { limit: 1 });
    if (key === "title") {
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      assert.equal((await f.pm.get(item.id)).item.title, item.title);
    } else assert.equal(resumed.code, "ADO_CONFLICT");
    assert.equal(f.items.get(1)!.fields["System.Title"], item.title);
    assert.deepEqual(f.items.get(1)!.relations, []);
    assert.ok(f.requests.every((request) => request.method !== "PATCH"));
  });
});

test("durable local intent refuses an older Azure replay after interruption", async (t) => {
  const { f, item } = await importedFixture(t);
  const older = structuredClone(f.items.get(1)!);
  advanceAzureFields(f, 1, { "System.Title": "Newer observed state" });
  await f.observed("import", (event) => {
    if (event.boundary === "local" && event.phase === "after" && event.operation === "update") throw new Error("After local import before agreement");
  });
  assert.equal((await f.pm.get(item.id)).item.title, "Newer observed state");
  f.items.set(1, older);
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  assert.deepEqual(snapshot(f.pmRoot), before);
});


test("resolution refuses stale per-key agreement without an acknowledged item revision", async (t) => {
  const { f, item } = await importedFixture(t);
  f.items.get(1)!.rev = 2;
  f.items.get(1)!.fields["System.Title"] = "Witnessed newer title";
  assert.equal((await f.command("import")).ok, true);
  await f.setFields(item.id, {}, ["ado_rev"]);
  assert.equal((await resolver(f).plan(item.id)).remote.revision, 2);
  f.items.get(1)!.rev = 1;
  const before = snapshot(f.pmRoot);
  await assert.rejects(resolver(f).plan(item.id), { code: "stale_remote" });
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.ok(f.requests.every((request) => request.method !== "PATCH"));
});


test("unassigned terminal imports resume an interrupted close without inventing an assignment", async (t) => {
  const { f, item } = await importedFixture(t, [workItem(1, { "System.AssignedTo": "" })]);
  f.items.get(1)!.fields["System.State"] = "Closed";
  f.items.get(1)!.rev++;
  let interrupted = false;
  await f.observed("import", (event) => {
    if (event.boundary === "local" && event.operation === "close" && event.phase === "after") {
      interrupted = true; throw new Error("Close completed before agreement");
    }
  });
  assert.equal(interrupted, true);
  assert.equal((await f.pm.get(item.id)).item.assignee, undefined);
  assert.equal(JSON.parse(String((await f.pm.get(item.id)).item.ado_sync_base)).status, "open");
  assert.equal((await f.command("sync")).ok, true);
  const settled = (await f.pm.get(item.id)).item;
  assert.equal(settled.status, "closed");
  assert.equal(settled.assignee, undefined);
  assert.equal(settled.ado_sync_intent, undefined);
  assert.equal(JSON.parse(String(settled.ado_sync_base)).status, "closed");
  assert.ok(f.requests.every((request) => request.method !== "PATCH"));
});


test("creation recovery removes a server-default relation absent from the explicit export", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("import")).ok, true);
  const created = await f.pm.create({ title: "Explicit export without links", type: "Task" });
  f.afterCreate(async () => {
    setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Related", 1)]);
  });
  const result = await f.command("export");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal((await f.pm.get(created.item.id)).item.ado_id, 2);
  assert.deepEqual(f.items.get(2)!.relations, []);
  assert.ok(f.requests.some((request) => request.method === "PATCH" && (request.body as JsonPatchOperation[]).some((operation) => operation.op === "remove" && operation.path === "/relations/0")));
  const writes = f.requests.filter((request) => request.method === "PATCH" || request.path.includes("/workitems/$")).length;
  assert.equal((await f.command("sync")).ok, true);
  assert.equal(f.requests.filter((request) => request.method === "PATCH" || request.path.includes("/workitems/$")).length, writes);
});

test("pending inverse endpoint refuses unagreed local relation ownership until Azure read-back matches", async (t) => {
  const { f, root, peer: child } = await importedPair(t);
  setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)], true);
  assert.equal((await f.command("import", { limit: 1 })).ok, true);
  assert.equal((await f.pm.get(child.id)).item.parent, root.id);
  assert.ok((await f.pm.get(child.id)).item.ado_sync_intent);
  f.response("wiql", { workItems: [{ id: 2 }] });
  const before = snapshot(f.pmRoot);
  const checkpoint = (await f.pm.get(child.id)).item.ado_sync_intent;
  const resumed = await f.command("sync");
  assert.equal(resumed.code, "ADO_CONFLICT", JSON.stringify(resumed));
  assert.ok(resumed.conflicts[0]!.fields.relations);
  assert.deepEqual(snapshot(f.pmRoot), before, "a detected conflict preserves every authoritative byte");
  assert.equal((await f.pm.get(child.id)).item.ado_sync_intent, checkpoint);
  assert.deepEqual(f.items.get(2)!.relations, []);
  assert.ok(f.requests.every((request) => request.method !== "PATCH"));
  await acknowledgeInverse(f, child.id);
});

test("round-4 graph ownership covers every affected endpoint regardless of selection or direction", async (t) => {
  for (const relation of ["System.LinkTypes.Hierarchy-Forward", "System.LinkTypes.Hierarchy-Reverse"]) {
    for (const edit of ["clear", "retarget", "dependency-and-clear"] as const) await t.test(`${relation}:${edit}`, async (sub) => {
      const { f, rows } = await importedFixture(sub, [workItem(1), workItem(2), workItem(3)]);
      const childRemote = relation.endsWith("Forward") ? 2 : 1;
      const parentRemote = childRemote === 2 ? 1 : 2;
      const child = rows.find((item) => item.ado_id === childRemote)!, parent = rows.find((item) => item.ado_id === parentRemote)!;
      const peer = rows.find((item) => item.ado_id === 3)!;
      f.items.get(1)!.relations = [{ rel: relation, url: `${f.org}/_apis/wit/workItems/2` }]; f.items.get(1)!.rev++;
      let interrupted = false;
      await f.observed("import", (event) => {
        if (event.boundary === "local" && event.phase === "after" && event.operation === "update" && event.item === child.id) {
          interrupted = true; throw new Error("Stop after imported graph endpoint");
        }
      }, { limit: 1 });
      assert.equal(interrupted, true);
      assert.equal((await f.pm.get(child.id)).item.parent, parent.id);
      await f.pm.update(child.id, edit === "retarget" ? { parent: peer.id } : {
        unset: ["parent"], ...(edit === "dependency-and-clear" ? { dep: [`id=${peer.id},kind=related`] } : {}),
      });
      const before = snapshot(f.pmRoot);
      const saved = await Promise.all(rows.map(async (row) => (await f.pm.get(row.id, { depth: "full" })).item));
      /** Only the approved stale-intent discard may append history; every domain value remains exact. */
      const unchangedDomain = async () => {
        for (const item of saved) {
          const strip = (value: typeof item) => Object.fromEntries(Object.entries(value).filter(([key]) => !["updated_at", "ado_sync_intent"].includes(key)));
          assert.deepEqual(strip((await f.pm.get(item.id, { depth: "full" })).item), strip(item));
        }
        for (const [file, raw] of Object.entries(before).filter(([file]) => file.startsWith("history/"))) {
          const current = readFileSync(join(f.pmRoot, file), "utf8");
          assert.ok(current.startsWith(raw), "native audit history stays append-only");
          assertIntentRetirementTail(raw, current);
        }
      };
      for (const dryRun of [false, true]) {
        const result = await f.command("sync", { limit: 1, dryRun });
        assert.equal((await f.pm.get(child.id)).item.parent, edit === "retarget" ? peer.id : undefined, "the latest endpoint edit must survive an actual sync retry");
        assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
        await unchangedDomain();
      }
      if (relation.endsWith("Forward") && edit === "clear") {
        for (const format of ["json", "toon"]) {
          const result = await f.host(["ado", "sync", "--limit", "1", "--output-format", format]);
          assert.equal(result.code, 4, result.stdout + result.stderr);
          assert.match(result.stdout, /ADO_CONFLICT/u);
          await unchangedDomain();
        }
      }
      assert.ok(f.requests.every((request) => request.method !== "PATCH" && !request.path.includes("/workitems/$")));
    });
  }
});

test("round-4 first-import partial bases produce portable JSON and TOON resolution choices and apply", async (t) => {
  const f = await fixture(t);
  let changed = false;
  const result = await f.observed("import", (event) => {
    if (!changed && event.boundary === "local" && event.phase === "after" && event.operation === "create") {
      changed = true; advanceAzureFields(f, 1, { "System.Title": "Concurrent remote title" });
    }
  });
  assert.equal(changed, true); assert.equal(result.code, "ADO_CONFLICT");
  const item = await row(f.pm), base = JSON.parse(String(item.ado_sync_base));
  assert.equal(base.ado_base_partial, 1); assert.equal(Object.hasOwn(base, "title"), false);
  const plan = choices(await resolver(f).plan(item.id), "remote");
  assert.equal(plan.fields.find((field) => field.field === "title")!.base, null);
  assert.equal(plan.fields.find((field) => field.field === "title")!.conflict, true);
  validateResolutionPlan(JSON.parse(JSON.stringify(plan)));
  const before = snapshot(f.pmRoot);
  const json = await f.host(["ado", "resolve-plan", "--item", item.id, "--json"]);
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const portable = (JSON.parse(json.stdout) as { plan: ResolutionPlan }).plan;
  assert.equal(portable.fields.find((field) => field.field === "title")!.base, null);
  const toon = await f.host(["ado", "resolve-plan", "--item", item.id, "--output-format", "toon"]);
  assert.equal(toon.code, 0, toon.stdout + toon.stderr); assert.match(toon.stdout, /title,null,/u);
  assert.deepEqual(snapshot(f.pmRoot), before, "planning is read-only for partial as well as complete bases");
  const saved = await f.host(["ado", "resolve-plan", "--item", item.id, "--save", "--json"]);
  assert.equal(saved.code, 0, saved.stdout + saved.stderr);
  const planId = (JSON.parse(saved.stdout) as { plan_id: string }).plan_id;
  await f.pm.update(planId, { body: JSON.stringify(plan) });
  const applied = await f.host(["ado", "resolve-apply", "--plan", planId, "--json"]);
  assert.equal(applied.code, 0, applied.stdout + applied.stderr);
  assert.equal((await f.pm.get(item.id)).item.title, "Concurrent remote title");
  assert.equal((await resolver(f).apply(plan)).replayed, true);
  assert.equal((await f.command("sync")).ok, true);
});

test("round-4 all partial-base masks retain unknown coordinates across resolution projection and validation", async (t) => {
  const { f, item } = await importedFixture(t);
  const local: ReturnType<typeof localValues> = { ...localValues(item), relations: [] }, keys = Object.keys(local);
  const remote = workItem(1, { "System.Title": "Changed title", "System.Description": "Changed details", "System.State": "Active",
    "Microsoft.VSTS.Common.Priority": 3, "System.Tags": "different", "System.AssignedTo": "other@example.invalid", "System.AreaPath": "Project\\Other", "System.IterationPath": "Project\\Other" }, 2);
  const maps = { imports: IMPORT_STATE_MAP, exports: STATE_MAP }, template = await resolver(f).plan(item.id);
  for (let mask = 0; mask < 2 ** keys.length; mask++) {
    const known = Object.fromEntries(keys.filter((_key, index) => (mask & 2 ** index) !== 0).map((key) => [key, local[key]]));
    const projected = resolutionFields({ ...item, ado_sync_base: JSON.stringify({ ...known, ado_base_partial: 1, ado_base_fields: Object.keys(known) }) }, remote, maps);
    for (const field of projected) {
      assert.equal(field.base, Object.hasOwn(known, field.field) ? resolutionDigest(local[field.field]) : null, `mask ${mask}: ${field.field}`);
      assert.equal(field.conflict, !Object.hasOwn(known, field.field), `mask ${mask}: unknown ancestry remains a conflict`);
    }
    const plan: ResolutionPlan = { ...template, fields: projected,
      remote: { id: 1, revision: 2, digest: resolutionDigest(remote) },
      choices: projected.filter((field) => field.local !== field.remote).map(({ field }) => ({ field, take: "remote" })) };
    validateResolutionPlan(JSON.parse(JSON.stringify(plan)));
  }
  t.diagnostic(`${2 ** keys.length} partial-base masks cover every synced scalar and mixed known/unknown ancestry`);
});


test("round-4 agreed graph endpoints retain local edits even without a pending integration intent", async (t) => {
  for (const edit of ["clear", "retarget", "dependency-remove"] as const) await t.test(edit, async (sub) => {
    const f = await fixture(sub, [1, 2, 3, 4].map((id) => workItem(id)));
    setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)]);
    f.items.get(2)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/1` },
      { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/4` }];
    setAzureLinks(f, 4, [azureLink(f, "System.LinkTypes.Related", 2)]);
    assert.equal((await f.command("import")).ok, true);
    const rows = (await f.pm.listAllComplete()).items;
    const child = rows.find((item) => item.ado_id === 2)!, peer = rows.find((item) => item.ado_id === 4)!;
    assert.equal(child.ado_sync_intent, undefined);
    await f.pm.update(child.id, edit === "retarget" ? { parent: peer.id } : edit === "dependency-remove" ? { depRemove: [peer.id] } : { unset: ["parent"] });
    // A symmetric related edge is gone only after both stored directions are removed.
    if (edit === "dependency-remove") await f.pm.update(peer.id, { depRemove: [child.id] });
    setAzureLinks(f, 1, [], true);
    f.items.get(2)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/3` },
      { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/4` }]; f.items.get(2)!.rev++;
    setAzureLinks(f, 3, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)], true);
    f.response("wiql", { workItems: [{ id: 3 }] });
    const before = snapshot(f.pmRoot);
    for (const dryRun of [false, true]) {
      const result = await f.command("sync", { limit: 1, dryRun });
      assertUnchangedConflict(f, result, before);
    }
    assert.ok(f.requests.every((request) => request.method !== "PATCH"));
  });
});


test("round-4 prospective remote sources must authorize existing endpoints before local creation", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  linkAzureParentAndChild(f);
  assert.equal((await f.command("import")).ok, true);
  const child = (await f.pm.listAllComplete()).items.find((item) => item.ado_id === 2)!;
  await f.pm.update(child.id, { unset: ["parent"] });
  setAzureLinks(f, 1, [], true);
  setAzureLinks(f, 2, [azureLink(f, "System.LinkTypes.Hierarchy-Reverse", 4)], true);
  f.items.set(4, { ...workItem(4), relations: [{ rel: "System.LinkTypes.Hierarchy-Forward", url: `${f.org}/_apis/wit/workItems/2` }] });
  f.response("wiql", { workItems: [{ id: 4 }] });
  const before = snapshot(f.pmRoot);
  for (const dryRun of [false, true]) {
    assert.equal((await f.command("sync", { limit: 1, dryRun })).code, "ADO_CONFLICT");
    assert.deepEqual(snapshot(f.pmRoot), before, "known endpoint conflicts precede even native creation of a new source");
  }
  assert.equal((await f.pm.listAllComplete()).items.length, 2);
  assert.ok(f.requests.every((request) => request.method !== "PATCH"));
});

test("round-4 prospective graph identities never reach native SDK persistence", async (t) => {
  const f = await fixture(t, [workItem(1), workItem(2)]);
  linkAzureParentAndChild(f);
  const result = await f.command("sync");
  assert.equal(result.ok, true, JSON.stringify(result));
  const rows = (await f.pm.listAllComplete()).items;
  assert.equal(rows.length, 2);
  const parent = rows.find((item) => item.ado_id === 1)!, child = rows.find((item) => item.ado_id === 2)!;
  assert.equal(child.parent, parent.id);
  assert.ok(rows.every((item) => item.ado_sync_intent === undefined));
  assert.equal(JSON.stringify(rows).includes("ado-unlinked:"), false);
  const before = snapshot(f.pmRoot);
  assert.equal((await f.command("sync")).ok, true);
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.ok(f.requests.every((request) => request.method !== "PATCH" && !request.path.includes("/workitems/$")));
});

test("round-4 closed unassigned items can apply reviewed partial-base choices", async (t) => {
  const { f, item } = await importedFixture(t, [workItem(1, { "System.State": "Closed", "System.AssignedTo": "" })]);
  await seedPartialBase(f, item.id);
  advanceAzureFields(f, 1, { "System.Title": "Reviewed closed title" });
  const { service, plan } = await applyRemoteDecision(f, item.id);
  assert.equal((await f.pm.get(item.id)).item.title, "Reviewed closed title");
  const settled = (await f.pm.get(item.id)).item;
  assert.equal(settled.status, "closed");
  assert.equal(settled.closed_at, item.closed_at);
  assert.equal(settled.completed_at, item.completed_at);
  assert.equal(settled.close_reason, item.close_reason);
  assert.equal((await service.apply(plan)).replayed, true);
});


test("round-4 SDK storage refusal preserves project links and returns actionable configuration without writes", async (t) => {
  for (const storage of ["runtime-only", "authoritative-link"]) await t.test(storage, async (sub) => {
    const { f, item } = await importedFixture(sub);
    advanceAzureFields(f, 1, { "System.Title": "Reviewed value" });
    const service = resolver(f), plan = choices(await service.plan(item.id), "remote");
    const scope = join(f.pmRoot, "extensions/pm-ado/node_modules/@unbrained"); mkdirSync(scope, { recursive: true });
    const link = join(scope, "pm-cli"); symlinkSync(join(repo, "node_modules/@unbrained/pm-cli"), link, "junction");
    if (storage === "authoritative-link") {
      const target = join(f.root, "storage-probe.jsonl"); writeFileSync(target, "");
      symlinkSync(target, join(f.pmRoot, "history/fixture-storage-probe.jsonl"));
    }
    const before = snapshot(f.pmRoot);
    if (storage === "runtime-only") {
      assert.equal((await service.apply(plan)).ok, true, "SDK 2026.10.27 excludes managed runtime dependencies from preview");
      assert.equal((await f.pm.get(item.id)).item.title, "Reviewed value");
    } else {
      await assert.rejects(service.apply(plan), (error: unknown) => error instanceof ResolutionRefusal && error.code === "configuration" &&
        error.remedy.includes("Restore regular authoritative tracker files") && error.remedy.includes("global pm-ado installation"));
      assert.deepEqual(snapshot(f.pmRoot), before);
    }
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal((await f.pm.get(item.id)).item.ado_resolution_intent, undefined);
    assert.ok(f.requests.every((request) => request.method !== "PATCH"));
  });
});

test("round-4 canonical status aliases preserve native close semantics during import", async (t) => {
  await forEachCloseOrigin(t, async ({ f, item }, initial) => {
    stageCanonicalClose(f, "Canonical imported title");
    const imported = await f.command("import");
    assert.equal(imported.ok, true, JSON.stringify(imported));
    const after = (await f.pm.get(item.id)).item;
    assert.equal(after.status, "closed"); assert.equal(after.title, "Canonical imported title");
    assert.equal(typeof after.closed_at, "string");
    if (initial === "Closed") { assert.equal(after.closed_at, item.closed_at); assert.equal(after.close_reason, item.close_reason); }
  });
});

test("round-4 canonical status aliases preserve native close semantics during partial resolution", async (t) => {
  await forEachCloseOrigin(t, async ({ f, item }, initial) => {
    await seedPartialBase(f, item.id);
    f.items.get(1)!.fields["System.State"] = "Closed"; advanceAzureFields(f, 1, { "System.Title": "Canonical resolved title" });
    const before = process.env.ADO_STATUS_MAP;
    process.env.ADO_STATUS_MAP = JSON.stringify({ ...IMPORT_STATE_MAP, Closed: "CLOSED" });
    try {
      const { service, plan } = await applyRemoteDecision(f, item.id);
      const after = (await f.pm.get(item.id)).item;
      assert.equal(after.status, "closed"); assert.equal(after.title, "Canonical resolved title");
      assert.equal(typeof after.closed_at, "string");
      if (initial === "Closed") { assert.equal(after.closed_at, item.closed_at); assert.equal(after.close_reason, item.close_reason); }
      assert.equal((await service.apply(plan)).replayed, true);
    } finally { if (before === undefined) delete process.env.ADO_STATUS_MAP; else process.env.ADO_STATUS_MAP = before; }
  });
});


test("round-4 canonical status aliases survive an interrupted close and resume", async (t) => {
  const { f, item } = await importedFixture(t, [workItem(1, { "System.AssignedTo": "" })]);
  stageCanonicalClose(f, "Interrupted canonical close");
  let hit = false;
  await f.observed("import", (event) => {
    if (!hit && event.boundary === "local" && event.phase === "after" && event.operation === "update") {
      hit = true; throw new Error("Interrupted before native close");
    }
  });
  assert.equal(hit, true);
  assert.ok((await f.pm.get(item.id)).item.ado_sync_intent);
  const resumed = await f.command("sync");
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  const settled = (await f.pm.get(item.id)).item;
  assert.equal(settled.status, "closed"); assert.equal(typeof settled.closed_at, "string");
  assert.equal(settled.ado_sync_intent, undefined);
  assert.equal(f.items.get(1)!.fields["System.State"], "Closed");
  assert.equal((await f.command("sync")).ok, true);
});

test("round-5 Done mapped to CLOSED applies and replays through normalized agreement", async (t) => {
  const { f, item } = await importedFixture(t);
  f.items.get(1)!.fields["System.State"] = "Done";
  advanceAzureFields(f, 1, { "System.Title": "Reviewed Done title" });
  const previous = process.env.ADO_STATUS_MAP;
  process.env.ADO_STATUS_MAP = JSON.stringify({ Done: "CLOSED" });
  try {
    const { service, plan } = await applyRemoteDecision(f, item.id);
    await assertReplayUnchanged(f, service, plan);
    assert.equal((await f.pm.get(item.id)).item.status, "closed");
    assert.equal(f.items.get(1)!.fields["System.State"], "Done");
    assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
  } finally { if (previous === undefined) delete process.env.ADO_STATUS_MAP; else process.env.ADO_STATUS_MAP = previous; }
});

test("round-5 all configured mappings and SDK-accepted status spellings choose apply and replay without remote reversal", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.pm.schemaAddStatus("review_stage", { alias: ["Ready To Review", "ready-to-verify"], role: ["active"] });
  await f.pm.schemaAddStatus("constructor", { alias: ["Own Constructor"], role: ["active"] });
  const settings = await readSettings(f.pmRoot), registry = resolveRuntimeStatusRegistry(settings.schema);
  const old = process.env.ADO_STATUS_MAP;
  let cases = 0;
  try {
    for (const [wire, target] of Object.entries({ ...IMPORT_STATE_MAP, "Awaiting Review": "review_stage", constructor: "constructor" })) {
      const accepted = new Set([target, ...[...registry.alias_to_id].filter(([, canonical]) => canonical === target).map(([alias]) => alias)]);
      for (const alias of [...accepted]) for (const spelling of [alias, alias.toUpperCase(), ` \t${alias}\u00a0`, alias.replaceAll("_", "-")]) {
        if (runtimeSdk.normalizeStatusInput(spelling, registry) !== target) continue;
        process.env.ADO_STATUS_MAP = JSON.stringify({ [wire]: spelling });
        const remote = f.items.get(1)!;
        remote.fields["System.State"] = wire; remote.fields["System.Title"] = `Reviewed alias ${++cases}`; remote.rev++;
        await seedPartialBase(f, item.id);
        const service = resolver(f), plan = choices(await service.plan(item.id), "remote");
        assert.equal((await service.apply(JSON.parse(JSON.stringify(plan)))).ok, true, `${wire}: ${spelling}`);
        assert.equal((await f.pm.get(item.id)).item.status, target, `${wire}: native status`);
        const before = snapshot(f.pmRoot);
        assert.equal((await service.apply(plan)).replayed, true, `${wire}: replay`);
        assert.deepEqual(snapshot(f.pmRoot), before, `${wire}: replay must be a no-op`);
        assert.equal(remote.fields["System.State"], wire, `${wire}: no reverse-map substitution`);
      }
    }
  } finally { if (old === undefined) delete process.env.ADO_STATUS_MAP; else process.env.ADO_STATUS_MAP = old; }
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
  t.diagnostic(`${cases} configured-map/SDK spelling cases; choose/apply/replay; no PATCH or remote state reversal`);
});

test("round-5 JSON and TOON plans, artifact apply, ID prefixes and map aliases share normalized coordinates", async (t) => {
  const { f, item } = await importedFixture(t);
  const remote = f.items.get(1)!;
  remote.fields["System.State"] = "Done"; remote.fields["System.Title"] = " \tReviewed CLI title\u00a0"; remote.rev++;
  f.env.ADO_STATUS_MAP = JSON.stringify({ Done: " CLOSED " });
  f.env.ADO_EXPORT_STATE_MAP = JSON.stringify({ " CLOSED ": "Done" });
  const id = ` #${item.id.toUpperCase()} `;
  const json = await f.host(["ado", "resolve-plan", "--item", id, "--json"]);
  assert.equal(json.code, 0, json.stdout + json.stderr);
  const plan = choices((JSON.parse(json.stdout) as { plan: ResolutionPlan }).plan, "remote");
  assert.equal(plan.local.id, item.id);
  assert.equal(plan.fields.find((field) => field.field === "status")!.remote, resolutionDigest("closed"));
  const toon = await f.host(["ado", "resolve-plan", "--item", item.id.slice("fixture-".length), "--output-format", "toon"]);
  assert.equal(toon.code, 0, toon.stdout + toon.stderr); assert.ok(toon.stdout.includes(resolutionDigest("closed")));
  const artifact = join(f.root, "normalized-plan.json"); writeFileSync(artifact, JSON.stringify(plan));
  // Equivalent SDK spellings in configuration cannot reinterpret the semantic plan.
  f.env.ADO_STATUS_MAP = JSON.stringify({ Done: "closed" });
  f.env.ADO_EXPORT_STATE_MAP = JSON.stringify({ closed: "Done" });
  const applied = await f.host(["ado", "resolve-apply", "--artifact", artifact, "--json"]);
  assert.equal(applied.code, 0, applied.stdout + applied.stderr);
  const before = snapshot(f.pmRoot);
  plan.local.id = ` #${item.id.toUpperCase()} `; writeFileSync(artifact, JSON.stringify(plan));
  const replayed = await f.host(["ado", "resolve-apply", "--artifact", artifact, "--output-format", "toon"]);
  assert.equal(replayed.code, 0, replayed.stdout + replayed.stderr); assert.match(replayed.stdout, /replayed: true/u);
  assert.deepEqual(snapshot(f.pmRoot), before);
  await assertSettledTitle(f, item.id, "Reviewed CLI title");
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
});

test("round-5 actual released version-2 plans pending intents and receipts remain readable and replayable", async (t) => {
  const released = join(repo, "test/fixtures/normalization/released-2026.10.26");
  const provenance = JSON.parse(readFileSync(join(released, "provenance.json"), "utf8")) as { version: string; integrity: string };
  assert.equal(provenance.version, "2026.10.26"); assert.match(provenance.integrity, /^sha512-/u);
  for (const state of ["prepared", "settled"]) await t.test(state, async (sub) => {
    const root = mkdtempSync(join(tmpdir(), "ado-legacy-v2-")); sub.after(() => rmSync(root, { recursive: true, force: true }));
    const pmRoot = join(root, ".agents/pm"); cpSync(join(released, state), pmRoot, { recursive: true });
    const installed = join(pmRoot, "extensions/pm-ado"); mkdirSync(installed, { recursive: true });
    cpSync(join(repo, "dist"), join(installed, "dist"), { recursive: true }); cpSync(join(repo, "manifest.json"), join(installed, "manifest.json"));
    mkdirSync(join(root, "node_modules/@unbrained"), { recursive: true }); symlinkSync(join(repo, "node_modules/@unbrained/pm-cli"), join(root, "node_modules/@unbrained/pm-cli"), "junction");
    const pm = new PmClient({ cwd: root, pmRoot, author: "fixture-agent" });
    const plan = JSON.parse(readFileSync(join(released, "plan.json"), "utf8")) as ResolutionPlan;
    assert.equal(plan.normalization, undefined);
    const remote = JSON.parse(readFileSync(join(released, "remote.json"), "utf8")) as AdoWorkItem;
    const config = { orgUrl: "https://fixture.invalid/organization", project: "Project", token: "synthetic-token" };
    let writes = 0;
    const client = new AdoClient(config, async (method) => { if (method === "PATCH") writes++; return { status: 200, body: JSON.stringify({ value: [remote] }) }; });
    const previous = process.env.ADO_STATUS_MAP, cwd = process.cwd(); process.env.ADO_STATUS_MAP = JSON.stringify({ Done: "CLOSED" }); process.chdir(root);
    try {
      const historyPath = join(pmRoot, "history", `${plan.local.id}.jsonl`), originalHistory = readFileSync(historyPath, "utf8");
      const service = new AdoResolutionService(pmRoot, "fixture-agent", pm, client, config, runtimeSdk);
      assert.equal((await service.apply(plan)).ok, true);
      const settled = (await pm.get(plan.local.id)).item; assert.equal(settled.status, "closed"); assert.equal(settled.ado_resolution_intent, undefined);
      assert.ok(readFileSync(historyPath, "utf8").startsWith(originalHistory), "released history stays byte-prefix intact");
      const before = snapshot(pmRoot);
      assert.equal((await service.apply(plan)).replayed, true); assert.deepEqual(snapshot(pmRoot), before);
      assert.equal(writes, 0);
    } finally { process.chdir(cwd); if (previous === undefined) delete process.env.ADO_STATUS_MAP; else process.env.ADO_STATUS_MAP = previous; }
  });
});


test("round-5 injected SDK normalization and canonical scope work without a package module link", async (t) => {
  const { f, item } = await importedFixture(t);
  const remote = f.items.get(1)!;
  const copied = isolatedPackage(t, join(repo, "dist"))("./index.js") as typeof Package;
  const config = { orgUrl: f.org, project: "Project", token: "synthetic-token" };
  const padded = { ...config, orgUrl: ` ${f.org}/// `, project: " Project " };
  assert.equal(copied.resolutionScopeReference(padded), copied.resolutionScopeReference(config));
  assert.notEqual(copied.resolutionScopeReference(padded, true), copied.resolutionScopeReference(config, true));
  const old = process.env.ADO_STATUS_MAP; process.env.ADO_STATUS_MAP = JSON.stringify({ Done: " CLOSED " });
  try {
    remote.fields["System.State"] = "Done"; remote.fields["System.Title"] = " Injected API title "; remote.rev++;
    const client = new copied.AdoClient(config, transport);
    const producer = new copied.AdoResolutionService(f.pmRoot, "fixture-agent", f.pm, client, padded, runtimeSdk);
    const consumer = new copied.AdoResolutionService(f.pmRoot, "fixture-agent", f.pm, client, config, runtimeSdk);
    const plan = choices(await producer.plan(` #${item.id.toUpperCase()} `), "remote");
    assert.equal((await consumer.apply(plan)).ok, true);
    const before = snapshot(f.pmRoot);
    assert.equal((await producer.apply(plan)).replayed, true);
    assert.deepEqual(snapshot(f.pmRoot), before);
    const settled = (await f.pm.get(item.id)).item;
    assert.equal(settled.status, "closed"); assert.equal(settled.title, "Injected API title");
    assert.equal(remote.fields["System.State"], "Done");
    assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
  } finally { if (old === undefined) delete process.env.ADO_STATUS_MAP; else process.env.ADO_STATUS_MAP = old; }
});


test("round-5 unprepared version-2 coordinates normalize on first apply interrupted prepare and replay", async (t) => {
  const { f, item } = await importedFixture(t);
  const remote = f.items.get(1)!;
  const previousImports = process.env.ADO_STATUS_MAP, previousExports = process.env.ADO_EXPORT_STATE_MAP;
  const maps = { imports: { ...IMPORT_STATE_MAP, Done: " CLOSED " }, exports: STATE_MAP };
  process.env.ADO_STATUS_MAP = JSON.stringify(maps.imports); process.env.ADO_EXPORT_STATE_MAP = JSON.stringify(maps.exports);
  try {
    remote.fields["System.State"] = "Done"; remote.fields["System.Title"] = " Legacy reviewed title "; remote.rev++;
    const service = resolver(f), plan = await service.plan(item.id);
    delete plan.normalization;
    plan.fields = resolutionFields(item, remote, maps, false); plan.mapping = resolutionDigest(maps);
    const reviewed = choices(plan, "remote");
    const pending = await interruptedLegacyPrepare(f, item.id, reviewed) as { values: Record<string, unknown>; remote_values?: Record<string, unknown> };
    assert.equal(pending.values.status, " CLOSED "); assert.equal(Object.hasOwn(pending, "remote_values"), false);
    assert.equal((await service.apply(reviewed)).ok, true);
    await assertReplayUnchanged(f, service, reviewed);
    await assertSettledTitle(f, item.id, "Legacy reviewed title");
    assert.equal(remote.fields["System.State"], "Done"); assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
  } finally {
    if (previousImports === undefined) delete process.env.ADO_STATUS_MAP; else process.env.ADO_STATUS_MAP = previousImports;
    if (previousExports === undefined) delete process.env.ADO_EXPORT_STATE_MAP; else process.env.ADO_EXPORT_STATE_MAP = previousExports;
  }
});

test("round-7 resolution refuses missing native provenance without mutating tracker state", async (t) => {
  const { f, item } = await importedFixture(t);
  for (const field of ["ado_org_url", "ado_project"]) {
    await f.setFields(item.id, {}, [field]);
    const before = snapshot(f.pmRoot);
    await assert.rejects(resolver(f).plan(item.id), { code: "scope" });
    assert.deepEqual(snapshot(f.pmRoot), before);
    await f.setFields(item.id, { [field]: field === "ado_org_url" ? f.org : "Project" });
  }
});

test("round-7 native agreement read ignores unrelated unlinked records with no Azure scope", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("import")).ok, true);
  const linked = await row(f.pm);
  await f.pm.create({ title: "Unlinked native item", type: "Task" });
  const before = snapshot(f.pmRoot);
  const actual = await readLocalAgreement(f.pm, linked.id, { orgUrl: f.org, project: "Project", token: "synthetic-token" });
  assert.equal(actual.identities.size, 1); assert.equal(actual.identities.get(1), linked.id);
  assert.deepEqual(snapshot(f.pmRoot), before);
});

test("forward-only close intent fixture never restores an obsolete intent over durable preparation", async (t) => {
  const f = await fixture(t, []);
  const { item } = await f.pm.create({ type: "Task", title: "Initial" });
  const cwd = process.cwd(); process.chdir(f.root);
  try { await runWithActiveExtensions({ cwd: f.root, path: f.pmRoot }, async () => {
  await f.pm.update(item.id, { field: ['ado_sync_intent={"stage":"before-close"}'] });
  const fence = new NativeWriteFence(runtimeSdk, f.pmRoot, "fixture-agent", async (id, options) => {
    const result = await f.pm.update(id, options);
    await f.pm.update(id, { title: "Peer during close preparation" });
    return result;
  });
  await fence.capture(item.id);
  await assert.rejects(fence.update(item.id, { field: ['ado_sync_intent={"stage":"close-prepared"}'] }, "close-prepared"), NativeHistoryConflict);
  const current = (await f.pm.get(item.id)).item;
  assert.equal(current.ado_sync_intent, '{"stage":"close-prepared"}');
  assert.equal(current.title, "Peer during close preparation");
  const events = (await runtimeSdk.readHistorySnapshot(runtimeSdk.getHistoryPath(f.pmRoot, item.id), item.id)).entries;
  assert.ok(events.every((event) => event.message !== "Verify native Azure mutation"));
  }); } finally { process.chdir(cwd); }
});

test("diagnostic read failures retain revision-conflict semantics in SDK and JSON TOON commands", async (t) => {
  for (const mode of ["export", "sync"] as const) for (const runtime of ["source", "built", "json", "toon"]) await t.test(`${mode}:${runtime}`, async (sub) => {
    const f = await fixture(sub);
    const initial = await f.command("import");
    assert.equal(initial.ok, true, JSON.stringify(initial));
    const item = await row(f.pm);
    await f.pm.update(item.id, { title: "Local candidate" });
    const remote = structuredClone(f.items.get(1)!);
    f.refusalDiagnosticFailure(503);
    if (runtime === "source" || runtime === "built") {
      const result = await f.observed(mode, async () => {}, {}, undefined, runtime === "built" ? runBuiltSyncCommand : runSyncCommand);
      assert.equal(result.ok, false); assert.equal(result.code, "ADO_CONFLICT"); assert.equal(result.exit_code, 4);
    } else {
      const result = await f.host(["ado", mode, ...(runtime === "json" ? ["--json"] : ["--output-format", "toon"])]);
      assert.equal(result.code, 4);
      assert.match(result.stdout, /ADO_CONFLICT/u);
      if (runtime === "json") assert.equal((JSON.parse(result.stdout) as { ok: boolean }).ok, false);
    }
    assert.equal((await f.pm.get(item.id)).item.title, "Local candidate");
    assert.deepEqual(f.items.get(1), remote);
    assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
    assert.equal(existsSync(join(f.root, ".git")), false);
  });
});

/** Legacy checkpoint contents are advisory even during explicit conflict resolution. */
test("forward-only resolution settles with stale sync intent and replay adds no writes", async (t) => {
  const { f, item } = await importedFixture(t);
  await f.setFields(item.id, { ado_sync_intent: "obsolete legacy checkpoint" });
  advanceAzureFields(f, 1, { "System.Title": "Reviewed remote title" });
  const { service, plan } = await applyRemoteDecision(f, item.id);
  assert.equal((await f.pm.get(item.id)).item.title, "Reviewed remote title");
  assert.equal((await f.pm.get(item.id)).item.ado_sync_intent, undefined);
  const before = snapshot(f.pmRoot);
  assert.equal((await service.apply(plan)).ok, true);
  assert.deepEqual(snapshot(f.pmRoot), before);
});

/** Missing endpoint base data cannot authorize import into an unselected legacy item. */
test("forward-only unbased inverse endpoint conflicts without mutating either graph", async (t) => {
  for (const partial of [false, true]) await t.test(String(partial), async (sub) => {
    const f = await fixture(sub, [workItem(1), workItem(2)]);
    assert.equal((await f.command("import")).ok, true);
    const rows = (await f.pm.listAllComplete()).items, child = rows.find((item) => item.ado_id === 2)!;
    if (partial) await f.setFields(child.id, { ado_sync_base: JSON.stringify({ ado_base_partial: 1, ado_base_fields: ["title"], title: child.title }) });
    else await f.setFields(child.id, {}, ["ado_sync_base"]);
    setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)], true);
    queryAzureIds(f, [1]);
    const before = snapshot(f.pmRoot), result = await f.observed("sync", () => {}, { limit: 1 });
    assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
    assert.equal(result.sync_conflict?.pm_id, child.id);
    assert.deepEqual(result.sync_conflict?.fields.relations, { base: null, current: [] });
    assert.deepEqual(snapshot(f.pmRoot), before);
    assert.ok(f.requests.every((request) => request.method !== "PATCH"));
  });
});

/** Invalid provider priorities must be refused before local preparation or Azure mutations. */
test("forward-only invalid imported priority is refused before tracker or Azure mutations", async (t) => {
  const { f, item } = await importedFixture(t);
  f.items.get(1)!.fields["Microsoft.VSTS.Common.Priority"] = 99; f.items.get(1)!.rev++;
  const before = snapshot(f.pmRoot), prior = (await f.pm.get(item.id, { depth: "full" })).item;
  const result = await f.command("import");
  assert.equal(result.ok, false, JSON.stringify(result));
  const after = (await f.pm.get(item.id, { depth: "full" })).item;
  assert.equal(after.priority, prior.priority);
  assert.equal(after.ado_sync_base, prior.ado_sync_base);
  assert.equal(after.ado_rev, prior.ado_rev);
  assert.deepEqual(snapshot(f.pmRoot), before);
  assert.ok(f.requests.every((request) => request.method !== "PATCH"));
});

/** A real SDK policy hook's non-conflict refusal must not be misreported as a stale write. */
test("forward-only native validation hook preserves non-conflict SDK errors without writes", async (t) => {
  for (const [name, implementation] of syncImplementations) await t.test(name, async (sub) => {
    const f = await fixture(sub);
    assert.equal((await f.command("import")).ok, true);
    advanceAzureFields(f, 1, { "System.Title": "Refused by native policy" });
    const sdk = loadResolutionSdk(), before = snapshot(f.pmRoot);
    let invoked = false;
    const result = await f.observed("import", (event) => {
      if (event.boundary === "local" && event.phase === "before" && event.operation === "local-prepared") sdk.setActiveExtensionHooks({
        beforeCommand: [], afterCommand: [], onWrite: [], onRead: [], onIndex: [],
        beforeMutation: [{ layer: "project", name: "fixture-validation", run: () => { invoked = true; throw new sdk.PmCliError("Fixture validation refused", 2); } }],
      });
    }, {}, undefined, implementation);
    assert.equal(invoked, true);
    assert.equal(result.code, "ADO_REMOTE", JSON.stringify(result));
    assert.equal(result.exit_code, 3, "preserve the provider validation receipt rather than report a peer conflict");
    assert.deepEqual(snapshot(f.pmRoot), before);

  });
});

/** An owned source relation never authorizes overwriting another endpoint's later local edit. */
test("forward-only indirect endpoints preserve pre-existing peer edits in import export and sync", async (t) => {
  for (const mode of ["import", "export", "sync"] as const) for (const edit of ["clear", "retarget"] as const) await t.test(`${mode}:${edit}`, async (sub) => {
    const { f, rows } = await importedFixture(sub, [workItem(1), workItem(2), workItem(3), workItem(4)]);
    const [source, peerParent, child, ancestor] = rows as [typeof rows[number], typeof rows[number], typeof rows[number], typeof rows[number]];
    const sourceId = Number(source.ado_id), peerId = Number(peerParent.ado_id), childId = Number(child.ado_id), ancestorId = Number(ancestor.ado_id);
    if (edit === "clear") {
      await f.pm.update(child.id, { parent: peerParent.id });
      f.items.get(peerId)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Forward", url: `${f.org}/_apis/wit/workItems/${childId}` }]; f.items.get(peerId)!.rev++;
      f.items.get(childId)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/${peerId}` }]; f.items.get(childId)!.rev++;
      assert.equal((await f.command("sync")).ok, true);
    }
    await f.pm.update(child.id, edit === "clear" ? { unset: ["parent"] } : { parent: peerParent.id });
    const saved = (await f.pm.get(child.id, { depth: "full" })).item;
    f.response("wiql", { workItems: [{ id: sourceId }] });
    f.items.get(sourceId)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/${ancestorId}` }]; f.items.get(sourceId)!.rev++;
    let interrupted = false;
    await f.observed("import", (event) => {
      if (event.boundary === "local" && event.phase === "after" && event.operation === "update" && event.item === source.id) { interrupted = true; throw new Error("Owned source relation durable"); }
    }, { limit: 1 });
    assert.ok(interrupted);
    assert.equal((await f.pm.get(source.id)).item.parent, ancestor.id);
    f.items.get(sourceId)!.relations = [...f.items.get(sourceId)!.relations!, { rel: "System.LinkTypes.Hierarchy-Forward", url: `${f.org}/_apis/wit/workItems/${childId}` }]; f.items.get(sourceId)!.rev++;
    f.items.get(peerId)!.relations = []; f.items.get(peerId)!.rev++;
    f.items.get(childId)!.relations = [{ rel: "System.LinkTypes.Hierarchy-Reverse", url: `${f.org}/_apis/wit/workItems/${sourceId}` }]; f.items.get(childId)!.rev++;
    const writes = f.requests.filter((request) => request.method === "PATCH").length;
    for (let retry = 0; retry < 2; retry++) {
      const result = await f.observed(mode, () => {}, { limit: 1 });
      assert.equal(result.plans[0]?.pm_id, source.id, "the selected source must differ from the protected endpoint");
      assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
      assert.equal(result.sync_conflict?.pm_id, child.id);
      assert.ok(result.sync_conflict?.fields.relations);
      assert.deepEqual((await f.pm.get(child.id, { depth: "full" })).item, saved, "indirect peer values and history coordinate survive every retry");
      assert.equal((await f.pm.get(source.id)).item.parent, ancestor.id, "completed forward source work stays durable");
      assert.equal(f.requests.filter((request) => request.method === "PATCH").length, writes);
    }
  });
});

/** Unknown legacy base fields require an explicit choice rather than overwrite authority. */
test("forward-only import preserves local fields missing from legacy and partial bases", async (t) => {
  for (const [name, implementation] of syncImplementations) for (const partial of [false, true]) await t.test(`${name}:${partial}`, async (sub) => {
    const { f, item } = await importedFixture(sub);
    await f.pm.update(item.id, { title: "Peer legacy title", body: "Keep peer context" });
    if (partial) await f.setFields(item.id, { ado_sync_base: JSON.stringify({ ado_base_partial: 1, ado_base_fields: ["relations"], relations: [] }) });
    else await f.setFields(item.id, {}, ["ado_sync_base"]);
    const before = snapshot(f.pmRoot);
    const result = await f.observed("import", () => {}, {}, undefined, implementation);
    assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
    assert.deepEqual(result.sync_conflict?.fields.title, { base: null, current: "Peer legacy title" });
    assert.deepEqual(snapshot(f.pmRoot), before);
    assert.ok(f.requests.every((request) => request.method !== "PATCH"));
    const service = resolver(f);
    assert.equal((await service.apply(choices(await service.plan(item.id), "remote"))).ok, true);
    assert.equal((await f.pm.get(item.id, { depth: "full" })).item.body, "Keep peer context");
  });
});

/** Native agreement history survives a narrowed mutable cache, but never authorizes a later peer edit. */
test("release gate import allows acknowledged scalars beside new items and refuses peer edits without git", async (t) => {
  for (const [name, implementation] of syncImplementations) {
    for (const edit of ["none", "unchanged", "title", "aba", "during-read"]) await t.test(`${name}:${edit}`, async (sub) => {
      const f = await fixture(sub, [workItem(1, { "System.State": "Closed" })]);
      f.env.GIT_CEILING_DIRECTORIES = tmpdir(); f.env.PATH = f.pmRoot;
      assert.equal((await f.command("import")).ok, true);
      const item = await row(f.pm);
      await seedPartialBase(f, item.id);
      if (edit === "title" || edit === "aba") {
        await f.pm.update(item.id, { title: "Concurrent native title" });
        if (edit === "aba") await f.pm.update(item.id, { title: item.title });
      }
      if (edit !== "unchanged") {
        f.items.get(1)!.fields["System.Title"] = "Next remote title";
        advanceAzureFields(f, 1, { "System.State": "New" });
      }
      for (const id of [2, 3]) f.items.set(id, workItem(id));
      let peer = snapshot(f.pmRoot), edited = false;
      const preview = await f.observed("import", () => {}, { dryRun: true }, undefined, implementation);
      assert.deepEqual(snapshot(f.pmRoot), peer);
      const result = await f.observed("import", async (event) => {
        if (edit === "during-read" && !edited && event.boundary === "remote" && event.phase === "after" && event.operation.includes("workitemsbatch")) {
          edited = true; await f.pm.update(item.id, { title: "Concurrent native title" }); peer = snapshot(f.pmRoot);
        }
      }, {}, undefined, implementation);
      assert.equal(existsSync(join(f.root, ".git")), false);
      if (edit === "none" || edit === "unchanged") {
        assert.equal(preview.ok, true, JSON.stringify(preview));
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal((await f.pm.listAllComplete()).items.length, 3);
        assert.equal((await f.pm.get(item.id)).item.title, edit === "unchanged" ? item.title : "Next remote title");
        assert.equal((await f.pm.get(item.id)).item.status, edit === "unchanged" ? "closed" : "open");
        if (edit === "unchanged") assert.equal(result.plans.find((plan) => plan.ado_id === 1)!.action, "none");
      } else {
        assert.equal(result.code, "ADO_CONFLICT", JSON.stringify(result));
        assert.equal(result.kind, "sync_conflict");
        assert.ok(result.sync_conflict?.fields.title);
        if (edit !== "during-read") assert.equal(preview.code, "ADO_CONFLICT");
        else assert.equal(edited, true);
        assert.deepEqual(snapshot(f.pmRoot), peer);
        assert.equal((await f.pm.listAllComplete()).items.length, 1);
      }
      assert.ok(f.requests.every((request) => request.method !== "PATCH"));
    });
  }
});

test("review initial import adopts untouched birth fields but refuses every post-birth scalar edit including clears and ABA", async (t) => {
  const edits: Record<string, runtimeSdk.PmUpdateActionOptions> = {
    title: { title: "Peer title" }, description: { description: "Peer description" }, status: { status: "in_progress" },
    priority: { priority: 0 }, tags: { tags: '["peer"]' }, assignee: { unset: ["assignee"] },
  };
  for (const [name, implementation] of syncImplementations) {
    for (const edit of ["none", "body", ...Object.keys(edits), "ado_area_path", "ado_iteration_path", "aba"]) await t.test(`${name}:${edit}`, async (sub) => {
      const f = await fixture(sub, [workItem(1, { "System.State": "Closed" })]);
      const { item } = await f.pm.create({ type: "Task", title: "Native seed", description: "Seed text", status: "blocked",
        priority: 1, tags: '["seed"]', assignee: "seed-agent" });
      await f.setFields(item.id, { ado_id: 1, ado_rev: 1, ado_project: "Project", ado_org_url: f.org });
      if (edit === "body") await f.pm.update(item.id, { body: "Retain native context" });
      else if (edit.startsWith("ado_")) await f.setFields(item.id, { [edit]: "Peer path" });
      else if (edit !== "none") {
        await f.pm.update(item.id, edit === "aba" ? edits.title! : edits[edit]!);
        if (edit === "aba") await f.pm.update(item.id, { title: item.title });
      }
      const before = snapshot(f.pmRoot);
      const { preview, result } = await previewThenImport(f, before, implementation);
      assert.equal(preview.ok, result.ok, "initialization uses the same history proof in preview and apply");
      if (edit === "none" || edit === "body") {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(localValues(await row(f.pm)), remoteValues(f.items.get(1)!, IMPORT_STATE_MAP));
        assert.equal((await f.pm.get(item.id, { depth: "full" })).item.body, edit === "body" ? "Retain native context" : "");
      } else {
        assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
        assert.ok(result.sync_conflict?.fields[edit === "aba" ? "title" : edit]);
        assert.deepEqual(snapshot(f.pmRoot), before);
      }
      assert.ok(f.requests.every((request) => request.method !== "PATCH"));
    });
  }
});

test("review initial import initializes selected birth graph endpoints and refuses unselected or edited endpoints", async (t) => {
  for (const [name, implementation] of syncImplementations) {
    for (const selection of ["selected", "unselected", "peer"]) await t.test(`${name}:${selection}`, async (sub) => {
      const f = await fixture(sub, [workItem(1), workItem(2)]);
      const seeds: runtimeSdk.ItemMetadata[] = [];
      for (const id of [1, 2]) {
        const { item } = await f.pm.create({ type: "Task", title: `Native seed ${id}` });
        await f.setFields(item.id, { ado_id: id, ado_rev: 1, ado_project: "Project", ado_org_url: f.org });
        seeds.push(item);
      }
      if (selection === "peer") {
        const { item } = await f.pm.create({ type: "Task", title: "Peer parent" });
        await f.pm.update(seeds[1]!.id, { parent: item.id });
      }
      linkAzureParentAndChild(f);
      f.response("wiql", { workItems: (selection === "unselected" ? [1] : [1, 2]).map((id) => ({ id })) });
      const before = snapshot(f.pmRoot);
      const { preview, result } = await previewThenImport(f, before, implementation);
      assert.equal(result.ok, preview.ok);
      if (selection === "selected") {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal((await f.pm.get(seeds[1]!.id)).item.parent, seeds[0]!.id);
      } else {
        assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
        assert.equal(result.sync_conflict?.pm_id, seeds[1]!.id);
        assert.deepEqual(snapshot(f.pmRoot), before);
      }
      assert.ok(f.requests.every((request) => request.method !== "PATCH"));
    });
  }
});

test("review initial import preserves legacy items with no native birth proof", async (t) => {
  for (const [name, implementation] of syncImplementations) for (const history of ["absent", "birth-root", "root", "legacy-root", "owned-root", "owned-legacy-root"]) await t.test(`${name}:${history}`, async (sub) => {
    const f = await fixture(sub), { item } = await f.pm.create({ type: "Task", title: "Legacy template", assignee: "legacy-agent" });
    const settings = await runtimeSdk.readSettings(f.pmRoot), id = "fixture-legacy";
    // Construct a previously persisted item without manufacturing or removing a history stream.
    const document = { metadata: { ...item, id, ado_id: 1, ado_rev: 1, ado_project: "Project", ado_org_url: f.org }, body: "Legacy context" };
    writeFileSync(runtimeSdk.getItemPath(f.pmRoot, "Task", id, settings.item_format), runtimeSdk.serializeItemDocument(document, { schema: settings.schema }));
    if (history !== "absent") {
      const path = runtimeSdk.getHistoryPath(f.pmRoot, id), peer = { ...document, metadata: { ...document.metadata, title: "Temporary peer title" } };
      delete peer.metadata.assignee;
      const birth = runtimeSdk.createHistoryEntry({ nowIso: item.updated_at, author: "fixture-agent", op: "create", before: runtimeSdk.emptyImportedDocument(), after: document,
        message: history.startsWith("owned") ? "Azure DevOps revision 1" : undefined });
      await runtimeSdk.appendHistoryEntry(path, runtimeSdk.sealHistoryRecord({ ...birth, patch: [
        { op: "add", path: history.includes("legacy") ? "/front_matter" : "/metadata", value: document.metadata },
        { op: "replace", path: "/body", value: document.body }] }));
      for (const [before, after] of history === "birth-root" ? [] : [[document, peer], [peer, document]]) {
        const entry = runtimeSdk.createHistoryEntry({ nowIso: item.updated_at, author: "peer-agent", op: "update", before: before!, after: after! });
        await runtimeSdk.appendHistoryEntry(path, runtimeSdk.sealHistoryRecord({ ...entry, patch: [{ op: "replace", path: history.includes("legacy") ? "/front_matter" : "/metadata", value: after!.metadata }] }));
      }
    }
    const before = snapshot(f.pmRoot);
    const result = await f.observed("import", () => {}, {}, undefined, implementation);
    if (history === "birth-root") {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal((await f.pm.get(id)).item.title, "Remote 1");
    } else {
      assert.equal(result.kind, "sync_conflict", JSON.stringify(result));
      assert.equal(result.sync_conflict?.pm_id, id);
      assert.deepEqual(snapshot(f.pmRoot), before);
    }
    assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
  });
});

/** Interrupted creation recovery must use the observed revision in both preview and export. */
test("review-46 recovered creation exports only at its accepted revision before acknowledging a base", async (t) => {
  for (const [name, implementation] of syncImplementations) {
    for (const checkpoint of ["missing", "stale"]) for (const peer of [false, true]) await t.test(`${name}:${checkpoint}:peer=${peer}`, async (sub) => {
      const f = await fixture(sub, []);
      const { item } = await f.pm.create({ type: "Task", title: "Original creation" });
      const values = localValues(item);
      const created = await outbox(f).create(item.id, "Task", azureFields(values, Object.keys(ADO_FIELD_MAP), STATE_MAP), values);
      await f.setFields(item.id, { ado_id: created.remote.id, ado_project: "Project", ado_org_url: f.org,
        ...(checkpoint === "stale" ? { ado_rev: 1 } : {}) });
      await f.pm.update(item.id, { title: "Corrected creation context" });
      if (peer) f.items.get(created.remote.id)!.rev++;
      f.env.GIT_CEILING_DIRECTORIES = tmpdir(); f.env.PATH = f.pmRoot;
      const before = snapshot(f.pmRoot);
      const preview = await f.observed("export", () => {}, { dryRun: true }, undefined, implementation);
      assert.deepEqual(snapshot(f.pmRoot), before);
      const result = await f.observed("export", () => {}, {}, undefined, implementation);
      if (peer) {
        for (const refusal of [preview, result]) {
          assert.equal(refusal.code, checkpoint === "missing" ? "ADO_USAGE" : "ADO_CONFLICT", JSON.stringify(refusal));
          assert.equal(refusal.exit_code, checkpoint === "missing" ? 2 : 4);
        }
        assert.deepEqual(snapshot(f.pmRoot), before);
        assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 0);
        assert.equal(f.items.get(created.remote.id)!.fields["System.Title"], "Original creation");
        return;
      }
      assert.equal(preview.ok, true, JSON.stringify(preview));
      assert.equal(result.ok, true, JSON.stringify(result));
      const patches = f.requests.filter((request) => request.method === "PATCH");
      assert.equal(patches.length, 1);
      assert.deepEqual((patches[0]!.body as JsonPatchOperation[])[0], { op: "test", path: "/rev", value: 1 });
      assert.equal(f.items.size, 1);
      assert.equal(f.items.get(created.remote.id)!.fields["System.Title"], "Corrected creation context");
      assert.equal((await f.pm.get(item.id)).item.ado_rev, 2);
    });
  }
});

/** Validation at the durable outbox boundary must precede journal creation and all network calls. */
test("review-46 invalid outbox revisions refuse without journals or remote calls", async (t) => {
  const f = await fixture(t);
  const { item } = await f.pm.create({ type: "Task", title: "Revision control" });
  const before = snapshot(f.pmRoot);
  for (const rev of [NaN, Infinity, -Infinity, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(outbox(f).patch(item.id, { ...workItem(), rev }, { "System.Title": "Refused" }, []), { exitCode: 2 });
    assert.deepEqual(snapshot(f.pmRoot), before);
    assert.equal(existsSync(join(f.pmRoot, "transactions/pm-ado-sync")), false);
    assert.equal(f.requests.length, 0);
  }
});

/** Neither housekeeping nor relation preflight may mutate a tracker after a detected conflict. */
test("review-46 scalar revision and inverse relation conflicts retain every pending intent without writes", async (t) => {
  for (const [name, implementation] of syncImplementations) {
    for (const conflict of ["scalar", "revision", "relation", "none"]) await t.test(`${name}:${conflict}`, async (sub) => {
      const { f, rows } = await importedFixture(sub, [workItem(1), workItem(2), workItem(3)]);
      const a = rows.find((item) => item.ado_id === 1)!, b = rows.find((item) => item.ado_id === 2)!, c = rows.find((item) => item.ado_id === 3)!;
      await f.setFields(a.id, { ado_sync_intent: JSON.stringify({ schema: "pm-ado/local/2", scope: "obsolete", plan: "retained-until-valid" }) });
      if (conflict === "scalar") {
        await f.pm.update(a.id, { title: "Local competing title" });
        advanceAzureFields(f, 1, { "System.Title": "Remote competing title" });
      } else if (conflict === "revision") {
        await f.pm.update(a.id, { title: "Local stale-revision export" });
        f.items.get(1)!.rev++;
      } else if (conflict === "relation") {
        await f.pm.update(b.id, { parent: c.id });
        setAzureLinks(f, 1, [azureLink(f, "System.LinkTypes.Hierarchy-Forward", 2)], true);
        queryAzureIds(f, [1]);
      }
      f.env.GIT_CEILING_DIRECTORIES = tmpdir(); f.env.PATH = f.pmRoot;
      const before = snapshot(f.pmRoot);
      const mode = conflict === "revision" ? "export" : "sync";
      const preview = await f.observed(mode, () => {}, { dryRun: true }, undefined, implementation);
      assert.deepEqual(snapshot(f.pmRoot), before);
      const result = await f.observed(mode, () => {}, {}, undefined, implementation);
      assert.equal(result.ok, preview.ok);
      if (conflict === "none") {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal((await f.pm.get(a.id)).item.ado_sync_intent, undefined);
      } else {
        assertUnchangedConflict(f, result, before);
      }
      assert.ok(f.requests.every((request) => request.method !== "PATCH"));
    });
  }
});

/** A proven outgoing graph is not permission to erase an edit made after the accepted PATCH. */
test("review-46 recovered relation PATCH refuses a later local deletion before cleanup", async (t) => {
  for (const [name, implementation] of syncImplementations) {
    for (const edit of ["none", "delete", "remote"] as const) await t.test(`${name}:${edit}`, async (sub) => {
      const { f, rows } = await importedFixture(sub, [workItem(1), workItem(2)]);
      const item = rows.find((row) => row.ado_id === 1)!, peer = rows.find((row) => row.ado_id === 2)!;
      await f.pm.update(item.id, { parent: peer.id });
      advanceAzureFields(f, 1, { "System.Title": "Remote title" });
      await interruptAcceptedSyncPatch(f, "Stop after accepted relation PATCH", { limit: 1 }, implementation);
      if (edit === "delete") await f.pm.update(item.id, { unset: ["parent"] });
      else if (edit === "remote") {
        f.items.get(1)!.relations = [...f.items.get(1)!.relations!, { rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/2` }];
        f.items.get(1)!.rev++;
      }
      const before = snapshot(f.pmRoot), patches = f.requests.filter((request) => request.method === "PATCH").length;
      const preview = await f.observed("sync", () => {}, { limit: 1, dryRun: true }, undefined, implementation);
      const result = await f.observed("sync", () => {}, { limit: 1 }, undefined, implementation);
      assert.equal(result.ok, preview.ok);
      if (edit === "delete") {
        assertUnchangedConflict(f, result, before);
        assert.ok(result.conflicts[0]!.fields.relations);
        assert.equal((await f.pm.get(item.id)).item.parent, undefined);
      } else {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal((await f.pm.get(item.id)).item.parent, peer.id);
        if (edit === "remote") assert.ok((await f.pm.get(item.id)).item.dependencies!.some((edge) => edge.id === peer.id));
      }
      assert.equal(f.requests.filter((request) => request.method === "PATCH").length, patches);
      if (edit === "none") {
        await f.pm.update(item.id, { unset: ["parent"] });
        assert.equal((await f.observed("sync", () => {}, { limit: 1 }, undefined, implementation)).ok, true);
        assert.deepEqual(f.items.get(1)!.relations, [], "full agreement retires the earlier relation proof");
      }
    });
  }
});


/** Prepare identical markerless reviewed decisions for fresh and pre-existing legacy intent recovery. */
async function legacyLocalDecision(t: test.TestContext, maps = { imports: IMPORT_STATE_MAP, exports: STATE_MAP }) {
  const { f, item } = await importedFixture(t), service = resolver(f);
  await f.pm.update(item.id, { title: "Legacy local decision" });
  const current = await row(f.pm), remote = f.items.get(1)!;
  const plan = await service.plan(item.id);
  delete plan.normalization;
  plan.fields = resolutionFields(current, remote, maps, false); plan.mapping = resolutionDigest(maps);
  return { f, item, service, reviewed: choices(plan) };
}

/** A legacy recovered PATCH applies once and its successful replay preserves authoritative bytes. */
async function assertLegacyReplay(f: Awaited<ReturnType<typeof fixture>>, service: AdoResolutionService, reviewed: ResolutionPlan): Promise<void> {
  assert.equal((await service.apply(reviewed)).ok, true);
  assert.equal(f.items.get(1)!.fields["System.Title"], "Legacy local decision");
  await assertReplayUnchanged(f, service, reviewed);
  assert.equal(f.requests.filter((request) => request.method === "PATCH").length, 1);
}

/** One fully witnessed real pm item with stable fixture coordinates. */
async function triageItem(f: Awaited<ReturnType<typeof fixture>>, id: number, overrides: Record<string, unknown> = {}) {
  const title = `Triage fixture ${id}`;
  const base = { title, description: "", status: "open", priority: 2, tags: [], assignee: "",
    ado_area_path: "", ado_iteration_path: "", relations: [] };
  const fields: Record<string, unknown> = { ado_id: id, ado_rev: 1, ado_org_url: f.org, ado_project: "Project",
    ado_sync_base: JSON.stringify(base), ...overrides };
  const { item } = await f.pm.create({ id: `fixture-triage-${id}`, title, type: "Task", priority: 2,
    field: Object.entries(fields).filter(([, value]) => value !== undefined).map(([field, value]) => `${field}=${value}`) });
  return item;
}

/** Azure uses expanded work-item reads for the same public fixture fields. */
function triageRemote(id: number, fields: Record<string, unknown> = {}, rev = 1): AdoWorkItem {
  return workItem(id, { "System.TeamProject": "Project", "System.Title": `Triage fixture ${id}`, "System.Description": "",
    "System.Tags": "", "System.AssignedTo": "", "System.AreaPath": "", "System.IterationPath": "", ...fields }, rev);
}

/** Run triage on the existing loopback contract server through the installed CLI. */
async function triageCli(f: Awaited<ReturnType<typeof fixture>>, args: string[] = []) {
  const { code, stdout, stderr } = await f.host(["ado", "triage", ...args, "--json"], {}, ".agents/pm");
  assert.equal(code, 0, `${stdout}\n${stderr}`);
  return { report: JSON.parse(stdout) as TriageReport, stdout };
}

/** Run the public SDK against the same authoritative tracker and HTTP fixture. */
function triageSdk(f: Awaited<ReturnType<typeof fixture>>, options?: Parameters<typeof observeTriage>[4], sdk?: typeof runtimeSdk) {
  return observeTriage(f.pmRoot, f.pm, { orgUrl: f.org, project: f.env.ADO_PROJECT!, token: f.env.ADO_TOKEN! }, transport, options, sdk);
}

test("triage partitions all evidence classes, including partial bases, unsafe removals and ambiguous identity", async (t) => {
  const remotes = [
    triageRemote(1), triageRemote(2, { "System.Title": "Remote drift" }, 2), triageRemote(3),
    triageRemote(4, { "System.Title": "Remote mixed" }, 2), triageRemote(5, { "System.Title": "Remote conflict" }, 2),
    triageRemote(6), triageRemote(10), triageRemote(11), triageRemote(12), triageRemote(13),
    triageRemote(14, { "System.Title": undefined }), triageRemote(15, {}, 1), triageRemote(17), triageRemote(18),
    triageRemote(19, { "System.State": "Secret unmapped state" }), triageRemote(20),
  ];
  const f = await fixture(t, remotes);
  const items: runtimeSdk.ItemMetadata[] = [];
  for (let id = 1; id <= 20; id++) {
    items.push(await triageItem(f, id, {
      ...(id === 6 ? { ado_sync_base: undefined } : {}),
      ...(id === 8 || id === 9 || id === 16 ? { ado_id: 8 } : {}),
      ...(id === 10 ? { ado_sync_intent: "{}" } : {}),
      ...(id === 11 ? { ado_project: "Foreign", ado_id: 5 } : {}),
      ...(id === 12 ? { ado_id: -1 } : {}),
      ...(id === 13 ? { ado_sync_base: JSON.stringify({ ado_base_partial: 1, ado_base_fields: ["title"], title: "Triage fixture 13" }) } : {}),
      ...(id === 15 ? { ado_rev: 2 } : {}),
      ...(id === 17 ? { ado_id: undefined, ado_resolution_intent: "{}" } : {}),
      ...(id === 18 ? { ado_sync_base: "{corrupt" } : {}),
    }));
  }
  await f.pm.create({ id: "fixture-unlinked", title: "Unlinked fixture", type: "Task" });
  await f.pm.update(items[2]!.id, { title: "Local drift" });
  await f.pm.update(items[3]!.id, { description: "Local mixed" });
  await f.pm.update(items[4]!.id, { title: "Local conflict" });
  const related = `["System.LinkTypes.Related",1]`;
  await f.pm.update(items[19]!.id, { dep: [`id=${items[0]!.id},kind=related`] });
  await f.setFields(items[19]!.id, { ado_sync_base: JSON.stringify({ title: "Triage fixture 20", description: "", status: "open", priority: 2,
    tags: [], assignee: "", ado_area_path: "", ado_iteration_path: "", relations: [related], ado_agreed_revisions: JSON.stringify({ relations: 2 }) }), ado_rev: 2 });
  f.items.get(20)!.rev = 2;
  f.items.get(1)!.relations = [{ rel: "System.LinkTypes.Related", url: `${f.org}/_apis/wit/workItems/20` }];
  const before = authoritativeDigest(f.pmRoot);
  const { report, stdout } = await triageCli(f, ["--include-agreement", "--limit", "100"]);
  const source = await f.command("triage", { limit: 100, items: items.map((item) => item.id).join(",") }) as unknown as TriageReport;
  assert.deepEqual(source.rows.map(({ pm_id, class: kind, evidence }) => [pm_id, kind, evidence]),
    report.rows.map(({ pm_id, class: kind, evidence }) => [pm_id, kind, evidence]));
  const byId = new Map(report.rows.map((row) => [row.pm_id, row]));
  const expected = ["agreement", "azure_changed", "pm_changed", "both_changed", "conflict", "no_base", "unavailable",
    "invalid_identity", "invalid_identity", "unfinished_intent", "invalid_identity", "invalid_identity", "no_base",
    "incomplete", "incomplete", "invalid_identity", "unfinished_intent", "incomplete", "incomplete", "conflict"];
  assert.deepEqual(items.map((item) => byId.get(item.id)?.class), expected);
  assert.deepEqual(report.rows.slice(0, 5).map((row) => row.pm_id), [11, 12, 16, 8, 9].map((id) => items[id - 1]!.id));
  assert.deepEqual(byId.get(items[3]!.id)?.differing_fields, ["description", "title"]);
  assert.deepEqual(byId.get(items[19]!.id)?.differing_fields, ["relations"]);
  assert.match(byId.get(items[4]!.id)!.next_action!, / get /u,
    "resolve-plan refuses a repeated number even when the other link is in a foreign scope");
  assert.equal(byId.get(items[12]!.id)?.base_fields, 1);
  assert.equal(byId.get(items[14]!.id)?.remote_rev, 1);
  assert.deepEqual(report.totals, { invalid_identity: 5, unfinished_intent: 2, conflict: 2, unavailable: 1, incomplete: 4, no_base: 2,
    both_changed: 1, pm_changed: 1, azure_changed: 1, agreement: 1, selected: 21, unlinked: 1 });
  assert.equal(report.omission_receipt.has_omissions, false);
  for (const row of report.rows) {
    if (row.class === "agreement") {
      assert.equal(row.next_action, null);
      assert.equal(row.evidence, "equal_mapped_fields");
    }
    else assert.match(row.next_action!, / (?:get|ado (?:resolve-plan|sync)) /u);
  }
  assert.equal(report.azure_reads, 1);
  assert.doesNotMatch(stdout, /Remote mixed|Local mixed|Remote conflict|Secret unmapped state|synthetic-token|Triage fixture/u);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
  const selected = await triageCli(f, ["--items", `${items[7]!.id}, fixture-unlinked`]);
  assert.equal(selected.report.totals.unlinked, 1);
  assert.deepEqual(selected.report.rows.map((row) => row.class), ["invalid_identity", "unlinked"],
    "an unselected duplicate still invalidates the link and an explicitly selected unlinked item gets a row");
  assert.equal(selected.report.azure_reads, 0);
  const sdkUnlinked = await triageSdk(f, { items: ["fixture-unlinked"] });
  assert.equal(sdkUnlinked.rows[0]!.class, "unlinked");
  assert.equal(sdkUnlinked.totals.unlinked, 1);
});

test("triage matches JSON and TOON, native command contracts and the emitted commands in a no-git tracker", {
  timeout: fixtureTestTimeoutMs, skip: process.platform === "win32",
}, async (t) => {
  const f = await fixture(t, [triageRemote(1), triageRemote(2, { "System.Title": "New Azure title" }, 2), triageRemote(3, { "System.Title": "Remote conflict" }, 2)]);
  const one = await triageItem(f, 1), two = await triageItem(f, 2), three = await triageItem(f, 3);
  const storedUrl = `${f.org}/_apis/wit/workItems/4`;
  const four = await triageItem(f, 4, { ado_url: storedUrl });
  await f.pm.update(three.id, { title: "Local conflict" });
  const bin = fixtureNodeOnlyBin(f.root);
  symlinkSync(cli, join(bin, "pm"));
  const home = join(f.root, "empty home"); mkdirSync(home);
  const env = { ...f.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: bin, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  assert.equal(existsSync(join(f.root, ".git")), false);
  assert.equal(existsSync(join(bin, "git")), false);
  const before = authoritativeDigest(f.pmRoot);
  const args = ["ado", "triage", "--items", [one.id, two.id, three.id, four.id].join(",")];
  const json = await f.host([...args, "--json"], env);
  assert.equal(json.code, 0, `${json.stdout}\n${json.stderr}`);
  const toon = await f.host([...args, "--output-format", "toon"], env);
  assert.equal(toon.code, 0, `${toon.stdout}\n${toon.stderr}`);
  const report: TriageReport = JSON.parse(json.stdout);
  const { rows, rows_encoding: encoding, omission_receipt, ...rest } = decodeToon(toon.stdout) as unknown as {
    rows: Parameters<typeof runtimeSdk.decodePmTableRows>[0]["rows"];
    rows_encoding: Parameters<typeof runtimeSdk.decodePmTableRows>[0]["encoding"];
    omission_receipt: string;
  };
  assert.equal(omission_receipt, "complete");
  const { rows: jsonRows, omission_receipt: jsonReceipt, next_cursor: cursor, ...jsonRest } = report;
  assert.equal(jsonReceipt.has_omissions, false);
  assert.equal(cursor, null);
  assert.deepEqual(rest, jsonRest);
  assert.deepEqual(runtimeSdk.decodePmTableRows({ rows, encoding }), jsonRows);
  assert.deepEqual(report.rows.map((row) => row.class), ["conflict", "unavailable", "azure_changed", "agreement"]);
  const sourceFull = await f.command("triage", { includeAgreement: true }) as unknown as TriageReport;
  assert.deepEqual(sourceFull.rows.map((row) => row.class), report.rows.map((row) => row.class));
  assert.ok(f.requests.every((request) => request.method === "POST" && request.path.includes("workitemsbatch")));
  const actions = new Map<string, unknown>();
  for (const row of report.rows) {
    if (row.class === "agreement") {
      assert.equal(row.next_action, null);
      continue;
    }
    assert.match(row.next_action!, /--pm-path/u);
    const result = await run("/bin/sh", ["-c", `${row.next_action} --json`], { cwd: home, env, timeout: fixtureTestTimeoutMs });
    actions.set(row.class, JSON.parse(result.stdout));
  }
  assert.equal((actions.get("conflict") as { plan: ResolutionPlan }).plan.fields.find((field) => field.field === "title")?.conflict, true);
  assert.deepEqual((actions.get("azure_changed") as SyncCommandResult).plans.map((plan) => [plan.pm_id, plan.import_fields]), [[two.id, ["title"]]]);
  assert.equal(report.rows.find((row) => row.class === "unavailable")!.evidence, "not_returned_by_azure");
  const local = (actions.get("unavailable") as { item?: runtimeSdk.ItemMetadata }).item;
  assert.ok(local, "the emitted command must show the stored Azure coordinates");
  assert.deepEqual([local.id, local.ado_url, local.ado_rev], [four.id, storedUrl, 1]);
  const help = await f.host(["ado", "triage", "--help"], env);
  assert.match(help.stdout, /--items[\s\S]*--include-agreement[\s\S]*--limit[\s\S]*--after/u);
  const contract = await f.host(["contracts", "--command", "ado triage", "--json"], env);
  assert.equal(contract.code, 0, `${contract.stdout}\n${contract.stderr}`);
  for (const flag of ["--items", "--include-agreement", "--limit", "--after"]) assert.ok(contract.stdout.includes(flag), flag);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
});

/** Consume every JSON page in the requested view, counting actual Azure requests and bytes. */
async function measureTriage(f: Awaited<ReturnType<typeof fixture>>, flags: string[], expectedRows: number) {
  const rows: TriageReport["rows"] = [];
  let totals: TriageReport["totals"] | undefined;
  let bytes = 0, calls = 0, pages = 0;
  let cursor: string | null = null;
  do {
    const from = f.requests.length;
    const { report, stdout } = await triageCli(f, [...flags, ...(cursor === null ? [] : ["--after", cursor])]);
    const requests = f.requests.slice(from);
    assert.deepEqual(requests.map((request) => (request.body as { ids: number[] }).ids.length), [200, 4]);
    assert.equal(report.azure_reads, requests.length);
    totals ??= report.totals;
    assert.deepEqual(report.totals, totals);
    rows.push(...report.rows);
    bytes += Buffer.byteLength(stdout);
    calls += requests.length;
    pages++;
    assert.equal(report.omitted_rows, expectedRows - rows.length);
    assert.equal(report.has_more, rows.length < expectedRows);
    cursor = report.next_cursor;
    assert.equal(report.has_more, cursor !== null);
    assert.ok(pages <= Math.ceil(expectedRows / 20) && report.rows.length > 0, "each page must advance");
  } while (cursor !== null);
  assert.equal(new Set(rows.map((row) => row.pm_id)).size, expectedRows);
  return { bytes, calls, pages, rows, totals };
}

test("triage measures the legacy route and pages a 204-item mixed project with two reads per page", { timeout: fixtureTestTimeoutMs }, async (t) => {
  const f = await fixture(t, Array.from({ length: 204 }, (_, index) => triageRemote(index + 1)));
  for (let id = 1; id <= 204; id++) await triageItem(f, id);
  await f.pm.update("fixture-triage-2", { description: "Mixed local edit" });
  await f.pm.update("fixture-triage-3", { title: "Local conflict" });
  for (const id of [1, 2, 3]) {
    const remote = f.items.get(id)!;
    remote.rev++;
    remote.fields["System.Title"] = "Public remote edit";
  }
  const before = authoritativeDigest(f.pmRoot);
  const refresh = await f.host(["ado", "refresh-plan", "--fields", [...Object.keys(ADO_FIELD_MAP), "relations"].join(","), "--json"]);
  const sync = await f.host(["ado", "sync", "--limit", "204", "--dry-run", "--json"]);
  const resolve = await f.host(["ado", "resolve-plan", "--item", "fixture-triage-3", "--json"]);
  assert.deepEqual([refresh.code, sync.code, resolve.code], [0, 4, 0], [refresh.stderr, sync.stderr, resolve.stderr].join("\n"));
  const legacyCalls = f.requests.splice(0).length;
  const legacyBytes = [refresh, sync, resolve].reduce((sum, result) => sum + Buffer.byteLength(result.stdout), 0);
  assert.equal(legacyCalls, 6);
  const defaultView = await measureTriage(f, [], 3);
  const fullView = await measureTriage(f, ["--include-agreement"], 204);
  assert.deepEqual(defaultView.rows.map((row) => row.class), ["conflict", "both_changed", "azure_changed"]);
  assert.deepEqual(fullView.rows.slice(0, 3), defaultView.rows);
  assert.equal(fullView.rows.filter((row) => row.class === "agreement").length, 201);
  assert.equal(defaultView.totals?.selected, 204);
  assert.equal(defaultView.totals?.agreement, 201);
  assert.deepEqual(defaultView.totals, fullView.totals);
  assert.equal(defaultView.pages, 1);
  assert.equal(fullView.pages, 11);
  assert.ok(defaultView.bytes < legacyBytes);
  assert.ok(fullView.bytes > legacyBytes);
  t.diagnostic(JSON.stringify({ legacyCalls, legacyBytes,
    defaultPages: defaultView.pages, defaultCalls: defaultView.calls, defaultBytes: defaultView.bytes,
    fullPages: fullView.pages, fullCalls: fullView.calls, fullBytes: fullView.bytes }));
  t.diagnostic(JSON.stringify(defaultView.rows));
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
  const first = await triageSdk(f, { limit: 1 });
  assert.equal(first.omitted_rows, 2);
  assert.deepEqual(first.omission_receipt.omitted_field_groups, [
    { name: "agreement_rows", restore_with: "--include-agreement" },
    { name: "remaining_rows", restore_with: "--after <next_cursor>" },
  ]);
  await assert.rejects(triageSdk(f, { after: first.next_cursor!, includeAgreement: true }), { code: "stale_cursor" });
  f.items.get(204)!.rev++;
  const stale = await f.host(["ado", "triage", "--after", first.next_cursor!, "--json"]);
  assert.equal(stale.code, 4, `${stale.stdout}\n${stale.stderr}`);
  assert.equal(JSON.parse(stale.stdout).code, "stale_cursor");
  const baseline = await triageSdk(f, { limit: 1 });
  await f.pm.update("fixture-triage-204", { description: "Local drift past the page" });
  await assert.rejects(triageSdk(f, { after: baseline.next_cursor! }), { code: "stale_cursor" });
  const callCount = f.requests.length;
  f.afterBatch(async () => { f.fail(503); });
  await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
  assert.equal(f.requests.length - callCount, 2, "the second failed batch refuses the whole report");
});

test("triage observes active intents without leases, chmod or per-item proof reads", async (t) => {
  const f = await fixture(t, [triageRemote(1, {}, 2), triageRemote(2)]);
  const one = await triageItem(f, 1), two = await triageItem(f, 2);
  const { path } = legacyBatchIntent(f, one, f.items.get(1)!, 1, "dispatched");
  const other = legacyBatchIntent(f, one, f.items.get(1)!, 2, "prepared");
  const directory = dirname(path);
  const scope = resolutionDigest([f.org, "Example"]);
  writeFileSync(join(directory, "foreign.json"), JSON.stringify({ scope }));
  chmodSync(directory, 0o755);
  const mode = statSync(directory).mode;
  const before = authoritativeDigest(f.pmRoot);
  const acquireLockLease = t.mock.fn(runtimeSdk.acquireLockLease);
  const report = await triageSdk(f, { includeAgreement: true }, { ...runtimeSdk, acquireLockLease });
  assert.equal(acquireLockLease.mock.callCount(), 0);
  assert.deepEqual(report.rows.map((row) => [row.pm_id, row.class, row.evidence]), [
    [one.id, "unfinished_intent", "active_outbox"], [two.id, "agreement", "equal_mapped_fields"],
  ]);
  assert.equal(statSync(directory).mode, mode);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0]!.path, /workitemsbatch/u);
  const active = readFileSync(path, "utf8");
  writeFileSync(path, active.replace("dispatched", "unproved"));
  await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
  for (const corrupt of [{}, { scope: "unverified" }]) {
    writeFileSync(path, JSON.stringify(corrupt));
    await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
  }
  writeFileSync(path, active);
  const settled = join(directory, "settled-patches"); mkdirSync(settled);
  renameSync(other.path, join(settled, other.name));
  const readNames = fs.readdir;
  const archiveDuringRead = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
    const names = await readNames(...args);
    if (args[0] === directory) renameSync(path, join(settled, basename(path)));
    return names;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
  } finally {
    archiveDuringRead.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await triageSdk(f)).totals.agreement, 2, "archives are outside the active journal");
  renameSync(directory, `${directory}-previous`);
  writeFileSync(directory, "unreadable journal directory");
  await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
});

test("triage refuses wrong projects and inconsistent batches, preserving authoritative bytes", async (t) => {
  const f = await fixture(t, [triageRemote(1, { "System.TeamProject": "Different" })]);
  await triageItem(f, 1);
  const before = authoritativeDigest(f.pmRoot);
  const wrong = await f.host(["ado", "triage", "--json"]);
  assert.equal(wrong.code, 3, `${wrong.stdout}\n${wrong.stderr}`);
  const refusal = JSON.parse(wrong.stdout);
  assert.equal(refusal.code, "read_failure");
  assert.doesNotMatch(wrong.stdout, /Different/u);
  for (const value of [{ unexpected: [] }, { value: [triageRemote(1), triageRemote(1)] }, { value: [triageRemote(2)] },
    { value: [{ ...triageRemote(1), relations: "truncated" }] }, { value: [triageRemote(1, {}, 0)] },
    { value: [{ ...triageRemote(1), relations: [null] }] }]) {
    f.response("workitemsbatch", value);
    await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
  }
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
});

test("triage validates selection, the SDK budget and continuation before returning evidence", async (t) => {
  const f = await fixture(t, [triageRemote(1), triageRemote(2)]);
  const one = await triageItem(f, 1);
  await triageItem(f, 2);
  for (const options of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { items: [] }, { items: [""] },
    { items: [one.id, one.id] }, { items: ["fixture-missing"] }]) {
    await assert.rejects(triageSdk(f, options), { code: "selection", exitCode: 2 });
  }
  assert.equal(f.requests.length, 0);
  const noSdk = await f.host(["ado", "triage", "--json"], { ADO_TOKEN: "" });
  assert.equal(noSdk.code, 2);
  assert.equal(JSON.parse(noSdk.stdout).code, "configuration");
  assert.equal((await f.command("triage", {}, { withoutSdk: true })).code, "configuration");
  f.env.ADO_STATUS_MAP = "{invalid";
  assert.equal((await f.command("triage")).code, "configuration");
  delete f.env.ADO_STATUS_MAP;
  await assert.rejects(triageSdk(f, {}, { ...runtimeSdk, resolveQueryCursorStart: undefined! }), { code: "configuration" });
  await assert.rejects(triageSdk(f, { after: "malformed" }), { code: "stale_cursor" });
  const allAgree = await triageCli(f);
  assert.deepEqual(allAgree.report.rows, []);
  assert.equal(allAgree.report.totals.selected, 2);
  assert.equal(allAgree.report.totals.agreement, 2);
  assert.equal(allAgree.report.omitted_rows, 0);
  assert.equal(allAgree.report.has_more, false);
  assert.equal(allAgree.report.next_cursor, null);
  assert.deepEqual(allAgree.report.omission_receipt.omitted_field_groups, [{ name: "agreement_rows", restore_with: "--include-agreement" }]);
  const first = await triageSdk(f, { limit: 1, includeAgreement: true });
  await assert.rejects(triageSdk(f, { items: [one.id], after: first.next_cursor! }), { code: "stale_cursor" });
  await assert.rejects(triageSdk(f, { after: first.next_cursor! }), { code: "stale_cursor" });
  const last = await triageSdk(f, { after: first.next_cursor!, includeAgreement: true });
  assert.equal(last.rows.length, 1);
  assert.equal(last.omitted_rows, 0);
  assert.equal(last.next_cursor, null);
  assert.deepEqual(last.totals, first.totals);
  const budgetItem = await triageItem(f, 3);
  await assert.rejects(triageSdk(f, { scope: { path: "x".repeat(40_000) }, items: [budgetItem.id] }), { code: "output_budget" });
});

test("triage reports unavailable scope and normalizes GUID project reads and aliased statuses", async (t) => {
  const f = await fixture(t, [triageRemote(1, { "System.State": "Active" }), triageRemote(2)]);
  const guid = "00000000-0000-0000-0000-000000000001";
  f.env.ADO_PROJECT = guid;
  const one = await triageItem(f, 1, { ado_project: guid });
  const two = await triageItem(f, 2, { ado_project: guid });
  await f.setFields(one.id, { ado_sync_base: JSON.stringify({ ado_base_partial: 1, ado_base_fields: ["status"], status: "BLOCKED",
    ado_agreed_revisions: JSON.stringify({ status: 1 }) }) }, ["ado_rev"]);
  await f.pm.update(one.id, { status: "blocked" });
  f.response(guid, { id: guid, name: "Project" });
  const receipt = await triageSdk(f, { items: [one.id], maps: { exports: { " BLOCKED ": "Active" } } });
  assert.equal(receipt.azure_reads, 2);
  assert.deepEqual(f.requests.map((request) => request.method), ["GET", "POST"]);
  assert.deepEqual(receipt.rows[0]!.base_revisions, { status: 1 });
  assert.deepEqual(receipt.rows[0]!.differing_fields, []);
  assert.equal(receipt.rows[0]!.class, "no_base");
  f.afterBatch(async () => { await f.pm.update(two.id, { description: "Concurrent local edit" }); });
  await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
});

test("triage keeps unwitnessed graph evidence and malformed certified reads out of agreement", async (t) => {
  const edge = { rel: "System.LinkTypes.Related", url: "unusable" };
  const f = await fixture(t, [triageRemote(1), triageRemote(2), triageRemote(3)]);
  const one = await triageItem(f, 1);
  const two = await triageItem(f, 2, { ado_project: "Foreign", ado_sync_base: "{corrupt" });
  const three = await triageItem(f, 3);
  const unlinked = await f.pm.create({ id: "fixture-graph", title: "Graph boundary", type: "Task" });
  f.items.get(1)!.relations = [edge];
  assert.equal((await triageSdk(f, { items: [one.id] })).rows[0]!.evidence, "unmapped_relations");
  delete f.items.get(1)!.relations;
  await f.pm.update(three.id, { dep: [`id=${unlinked.item.id},kind=related`] });
  const report = await triageSdk(f, { includeAgreement: true });
  assert.equal(report.rows.find((row) => row.pm_id === two.id)?.class, "invalid_identity");
  assert.equal(report.rows.find((row) => row.pm_id === three.id)?.evidence, "unmapped_relations");
  assert.equal(report.rows.find((row) => row.pm_id === one.id)?.class, "agreement");
  const readHistorySnapshot: typeof runtimeSdk.readHistorySnapshot = async (...args) => {
    const history = await runtimeSdk.readHistorySnapshot(...args);
    return { ...history, entries: args[1] === three.id ? [] : history.entries.map(({ record_hash: _hash, record_hash_version: _version, ...entry }) => entry) };
  };
  const legacy = await triageSdk(f, { items: [one.id, three.id] }, { ...runtimeSdk, readHistorySnapshot });
  assert.equal(legacy.rows.find((row) => row.pm_id === three.id)?.local_rev, null);
  assert.match(legacy.rows.find((row) => row.pm_id === one.id)!.local_rev!, /^[a-f0-9]{64}$/u);

  const actual = await f.pm.listAllComplete();
  const malformed = { listAllComplete: async () => ({ ...actual, count: actual.count + 1 }) };
  const callCount = f.requests.length;
  await assert.rejects(observeTriage(f.pmRoot, malformed, { orgUrl: f.org, project: "Project", token: "synthetic-token" }, transport),
    { code: "read_failure", exitCode: 3 });
  assert.equal(f.requests.length, callCount);
});

test("triage distinguishes a pending Azure creation from a linked creation receipt", async (t) => {
  const f = await fixture(t, []);
  const pending = await f.pm.create({ id: "fixture-creation", title: "Pending create", type: "Task" });
  f.effect(503);
  await assert.rejects(outbox(f).create(pending.item.id, "Task", { "System.Title": pending.item.title }));
  const before = authoritativeDigest(f.pmRoot);
  const pendingReport = await triageSdk(f);
  assert.deepEqual(pendingReport.rows.map((row) => [row.pm_id, row.class, row.ado_id]), [[pending.item.id, "unfinished_intent", null]]);
  assert.equal(pendingReport.azure_reads, 0);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);

  const linked = await f.pm.create({ id: "fixture-linked-create", title: "Linked create", type: "Task" });
  const { remote } = await outbox(f).create(linked.item.id, "Task", { "System.Title": linked.item.title });
  f.items.get(remote.id)!.fields["System.TeamProject"] = "Project";
  await f.setFields(linked.item.id, { ado_id: remote.id, ado_rev: remote.rev, ado_org_url: f.org, ado_project: "Project",
    ado_sync_base: JSON.stringify({ ...localValues(linked.item), relations: [] }) });
  const options = { items: [linked.item.id] };
  const linkedReport = await triageSdk(f, options);
  assert.notEqual(linkedReport.rows[0]!.class, "unfinished_intent");
  assert.equal(linkedReport.rows[0]!.ado_id, remote.id);
  const path = intentFiles(f).find((candidate) => JSON.parse(readFileSync(candidate, "utf8")).item === linked.item.id)!;
  const observed = JSON.parse(readFileSync(path, "utf8"));
  for (const published of [true, false]) {
    if (!published) await f.setFields(linked.item.id, {}, ["ado_sync_base"]);
    for (const state of ["prepared", "dispatched", "observed", "rejected"] as const) {
      writeFileSync(path, JSON.stringify({ ...observed, state, response: state === "observed" ? observed.response : undefined }));
      const receipt = await triageSdk(f, options);
      assert.equal(receipt.rows[0]!.class === "unfinished_intent", !published, `${state}: published=${published}`);
    }
  }

  // The item was relinked by hand while its created work item stayed behind.
  const other = triageRemote(remote.id + 40);
  f.items.set(other.id, other);
  await f.setFields(linked.item.id, { ado_id: other.id, ado_sync_base: JSON.stringify({ ...localValues(linked.item), relations: [] }) });
  writeFileSync(path, JSON.stringify(observed));
  const stray = (await triageSdk(f, options)).rows[0]!;
  assert.deepEqual([stray.class, stray.evidence, stray.ado_id], ["unfinished_intent", "unlinked_creation", other.id]);
  assert.match(stray.remedy!, new RegExp(`^Azure work item ${remote.id} was created`, "u"));
  assert.match(stray.next_action!, / get /u);
  const foreign = await triageItem(f, remote.id, { ado_org_url: "https://dev.azure.com/other" });
  assert.equal((await triageSdk(f, options)).rows[0]!.evidence, "unlinked_creation", "a link in another organization owns nothing here");
  const created = f.items.get(remote.id)!;
  for (const gone of ["moved", "deleted"]) {
    if (gone === "deleted") f.items.delete(remote.id);
    else created.fields["System.TeamProject"] = "Elsewhere";
    assert.notEqual((await triageSdk(f, options)).rows[0]!.class, "unfinished_intent", gone);
    created.fields["System.TeamProject"] = "Project";
    f.items.set(remote.id, created);
  }
  assert.equal((await triageSdk(f, options)).rows[0]!.evidence, "unlinked_creation");
  const second = await f.pm.create({ id: "fixture-second-row", title: "Second row", type: "Task", field: ["ado_id=9001", `ado_org_url=${f.org}`, "ado_project=Project"] });
  const paged = { items: [linked.item.id, second.item.id], limit: 1 };
  const cursor = (await triageSdk(f, paged)).next_cursor!;
  created.relations = [...created.relations ?? [], { rel: "Hyperlink", url: "https://example.test/note" }];
  assert.equal((await triageSdk(f, { ...paged, after: cursor })).rows.length, 1, "relation order of a recorded creation is not evidence");
  created.rev++;
  await assert.rejects(triageSdk(f, { ...paged, after: cursor }), { code: "stale_cursor" });
  created.fields["System.TeamProject"] = undefined;
  await assert.rejects(triageSdk(f, options), { code: "read_failure" }, "a returned item without its project proves nothing");
  created.fields["System.TeamProject"] = "Project";
  await f.setFields(foreign.id, { ado_org_url: f.org, ado_project: "pROJECT" });
  assert.notEqual((await triageSdk(f, options)).rows[0]!.class, "unfinished_intent", "another pm item now owns it");
});

test("triage keeps interrupted local sync visible while sync still honors its owned field", async (t) => {
  const { f, item } = await importedFixture(t, [triageRemote(1)]);
  advanceAzureFields(f, 1, { "System.Description": "First Azure edit" });
  let interrupted = false;
  const stopped = await f.observed("import", (event) => {
    if (event.boundary === "local" && event.phase === "after" && event.operation === "update") {
      interrupted = true;
      throw new Error("Stopped after the local field update");
    }
  });
  assert.equal(stopped.ok, false);
  assert.equal(interrupted, true);
  assert.equal((await f.pm.get(item.id)).item.description, "First Azure edit");

  advanceAzureFields(f, 1, { "System.Description": "Second Azure edit" });
  const before = authoritativeDigest(f.pmRoot);
  const triaged = await triageSdk(f);
  assert.equal(triaged.rows[0]!.class, "unfinished_intent");
  assert.equal(triaged.rows[0]!.evidence, "local_sync_intent");
  const sync = await f.command("sync", { dryRun: true });
  assert.equal(sync.ok, true, JSON.stringify(sync));
  assert.deepEqual(sync.plans.map((plan) => [plan.import_fields, plan.export_fields]), [[["description"], []]]);
  assert.deepEqual(authoritativeDigest(f.pmRoot), before);
});

test("triage review 1 ignores a rejected PATCH after later agreement", async (t) => {
  const { f, item } = await importedFixture(t, [triageRemote(1)]);
  await f.pm.update(item.id, { title: "Losing local edit" });
  f.race();
  assert.equal((await f.command("sync")).code, "ADO_CONFLICT");
  const journal = intentFiles(f);
  assert.equal(journal.length, 1);
  assert.equal(JSON.parse(readFileSync(journal[0]!, "utf8")).state, "rejected");
  await f.pm.update(item.id, { title: String(f.items.get(1)!.fields["System.Title"]) });
  assert.equal((await f.command("sync")).ok, true);
  assert.equal(JSON.parse(readFileSync(journal[0]!, "utf8")).state, "rejected");
  const report = await triageSdk(f, { items: [item.id] });
  assert.equal(report.rows[0]!.class, "agreement");
});

test("triage review 2 emitted sync preview opens the journal read-only", async (t) => {
  const f = await fixture(t, [triageRemote(1, { "System.Title": "Remote edit" }, 2)]);
  const item = await triageItem(f, 1);
  const { path } = legacyBatchIntent(f, item, f.items.get(1)!, 1, "rejected");
  const directory = dirname(path);
  chmodSync(directory, 0o755);
  const mode = statSync(directory).mode;
  await f.pm.create({ title: "Unlinked owner candidate", type: "Task" });
  const ownerScopedBefore = authoritativeDigest(f.pmRoot);
  const originalChmod = fs.chmod;
  const rejectingChmod = t.mock.method(fs, "chmod", async (file: Parameters<typeof fs.chmod>[0], permission: Parameters<typeof fs.chmod>[1]) => {
    if (file === directory) throw Object.assign(new Error("Fixture mounted read-only"), { code: "EROFS" });
    return originalChmod(file, permission);
  });
  syncBuiltinESMExports();
  try {
    const boundaries: string[] = [];
    const result = await f.observed("sync", (event) => { boundaries.push(event.boundary); },
      { dryRun: true, limit: 1, wiql: "SELECT [System.Id] FROM WorkItems WHERE [System.Id] = 1" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.plans[0]!.import_fields, ["title"]);
    assert.deepEqual(authoritativeDigest(f.pmRoot), ownerScopedBefore);
    assert.ok(boundaries.length > 0 && boundaries.every((entry) => entry === "remote"));
    assert.ok(f.requests.every((entry) => !entry.path.includes("/workitems/$") && entry.method !== "PATCH"));
    assert.equal(statSync(directory).mode, mode);
    assert.equal(rejectingChmod.mock.calls.filter(({ arguments: args }) => args[0] === directory).length, 0);
  } finally { rejectingChmod.mock.restore(); syncBuiltinESMExports(); }

});

test("triage review 3 identifies missing export status mappings before suggesting an action", async (t) => {
  const f = await fixture(t, [triageRemote(1), triageRemote(2, { "System.Title": "Independent Azure edit" }, 2)]);
  await f.pm.schemaAddStatus("review_stage", { role: ["active"] });
  for (const id of [1, 2]) {
    const item = await triageItem(f, id);
    await f.pm.update(item.id, { status: "review_stage" });
    const preview = await f.command("sync", { dryRun: true, limit: 1,
      wiql: `SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${id}` });
    assert.match(preview.error!, /ADO_EXPORT_STATE_MAP/u);
  }
  const report = await triageSdk(f);
  assert.deepEqual(report.rows.map((row) => [row.class, row.evidence]), [
    ["both_changed", "missing_export_state_map"], ["pm_changed", "missing_export_state_map"],
  ]);
  for (const row of report.rows) {
    assert.match(row.remedy!, /ADO_EXPORT_STATE_MAP/u);
    assert.match(row.next_action!, / get /u);
    assert.doesNotMatch(JSON.stringify(row), /review_stage/u);
  }
  const configured = await triageSdk(f, { maps: { exports: { review_stage: "Active" } } });
  assert.deepEqual(configured.rows.map((row) => row.evidence), ["pull_and_push", "push_only"]);
});

test("triage review 4 distinguishes a removed selection from a fresh unknown ID", async (t) => {
  const f = await fixture(t, [triageRemote(1), triageRemote(2)]);
  const one = await triageItem(f, 1), two = await triageItem(f, 2);
  const items = `${one.id},${two.id}`;
  const first = await triageCli(f, ["--items", items, "--limit", "1"]);
  const settings = await readSettings(f.pmRoot);
  const cursor = runtimeSdk.decodeQueryCursorEnvelope(first.report.next_cursor!);
  const staleBoundary = runtimeSdk.encodeQueryCursor(cursor.fingerprint, "fixture-absent", undefined, cursor.snapshot);
  await assert.rejects(triageSdk(f, { items: [one.id, two.id], after: staleBoundary }), { code: "stale_cursor", exitCode: 4 });
  const withoutSnapshot = runtimeSdk.encodeQueryCursor(cursor.fingerprint, cursor.after_id, cursor.after_index);
  await assert.rejects(triageSdk(f, { items: [one.id, two.id], after: withoutSnapshot }), { code: "stale_cursor", exitCode: 4 });
  f.afterBatch(async () => { await f.pm.update(two.id, { description: "Local edit during the continuation" }); });
  await assert.rejects(triageSdk(f, { items: [one.id, two.id], after: first.report.next_cursor! }), { code: "stale_cursor", exitCode: 4 });
  await fs.unlink(runtimeSdk.getItemPath(f.pmRoot, two.type, two.id, settings.item_format));
  await assert.rejects(triageSdk(f, { items: [one.id, two.id], after: first.report.next_cursor! }), { code: "stale_cursor", exitCode: 4 });
  const resumed = await f.host(["ado", "triage", "--items", items, "--after", first.report.next_cursor!, "--json"]);
  const fresh = await f.host(["ado", "triage", "--items", items, "--json"]);
  assert.deepEqual([resumed.code, JSON.parse(resumed.stdout).code, fresh.code, JSON.parse(fresh.stdout).code],
    [4, "stale_cursor", 2, "selection"]);
});

test("triage review 5 accepts Azure project name casing and still refuses a different project", async (t) => {
  const f = await fixture(t, [triageRemote(1, { "System.TeamProject": "Different" })]);
  await triageItem(f, 1);
  await assert.rejects(triageSdk(f), { code: "read_failure", exitCode: 3 });
  f.items.get(1)!.fields["System.TeamProject"] = "pROJECT";
  assert.equal((await triageSdk(f)).totals.agreement, 1);
});

test("triage review 6 refuses conflicting aliases as configuration", async (t) => {
  const f = await fixture(t, [triageRemote(1)]);
  await triageItem(f, 1);
  const conflict = { closed: "Done", " CLOSED ": "Closed" };
  const result = await f.host(["ado", "triage", "--json"], { ADO_EXPORT_STATE_MAP: JSON.stringify(conflict) });
  await assert.rejects(triageSdk(f, { maps: { exports: conflict } }), { code: "configuration", exitCode: 2 });
  assert.deepEqual([result.code, JSON.parse(result.stdout).code, f.requests.length], [2, "configuration", 0]);
});

test("triage review 7 emitted commands use shell maps independently of the SDK", async (t) => {
  const f = await fixture(t, [triageRemote(1, { "System.State": "Review", "System.Title": "Remote edit" }, 2)]);
  await triageItem(f, 1);
  const report = await triageSdk(f, { maps: { imports: { Review: "open" } } });
  const wiql = "SELECT [System.Id] FROM WorkItems WHERE [System.Id] = 1";
  assert.match(report.rows[0]!.next_action!, /ado sync --dry-run --limit 1 --wiql/u);
  assert.doesNotMatch(report.rows[0]!.next_action!, /ADO_STATUS_MAP|Review/u);
  const args = ["ado", "sync", "--dry-run", "--limit", "1", "--wiql", wiql, "--json"];
  const absent = await f.host(args);
  assert.match(JSON.parse(absent.stdout).error, /Unmapped Azure state/u);
  const matching = await f.host(args, { ADO_STATUS_MAP: JSON.stringify({ Review: "open" }) });
  assert.equal(matching.code, 0, matching.stdout + matching.stderr);
  assert.deepEqual(JSON.parse(matching.stdout).plans[0].import_fields, ["title"]);
  const guide = readFileSync(join(repo, "README.md"), "utf8").split("## Triage linked work items")[1]!.split("## Inspect linked")[0]!;
  assert.match(guide, /same `ADO_STATUS_MAP` and\s+`ADO_EXPORT_STATE_MAP` overrides/u);
  const types = readFileSync(join(repo, "dist/triage.d.ts"), "utf8");
  assert.match(types, /shell's ADO_STATUS_MAP and\s+\* ADO_EXPORT_STATE_MAP to the same overrides/u);
});

test("triage keeps one damaged item with a recorded PATCH from failing the whole report", async (t) => {
  const f = await fixture(t, [triageRemote(1, {}, 3), triageRemote(2)]);
  const damaged = await triageItem(f, 1, { ado_rev: 2 });
  await triageItem(f, 2);
  legacyBatchIntent(f, damaged, f.items.get(1)!, 1, "observed");
  await f.setFields(damaged.id, { ado_sync_base: "not JSON" });
  const report = await triageSdk(f, { includeAgreement: true });
  assert.deepEqual(report.rows.map((row) => [row.ado_id, row.class]), [[1, "unfinished_intent"], [2, "agreement"]]);
  assert.match(report.rows[0]!.next_action!, / get /u);
});

test("triage review 1 uses the sync PATCH state, revision and witness gates", async (t) => {
  const cases: { state: OutboxState; acknowledged: number; remote: number; witnessed?: boolean; patchTarget?: number; unfinished: boolean }[] = [
    { state: "prepared", acknowledged: 1, remote: 2, unfinished: false },
    { state: "rejected", acknowledged: 1, remote: 2, unfinished: false },
    { state: "dispatched", acknowledged: 1, remote: 2, unfinished: true },
    { state: "observed", acknowledged: 1, remote: 2, unfinished: true },
    { state: "dispatched", acknowledged: 2, remote: 3, unfinished: false },
    { state: "observed", acknowledged: 2, remote: 3, witnessed: true, unfinished: true },
    { state: "observed", acknowledged: 1, remote: 1, unfinished: false },
    { state: "dispatched", acknowledged: 1, remote: 2, patchTarget: 1, unfinished: false },
  ];
  const f = await fixture(t, cases.map(({ remote }, index) => triageRemote(index + 1, {}, remote)));
  for (const [index, scenario] of cases.entries()) {
    const id = index + 1;
    const item = await triageItem(f, id, { ado_rev: scenario.acknowledged });
    legacyBatchIntent(f, item, f.items.get(scenario.patchTarget ?? id)!, 1, scenario.state);
    if (scenario.witnessed) await f.setFields(item.id, {
      ado_sync_base: JSON.stringify({ ...localValues(item), relations: [], ado_agreed_revisions: JSON.stringify({ title: 2 }) }),
    });
  }
  const report = await triageSdk(f, { includeAgreement: true });
  assert.equal(report.azure_reads, 1, "journal inspection adds no proof reads");
  for (const [index, scenario] of cases.entries()) {
    assert.equal(report.rows.find((row) => row.ado_id === index + 1)?.class,
      scenario.unfinished ? "unfinished_intent" : "agreement", JSON.stringify(scenario));
  }
  const malformedPath = intentFiles(f).find((path) => JSON.parse(readFileSync(path, "utf8")).remote === 3)!;
  const record = JSON.parse(readFileSync(malformedPath, "utf8"));
  for (const invalid of [{ state: "unknown" }, { revision: undefined }]) {
    writeFileSync(malformedPath, JSON.stringify({ ...record, ...invalid }));
    const refused = await f.command("sync", { dryRun: true });
    assert.equal(refused.code, "ADO_CONFLICT");
    assert.match(refused.error!, /outbox intent is invalid/u);
  }
});
