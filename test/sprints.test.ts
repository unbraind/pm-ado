/** Break-it coverage for team settings, complete local reads and executable preview commands. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createExtensionCommandSdk, type ItemMetadata, type PmClient } from "@unbrained/pm-cli/sdk";
import { createExtensionTestHarness, decodeToon } from "@unbrained/pm-cli/sdk/testing";
import extension, { observeSprints, SprintRefusal, SPRINT_LIMITS, type AdoTransport, type MovePreview, type SprintOptions, type SprintReport } from "../index.ts";
import { runSprintsCommand } from "../sprints.ts";
import { moveItem, moveService } from "./fixtures/move-service.ts";
import { isRuntimeCacheEntry } from "./helpers/authoritative-digest.ts";
import { readRequestBody, serveOnLoopback, writeJsonResponse } from "./helpers/http-fixture.ts";
import { fixtureTracker, fixtureNodeOnlyBin, installFixtureExtension, packageRoot } from "./helpers/package-runtime.ts";
import { fixtureTestTimeoutMs, relocateNodePreloads, runCommand } from "./helpers/process-fixture.ts";

const orgUrl = "https://dev.azure.com/example", token = "synthetic-move-token";
const config = { orgUrl, token, project: "eXample" };
const team = "Plattform / Zürich";
const options = { team, now: new Date("2026-12-24T18:00:00Z") };
const activePath = "Example\\Team's $(touch shell-expanded)!";
const nextPath = "Example\\Next";
const pastPath = "Example\\Past";
const undatedPath = "Example\\Undated";
const fartherPath = "Example\\Farther";
const areaPath = "Example\\Platform";
const exactArea = "Example\\Exact";
const old = { id: "200", path: pastPath, attributes: { startDate: "2026-12-01T00:00:00.000Z", finishDate: "2026-12-15T00:00:00Z", timeFrame: "past" } };
const active = { id: "100", path: activePath, attributes: { startDate: "2026-12-16", finishDate: "2026-12-24", timeFrame: "current" } };
const upcoming = { id: "300", path: nextPath, attributes: { startDate: "2026-12-25", finishDate: "2027-01-15" } };
const far = { id: "400", path: fartherPath, attributes: { startDate: "2027-01-16", finishDate: "2027-01-31", timeFrame: "future" } };
const undated = { id: "500", path: undatedPath, attributes: { startDate: null, finishDate: null } };
const fieldValues = { field: { referenceName: "System.AreaPath" }, defaultValue: "example/platform",
  values: [{ value: areaPath, includeChildren: true }, { value: exactArea, includeChildren: false }] };

/** Create a synthetic 7.1 service that refuses unexpected methods, routes and request bodies. */
function teamService() {
  const calls: { method: string; url: string; body: string | undefined }[] = [];
  const data: Record<string, unknown> = {
    iterations: { count: 6, value: [far, old, { ...old, id: "unused", path: "Example\\Unused" }, upcoming, undated, active] },
    teamfieldvalues: fieldValues,
  };
  const overrides = new Map<string, { status: number; body: string }>();
  const request: AdoTransport = async (method, raw, body, headers) => {
    calls.push({ method, url: raw, body });
    const url = new URL(raw);
    const endpoint = url.pathname.split("/").at(-1)!;
    assert.ok(Object.hasOwn(data, endpoint), raw);
    assert.equal(method, "GET");
    assert.equal(body, undefined);
    assert.equal(headers.Authorization, `Basic ${Buffer.from(`:${token}`).toString("base64")}`);
    assert.equal(url.pathname, `${url.origin === orgUrl.split("/example")[0] ? "/example" : "/organization"}/eXample/${encodeURIComponent(team)}/_apis/work/teamsettings/${endpoint}`);
    assert.equal(url.search, "?api-version=7.1");
    return overrides.get(endpoint) ?? { status: 200, body: JSON.stringify(data[endpoint]) };
  };
  return { calls, data, overrides, request };
}

/** Create a real no-git tracker. Metadata projections reuse its whole-list certificate. */
async function fixture(t: test.TestContext) {
  const { root, pmRoot, pm } = await fixtureTracker(t, "ado-sprints-");
  const { item } = await pm.create({ title: "sensitive-title", description: "sensitive-body", type: "Task" });
  const snapshot = await pm.listAllComplete();
  const service = teamService();
  /** Model stored sync metadata, including damage the CLI would not write. */
  const linked = (id: number, patch: Record<string, unknown> = {}): ItemMetadata => ({ ...item, id: `fixture-${String(id).padStart(3, "0")}`,
    ado_id: id, ado_org_url: orgUrl, ado_project: "EXAMPLE", ado_area_path: areaPath, ado_iteration_path: pastPath, ...patch });
  let localReads = 0;
  const observe = (items: ItemMetadata[] = [], changes: Partial<SprintOptions> = {}, request = service.request) =>
    observeSprints(pmRoot, { listAllComplete: async () => {
      localReads++;
      return { ...snapshot, items, count: items.length, total: items.length };
    } }, config, request, { ...options, ...changes });
  return { root, pmRoot, pm, service, snapshot, linked, observe, localReads: () => localReads };
}

/** Verify the typed code and remedy without returning the upstream body or request exception. */
async function refuses(action: Promise<unknown>, code: SprintRefusal["code"]) {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof SprintRefusal);
    assert.equal(error.code, code);
    assert.equal(error.exitCode, code === "configuration" ? 2 : 3);
    assert.ok(error.message.length > 20);
    assert.doesNotMatch(error.message, /remote-secret|synthetic-move-token|dev\.azure\.com/u);
    return true;
  });
}

test("sprints buckets every valid open scoped link once and suppresses unrelated metadata and private fields", async (t) => {
  const f = await fixture(t);
  const items = [
    f.linked(1, { ado_area_path: "example/platform/Child", ado_iteration_path: "eXamPle/pAst", ado_type: " " }),
    f.linked(2, { ado_iteration_path: activePath, ado_area_path: "example/exact" }),
    f.linked(3, { ado_iteration_path: nextPath }),
    f.linked(4, { ado_iteration_path: fartherPath, ado_area_path: "Example\\Exact\\Child" }),
    f.linked(5, { ado_iteration_path: undatedPath, ado_area_path: "Example\\Platforming" }),
    f.linked(6, { ado_iteration_path: "Example\\Other", ado_area_path: "Example\\Elsewhere" }),
    f.linked(7, { status: "closed" }),
    f.linked(8, { status: "canceled" }),
    f.linked(9, { ado_org_url: "https://dev.azure.com/foreign", ado_id: 1 }),
    f.linked(10, { ado_project: "Other", ado_id: 1 }),
    f.linked(11, { ado_id: undefined }),
    f.linked(12, { ado_area_path: { broken: true }, ado_iteration_path: null }),
    f.linked(13, { ado_org_url: undefined, ado_id: "13", ado_type: " Bug " }),
    f.linked(14, { ado_id: 14.5 }),
    f.linked(15, { ado_id: 14.5, ado_project: {} }),
    f.linked(16, { ado_id: {}, ado_org_url: null }),
    f.linked(17, { ado_id: 18 }),
    f.linked(18),
    f.linked(19, { ado_id: { toString: "broken" } }),
    f.linked(20, { ado_area_path: "Example\\Outside", ado_iteration_path: undefined }),
    f.linked(21, { ado_area_path: "Example\\Outside", ado_type: " " }),
    f.linked(22, { ado_area_path: undefined }),
    f.linked(23, { ado_type: "Bug" }),
  ];
  const report = await f.observe(items, { scope: {} });
  assert.equal(f.localReads(), 1);
  assert.equal(report.azure_reads, 2);
  assert.equal(f.service.calls.length, 2);
  assert.equal(report.paths_from, "tracker");
  assert.deepEqual(report.sprints.map(({ path, timeframe }) => [path, timeframe]), [[pastPath, "past"], [activePath, "current"], [nextPath, "future"]]);
  assert.deepEqual(report.sprints[1], { path: activePath, start: "2026-12-16", finish: "2026-12-24", timeframe: "current" });
  assert.deepEqual(report.areas, { default: "example\\platform",
    values: [{ path: exactArea, include_children: false }, { path: areaPath, include_children: true }] });
  assert.deepEqual(report.open_by_sprint.map(({ path, count }) => [path, count]), [[pastPath, 5], [activePath, 1], [nextPath, 1], [fartherPath, 1], [undatedPath, 1]]);
  assert.deepEqual(report.leftovers, { total: 3, ids: ["fixture-001", "fixture-013", "fixture-023"], truncated: false });
  assert.deepEqual(report.outside_team, { count: 5 });
  assert.equal(report.unclassified, 7);
  assert.match(report.next!, /--items fixture-001 --iteration-path/u);
  assert.doesNotMatch(JSON.stringify(report), /fixture-00[4-9]|fixture-01[012]|fixture-02[012]|sensitive|foreign|synthetic/u);
  const full = await f.observe([...items].reverse(), { all: true, includeOutsideIds: true });
  assert.equal(full.sprints.length, 6);
  assert.deepEqual(full.sprints.at(-1), { path: undatedPath, start: null, finish: null, timeframe: "undated" });
  assert.deepEqual(full.outside_team, { count: 5, ids: ["fixture-004", "fixture-005", "fixture-006", "fixture-020", "fixture-021"], truncated: false });
  assert.deepEqual(full.open_by_sprint, report.open_by_sprint);
  assert.deepEqual(full.leftovers, report.leftovers);
});

test("sprints handles omitted records, no current sprint and custom team fields without guessing", async (t) => {
  const f = await fixture(t);
  const { data } = f.service;
  data.iterations = { value: [] };
  data.teamfieldvalues = { ...fieldValues, defaultValue: null, values: [] };
  const empty = await f.observe([f.linked(1)]);
  assert.deepEqual(empty.sprints, []);
  assert.deepEqual(empty.areas, { default: null, values: [] });
  assert.deepEqual(empty.outside_team, { count: 1 });
  assert.equal(empty.next, null);
  data.iterations = { value: [old, upcoming, { id: "no-attributes", path: undatedPath }] };
  data.teamfieldvalues = { ...fieldValues, field: { referenceName: "Custom.Stream" }, defaultValue: "private stream",
    values: [{ value: "private stream", includeChildren: false }] };
  const item = f.linked(1, { ado_area_path: "Example\\Outside" });
  const custom = await f.observe([item, f.linked(2, { ado_iteration_path: "Example\\Outside" }), f.linked(3, { ado_area_path: null })], { all: true });
  assert.ok("code" in custom.areas);
  assert.equal(custom.areas.code, "unsupported_team_field");
  assert.match(custom.areas.remedy, /System\.AreaPath/u);
  assert.equal(custom.sprints.at(-1)!.timeframe, "undated");
  assert.equal(custom.next, null);
  assert.deepEqual(custom.leftovers, { total: 2, ids: [], truncated: true }, "items of a possibly foreign team stay unnamed");
  data.iterations = { value: [old, active] };
  assert.equal((await f.observe([item])).next, null, "no move is suggested for items of a possibly foreign team");
  assert.deepEqual(custom.outside_team, { count: 1 });
  assert.equal(custom.unclassified, 0);
  assert.doesNotMatch(JSON.stringify(custom), /private stream/u);
  data.teamfieldvalues = fieldValues;
  assert.deepEqual((await f.observe([item])).outside_team, { count: 1 }, "following the area remedy removes the refusal and evaluates areas");
  data.iterations = { value: [active, upcoming] };
  const noLeftovers = await f.observe([f.linked(1, { ado_iteration_path: activePath, ado_area_path: undefined })]);
  assert.equal(noLeftovers.next, null);
  assert.equal(noLeftovers.unclassified, 1);
  assert.deepEqual(noLeftovers.outside_team, { count: 0 });
  data.iterations = { value: [old, active, upcoming] };
  const outsideOnly = await f.observe([item]);
  assert.equal(outsideOnly.open_by_sprint[0]!.count, 1);
  assert.deepEqual(outsideOnly.leftovers, { total: 0, ids: [], truncated: false });
  assert.deepEqual(outsideOnly.outside_team, { count: 1 });
  assert.equal(outsideOnly.next, null);
  const legacyOnly = await f.observe([f.linked(1, { ado_org_url: undefined }), f.linked(2, { ado_id: "2" })]);
  assert.deepEqual(legacyOnly.leftovers.ids, ["fixture-001", "fixture-002"]);
  assert.equal(legacyOnly.next, null, "preview requires stored organization provenance and numeric Azure IDs");
});

test("sprints derives timeframes from dates alone and suggests no move between overlapping sprints", async (t) => {
  const f = await fixture(t);
  const { data } = f.service;
  const timeframes = async () => (await f.observe([], { all: true })).sprints.map(({ path, timeframe }) => [path, timeframe]);
  const labelled = [{ ...old, attributes: { ...old.attributes, timeFrame: "current" } }, active,
    { ...undated, attributes: { ...undated.attributes, timeFrame: "future" } }];
  data.iterations = { value: labelled };
  assert.deepEqual(await timeframes(), [[pastPath, "past"], [activePath, "current"], [undatedPath, "undated"]]);
  const changeover = { id: "101", path: "Example\\Changeover", attributes: { startDate: "2026-12-24", finishDate: "2027-01-07" } };
  data.iterations = { value: [changeover, old, active] };
  const shared = await f.observe([f.linked(1)]);
  assert.deepEqual(shared.sprints.map(({ path, timeframe }) => [path, timeframe]),
    [[pastPath, "past"], [activePath, "current"], ["Example\\Changeover", "current"]]);
  assert.equal(shared.leftovers.total, 1);
  assert.equal(shared.next, null);
  data.iterations = { value: [old, active] };
  assert.match((await f.observe([f.linked(1)])).next!, /move-preview/u);
});

test("sprints enforces response and ID limits, preserving totals at the exact boundary", async (t) => {
  const f = await fixture(t);
  const { data, overrides } = f.service;
  const many = Array.from({ length: SPRINT_LIMITS.rows - 2 }, (_, index) => ({ id: `undated-${index}`, path: `Example\\Undated ${index}` }));
  data.iterations = { value: [active, old, ...many] };
  const items = Array.from({ length: 51 }, (_, index) => f.linked(index + 1, { ado_type: "Bug" }));
  const outside = Array.from({ length: 51 }, (_, index) => f.linked(index + 52, { ado_area_path: "Example\\Outside" }));
  const report = await f.observe([...items, ...outside], { all: true, includeOutsideIds: true });
  assert.equal(report.sprints.length, SPRINT_LIMITS.rows);
  assert.equal(report.leftovers.total, 51);
  assert.deepEqual(report.leftovers.ids, items.slice(0, 50).map(({ id }) => id));
  assert.equal(report.leftovers.truncated, true);
  assert.deepEqual(report.outside_team, { count: 51, ids: outside.slice(0, 50).map(({ id }) => id), truncated: true });
  assert.match(report.next!, /--type Bug$/u);
  assert.doesNotMatch(report.next!, /fixture-051/u);
  assert.equal(report.next!.match(/fixture-\d+/gu)!.length, 50);
  const legacy = Array.from({ length: 50 }, (_, index) => f.linked(index + 1, { ado_org_url: undefined }));
  const later = await f.observe([...legacy, f.linked(51)]);
  assert.equal(later.leftovers.ids.includes("fixture-051"), false);
  assert.match(later.next!, /--items fixture-051 /u, "a movable item beyond the listed sample is still offered");
  data.iterations = { value: [active, old, undated, ...many] };
  await refuses(f.observe(items), "size_limit");
  data.iterations = { value: [active, old] };
  data.teamfieldvalues = { ...fieldValues, values: Array.from({ length: SPRINT_LIMITS.rows + 1 }, () => fieldValues.values[0]) };
  await refuses(f.observe(), "size_limit");
  data.teamfieldvalues = fieldValues;
  const padding = " ".repeat(SPRINT_LIMITS.responseBytes - '{"value":[]}'.length);
  overrides.set("iterations", { status: 200, body: `{"value":[]}${padding}` });
  assert.deepEqual((await f.observe()).sprints, []);
  overrides.set("iterations", { status: 200, body: `{"value":[]}${padding} ` });
  await refuses(f.observe(), "size_limit");
});

test("sprints refuses malformed envelopes, and contradictory date evidence", async (t) => {
  const f = await fixture(t);
  const { data, overrides } = f.service;
  for (const bad of [null, [], {}, { value: "remote-secret" }, { count: "0", value: [] }, { count: 2, value: [old] },
    { value: [null] }, { value: [{}] }, { value: [{ ...old, id: 3 }] }, { value: [{ ...old, id: " " }] },
    { value: [{ ...old, path: "Other\\Past" }] }, { value: [{ ...old, path: "Example\\..\\Past" }] },
    { value: [{ ...old, path: `Example\\${"a".repeat(1024)}` }] }, { value: [{ ...old, path: "Example\\\0" }] },
    { value: [old, { ...old, path: "Example\\Also Past" }] }, { value: [old, { ...old, id: "other", path: "example/past" }] },
    { value: [{ ...old, attributes: null }] },
    ...[
      { startDate: 25 }, { startDate: "December" }, { startDate: "2026-02-30", finishDate: "2026-03-01" },
      { startDate: "2026-49-01", finishDate: "2026-03-01" }, { startDate: "2026-01-01" },
      { finishDate: "2026-12-24" }, { startDate: "2026-12-02", finishDate: "2026-12-01" },
    ].map((attributes) => ({ value: [{ ...old, attributes }] })),
  ]) {
    data.iterations = bad;
    await refuses(f.observe(), "invalid_response");
  }
  data.iterations = { value: [old] };
  for (const bad of [{}, { ...fieldValues, field: [] }, { ...fieldValues, field: {} },
    { ...fieldValues, field: { referenceName: " " } }, { ...fieldValues, values: {} },
    { ...fieldValues, values: [{ value: 3, includeChildren: true }] },
    { ...fieldValues, values: [{ value: " ", includeChildren: true }] },
    { ...fieldValues, values: [{ value: areaPath, includeChildren: "true" }] },
    { ...fieldValues, values: [{ value: "Foreign\\Area", includeChildren: true }] },
    { ...fieldValues, values: [fieldValues.values[0], { value: "example/platform", includeChildren: true }] },
    { ...fieldValues, defaultValue: null }, { ...fieldValues, defaultValue: false },
    { ...fieldValues, defaultValue: " " }, { ...fieldValues, defaultValue: "Example/." }, { ...fieldValues, defaultValue: "Example\\Elsewhere" },
  ]) {
    data.teamfieldvalues = bad;
    await refuses(f.observe(), "invalid_response");
  }
  data.teamfieldvalues = fieldValues;
  for (const endpoint of ["iterations", "teamfieldvalues"]) {
    overrides.set(endpoint, { status: 200, body: "remote-secret" });
    await refuses(f.observe(), "invalid_response");
    overrides.delete(endpoint);
  }
  assert.deepEqual((await f.observe()).sprints, []);
  assert.equal(f.localReads(), 1, "invalid Azure evidence never reaches the snapshot");
});

test("sprints distinguishes permission, missing team, network, configuration and tracker failures", async (t) => {
  const f = await fixture(t);
  for (const endpoint of ["iterations", "teamfieldvalues"]) {
    for (const [status, code] of [[401, "permission_denied"], [403, "permission_denied"], [404, "team_not_found"], [429, "remote_failure"], [503, "remote_failure"]] as const) {
      f.service.overrides.set(endpoint, { status, body: "remote-secret" });
      await refuses(f.observe(), code);
      f.service.overrides.delete(endpoint);
      assert.equal((await f.observe()).ok, true, "corrected endpoint removes the refusal");
    }
  }
  await refuses(f.observe([], {}, async () => { throw new Error("remote-secret"); }), "network_unavailable");
  assert.equal((await f.observe()).ok, true);
  const failRead = (listAllComplete: PmClient["listAllComplete"]) =>
    observeSprints(f.pmRoot, { listAllComplete }, config, f.service.request, options);
  await refuses(failRead(async () => ({ ...f.snapshot, has_more: true })), "read_failure");
  await refuses(failRead(async () => { throw new Error("remote-secret"); }), "read_failure");
  const calls = f.service.calls.length;
  for (const settings of [{ ...config, project: "" }, { ...config, token: " " }, { ...config, orgUrl: "bad" },
    { ...config, orgUrl: "https://hidden:remote-secret@example.invalid" }, { ...config, orgUrl: "http://example.invalid" },
    { ...config, orgUrl: "https://example.invalid/?remote-secret" }, { ...config, orgUrl: "https://example.invalid/#remote-secret" },
  ]) await refuses(observeSprints(f.pmRoot, f.pm, settings, f.service.request, options), "configuration");
  for (const changes of [{ team: "." }, { team: ".." }, { team: " " }, { now: new Date(NaN) }]) {
    await refuses(f.observe([], changes), "configuration");
  }
  assert.equal(f.service.calls.length, calls);
});

/** Compare authoritative tracker files byte for byte, including histories and outbox entries. */
function trackerBytes(root: string) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !isRuntimeCacheEntry(root, path)).map((path) => [path.slice(root.length), readFileSync(path)] as const));
}

/** Report any changed path without dumping tracker contents. */
function unchanged(root: string, before: ReturnType<typeof trackerBytes>) {
  const after = trackerBytes(root);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  for (const [path, content] of Object.entries(before)) assert.equal(Buffer.compare(content, after[path]!), 0, path);
}

test("installed sprints renders JSON and TOON without git and its POSIX command reaches real move-preview", { timeout: fixtureTestTimeoutMs, skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const service = moveService([moveItem(1, { "System.TeamProject": "EXAMPLE", "System.AreaPath": areaPath, "System.IterationPath": pastPath }),
    moveItem(2, { "System.TeamProject": "Example", "System.AreaPath": exactArea, "System.IterationPath": pastPath })]);
  const calls: { method: string; path: string }[] = [];
  const server = createServer(async (req, res) => {
    const body = await readRequestBody(req);
    const path = req.url!, method = req.method!;
    calls.push({ method, path });
    const request = path.includes("/teamsettings/") ? f.service.request : service.request;
    try {
      writeJsonResponse(res, await request(method, `http://127.0.0.1:${address.port}${path}`, body,
        { Authorization: req.headers.authorization!, "Content-Type": req.headers["content-type"]! }));
    } catch (error) {
      t.diagnostic(String(error));
      res.writeHead(500).end();
    }
  });
  const address = await serveOnLoopback(t, server);
  const org = `http://127.0.0.1:${address.port}/organization`;
  /** Build a date relative to the real command's UTC clock. */
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  f.service.data.iterations = { value: [
    { ...old, attributes: { startDate: day(-30), finishDate: day(-10), timeFrame: "past" } },
    { ...active, attributes: { startDate: day(-5), finishDate: day(5), timeFrame: "current" } },
    { ...upcoming, attributes: { startDate: day(6), finishDate: day(12) } },
  ] };
  installFixtureExtension(f.pmRoot);
  const items = [];
  for (const id of [1, 2]) {
    const { item } = await f.pm.create({ id: `fixture-roll-${id}`, title: "sensitive-title", description: "sensitive-body", type: "Task" });
    items.push(item.id);
    await f.pm.update(item.id, { field: [`ado_id=${id}`, `ado_org_url=${org}`, "ado_project=EXAMPLE",
      `ado_area_path=${id === 1 ? areaPath : exactArea}`, `ado_iteration_path=${pastPath}`] });
  }
  const journal = join(f.pmRoot, "transactions/pm-ado-sync");
  mkdirSync(journal, { recursive: true });
  writeFileSync(join(journal, "sentinel.json"), "outbox-sentinel\n");
  const { stdout: npxPath } = await runCommand("/bin/sh", ["-c", "command -v npx"]);
  const bin = fixtureNodeOnlyBin(f.root);
  symlinkSync(join(packageRoot, "node_modules"), join(f.root, "node_modules"), "junction");
  symlinkSync(npxPath.trim(), join(bin, "npx"));
  symlinkSync("/bin/sh", join(bin, "sh"));
  const { stdout: touchPath } = await runCommand("/bin/sh", ["-c", "command -v touch"]);
  symlinkSync(touchPath.trim(), join(bin, "touch"));
  const home = join(f.root, "home");
  mkdirSync(home);
  const env = {
    PATH: bin, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PM_GLOBAL_PATH: join(f.root, "global"),
    NPM_CONFIG_USERCONFIG: join(home, "user-npmrc"), NPM_CONFIG_GLOBALCONFIG: join(home, "global-npmrc"),
    npm_config_cache: join(f.root, "npm-cache"), npm_config_offline: "true",
    NODE_OPTIONS: relocateNodePreloads(process.env.NODE_OPTIONS ?? "", packageRoot),
    PM_ADO_STATEMENT_SOURCES: process.env.PM_ADO_STATEMENT_SOURCES,
    PM_ADO_STATEMENT_REPORT_DIR: process.env.PM_ADO_STATEMENT_REPORT_DIR,
    ADO_ORG_URL: org, ADO_PROJECT: "ignored", ADO_TOKEN: token, PM_AUTHOR: "fixture-agent", PM_COMMAND_SHELL: "cmd",
    PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", PM_NO_UPDATE_CHECK: "1", GIT_CEILING_DIRECTORIES: f.root,
  };
  const runOptions = { cwd: f.root, env, timeout: fixtureTestTimeoutMs };
  /** Invoke only the locally installed pinned host and always bind the scratch tracker. */
  const cli = (...args: string[]) => runCommand("npx", ["--no-install", "pm", "--pm-path", ".agents/pm", ...args], runOptions);
  assert.equal(existsSync(join(f.root, ".git")), false);
  assert.equal(existsSync(join(bin, "git")), false);
  const before = trackerBytes(f.pmRoot);
  const args = ["ado", "sprints", "--project", config.project, "--team", team];
  const json = await cli(...args, "--json");
  const toon = await cli(...args, "--output-format", "toon");
  const report = JSON.parse(json.stdout) as SprintReport;
  assert.equal(report.ok, true);
  const help = await cli(...args.slice(0, 2), "--help");
  for (const flag of ["--project", "--team", "--all", "--include-outside-ids"]) assert.ok(help.stdout.includes(flag), flag);
  const contract = await cli("contracts", "--command", "ado sprints", "--json");
  assert.match(contract.stdout, /include-outside-ids/u);
  const decoded = decodeToon(toon.stdout) as unknown as SprintReport;
  assert.equal(decoded.paths_from, "tracker");
  assert.equal(decoded.next, report.next);
  assert.equal(decoded.azure_reads, 2);
  assert.deepEqual(decoded.sprints, report.sprints);
  assert.deepEqual(decoded.areas, report.areas);
  assert.deepEqual(decoded.open_by_sprint, report.open_by_sprint);
  assert.deepEqual(decoded.leftovers, report.leftovers);
  assert.deepEqual(decoded.outside_team, report.outside_team);
  assert.equal(report.azure_reads, 2);
  assert.deepEqual(report.leftovers.ids, items);
  assert.doesNotMatch(json.stdout + toon.stdout, /sensitive|outbox-sentinel|synthetic-move-token/u);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ method, path }) => method === "GET" && path.includes("teamsettings")));

  const previous = process.env;
  process.env = { ...previous, ...env };
  try {
    const harness = await createExtensionTestHarness(extension, { name: "pm-ado", capabilities: ["commands", "schema", "preflight"] });
    const flagOptions = { project: config.project, team, all: true, includeOutsideIds: true };
    const direct = (await harness.runCommand({ command: "ado sprints", pmRoot: f.pmRoot, options: flagOptions })).result as SprintReport;
    assert.deepEqual(direct.leftovers, report.leftovers);
    assert.deepEqual(direct.outside_team, { count: 0, ids: [], truncated: false });
    const sdk = createExtensionCommandSdk(f.pmRoot, f.pm);
    const context = { command: "ado sprints", args: [], global: {}, pm_root: f.pmRoot, sdk };
    const raw = await runSprintsCommand({ ...context, options: { project: config.project, team, "include-outside-ids": true } }) as SprintReport;
    assert.deepEqual(raw.outside_team, direct.outside_team);
    for (const [options, binding] of [[{ project: 5, team }, sdk], [{ project: config.project, team: 5 }, sdk],
      [{ project: config.project, team }, undefined]] as const) {
      const invalid = await runSprintsCommand({ ...context, sdk: binding, options });
      assert.deepEqual([invalid.ok, "code" in invalid && invalid.code], [false, "configuration"]);
    }
    const broken = await runSprintsCommand({ ...context, get options(): never { throw new Error("remote-secret"); } });
    assert.deepEqual([broken.ok, "code" in broken && broken.code], [false, "configuration"]);
  } finally { process.env = previous; }
  unchanged(f.pmRoot, before);
  assert.ok(calls.slice(4).every(({ method, path }) => method === "GET" && path.includes("teamsettings")));

  const suggested = report.next!;
  assert.match(suggested, /^pm ado move-preview --pm-path /u);
  const preview = await runCommand("/bin/sh", ["-c", `pm() { exec npx --no-install pm "$@"; }; ${suggested} --json`], runOptions);
  const result = JSON.parse(preview.stdout) as MovePreview;
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows.map((row) => [row.id, row.before?.iteration, row.after?.iteration, row.after?.area]),
    [[items[0], pastPath, activePath, areaPath], [items[1], pastPath, activePath, exactArea]]);
  assert.equal(existsSync(join(f.root, "shell-expanded")), false);
  assert.equal(service.calls.filter(({ method }) => method === "PATCH").length, 2);
  assert.ok(service.calls.every(({ method, url }) => method !== "PATCH" || url.includes("validateOnly=true")));
  unchanged(f.pmRoot, before);
  t.diagnostic(`Azure requests per sprints rendering: ${report.azure_reads}. JSON: ${Buffer.byteLength(json.stdout)} bytes. TOON: ${Buffer.byteLength(toon.stdout)} bytes.`);
});
