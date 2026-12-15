/** Time real sync commands against independently varied legacy active-journal populations. */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createExtensionCommandSdk, PmClient, runWithActiveExtensions } from "@unbrained/pm-cli/sdk";
import type { AdoWorkItem } from "../index.ts";
import { resolutionDigest } from "../dist/resolution.js";
import { localValues, runSyncCommand } from "../dist/sync.js";
import { closeServer, listenOnLoopback } from "../test/helpers/http-fixture.ts";

const repo = resolve(import.meta.dirname, "..");
const counts = [10, 100, 1_000, 5_000];
const alreadyArchived = process.argv.includes("--archived");
const migration = process.argv.includes("--migration");
const paired = process.argv.includes("--paired");
process.env.PM_TELEMETRY_DISABLED = "1";
process.env.PM_SENTRY_DISABLED = "1";
process.env.ADO_PROJECT = "Project";
process.env.ADO_TOKEN = "synthetic-token";
delete process.env.ADO_STATUS_MAP;
delete process.env.ADO_EXPORT_STATE_MAP;

/** Seed accepted and undispatched intents using the released outbox format; time commands only. */
async function measure(settled: number, unresolved: number, partialAgreement = false) {
  const root = mkdtempSync(join(tmpdir(), "ado-outbox-benchmark-"));
  const pmRoot = join(root, ".agents/pm");
  const remote = { id: 1, rev: settled + 1, fields: { "System.Title": "Bench", "System.State": "New", "System.TeamProject": "Project",
    "System.Description": partialAgreement ? "An unrelated Azure edit" : "" }, relations: [] };
  const revisions = new Map<number, AdoWorkItem>();
  let historicalGets = 0;
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    if (request.url?.includes("/wiql?")) response.end(JSON.stringify({ workItems: [{ id: 1 }] }));
    else if (request.url?.includes("/workitemsbatch?")) response.end(JSON.stringify({ count: 1, value: [remote] }));
    else {
      const revision = /\/revisions\/(\d+)\?/u.exec(request.url ?? "");
      if (request.method === "GET" && revision) {
        historicalGets++;
        const snapshot = revisions.get(Number(revision[1]));
        if (snapshot !== undefined) { response.end(JSON.stringify(snapshot)); return; }
      }
      response.statusCode = 404;
      response.end("{}");
    }
  });
  const cwd = process.cwd();
  try {
    const { port } = await listenOnLoopback(server);
    const orgUrl = `http://127.0.0.1:${port}/organization`;
    process.env.ADO_ORG_URL = orgUrl;
    process.chdir(root);
    const pm = new PmClient({ cwd: root, pmRoot, author: "benchmark" });
    await pm.run("init", { prefix: "bench" });
    const extension = join(pmRoot, "extensions/pm-ado");
    mkdirSync(extension, { recursive: true });
    cpSync(join(repo, "dist"), join(extension, "dist"), { recursive: true });
    cpSync(join(repo, "manifest.json"), join(extension, "manifest.json"));
    const modules = join(root, "node_modules/@unbrained");
    mkdirSync(modules, { recursive: true });
    symlinkSync(join(repo, "node_modules/@unbrained/pm-cli"), join(modules, "pm-cli"), "junction");
    return await runWithActiveExtensions({ cwd: root, path: pmRoot }, async () => {
      const current = (await pm.create({ title: "Bench", type: "Task" })).item;
      const base = { ...localValues(current), relations: [],
        ado_agreed_revisions: JSON.stringify({ title: remote.rev, description: partialAgreement ? 1 : remote.rev }) };
      await pm.update(current.id, { field: ["ado_id=1", "ado_project=Project", `ado_org_url=${orgUrl}`, `ado_rev=${partialAgreement ? 1 : remote.rev}`,
        `ado_sync_base=${JSON.stringify(base)}`] });
      const scope = resolutionDigest([orgUrl, "Project"]);
      const journal = join(pmRoot, "transactions/pm-ado-sync");
      const settledDirectory = alreadyArchived ? join(journal, "settled-patches") : journal;
      mkdirSync(settledDirectory, { recursive: true, mode: 0o700 });
      for (let index = 0; index < settled + unresolved; index++) {
        const accepted = index < settled;
        const title = index === settled - 1 ? remote.fields["System.Title"] : `Revision ${index}`;
        const plan = { item: current.id, operation: "patch", type: "", fields: { "System.Title": title },
          base, relations: [], remote: 1, revision: accepted ? index + 1 : remote.rev };
        const key = `${current.id}:patch:${resolutionDigest([scope, plan])}`;
        const name = resolutionDigest([scope, current.id, "patch", key]);
        const response = accepted ? { ...remote, rev: plan.revision + 1,
          fields: { ...remote.fields, ...plan.fields, "System.History": `pm-ado operation ${key}` } } : undefined;
        if (response !== undefined) revisions.set(response.rev, response);
        writeFileSync(join(accepted ? settledDirectory : journal, `${name}.json`), JSON.stringify({ ...plan, schema: "pm-ado/outbox/1", scope, key,
          state: accepted ? "observed" : "prepared", response }), { mode: 0o600 });
      }
      /** Time the ordinary command, with the read-only preview representing steady-state planning. */
      async function time(dryRun: boolean) {
        const started = performance.now();
        const readsBefore = historicalGets;
        const result = await runSyncCommand({ command: "ado sync", args: [], options: { dryRun, wiql: "SELECT [System.Id] FROM WorkItems" },
          global: {}, pm_root: pmRoot, sdk: createExtensionCommandSdk(pmRoot, pm) }, "sync");
        assert.ok(result.ok, JSON.stringify(result));
        if (paired) assert.equal(result.plans[0]?.import_fields.includes("description"), partialAgreement);
        return { ms: performance.now() - started, historicalGets: historicalGets - readsBefore };
      }
      if (paired) {
        const preview = await time(true);
        const apply = await time(false);
        return [partialAgreement ? "partial" : "full", settled, unresolved,
          Math.round(preview.ms), preview.historicalGets, Math.round(apply.ms), apply.historicalGets];
      }
      const firstApply = await time(false);
      if (migration) {
        const archive = join(journal, "settled-patches");
        const active = readdirSync(journal).filter((entry) => entry.endsWith(".json")).length;
        const archived = existsSync(archive) ? readdirSync(archive).filter((entry) => entry.endsWith(".json")).length : 0;
        assert.equal(active + archived, settled + unresolved, "every seeded record must remain recoverable");
        return [settled, unresolved, Math.round(firstApply.ms), active, archived];
      }
      const previews = [];
      for (let run = 0; run < 5; run++) previews.push(await time(true));
      const applies = [];
      for (let run = 0; run < 3; run++) applies.push(await time(false));
      return [settled, unresolved, Math.round(firstApply.ms), Math.round(previews.sort((a, b) => a.ms - b.ms)[2]!.ms),
        Math.round(applies.sort((a, b) => a.ms - b.ms)[1]!.ms)];
    });
  } finally {
    process.chdir(cwd);
    await closeServer(server);
    rmSync(root, { recursive: true, force: true });
  }
}

if (paired) {
  console.log("agreement,settled,unresolved,preview_ms,preview_historical_gets,first_apply_ms,first_apply_historical_gets");
  for (const count of counts.slice(0, 2)) {
    for (const partial of [false, true]) console.log((await measure(count, 10, partial)).join(","));
  }
} else if (migration) {
  console.log("settled,unresolved,first_apply_ms,active_after,archived_after");
  for (const count of [1_000, 2_500, 5_000]) console.log((await measure(count, 10)).join(","));
} else {
  console.log("settled,unresolved,first_apply_ms,preview_median_ms,apply_median_ms");
  for (const count of counts) console.log((await measure(count, 10)).join(","));
  for (const count of counts.slice(1)) console.log((await measure(10, count)).join(","));
}
