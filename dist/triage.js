import { baseFields, readBaseRevisions } from "./agreement.js";
import { AdoClient, CommandError, EXIT_CODE, readConfig, STATE_MAP } from "./index.js";
import { normalizeScopeValue, normalizeStateMaps, sameScope } from "./normalization.js";
import { previewTransport } from "./preview-transport.js";
import { loadResolutionSdk, resolutionDigest, resolutionScopeReference } from "./resolution.js";
import { ADO_FIELD_MAP, IMPORT_STATE_MAP, azureFields, indexSyncIdentities, inspectSyncHistory, linkedSyncValues, localValues, mergeSyncValues, readBase, remoteScalarValues, remoteValues, removesLocalRelations, stateMap, syncDirection } from "./sync.js";
import { inspectSyncOutbox } from "./sync-outbox.js";
const classes = ["invalid_identity", "unfinished_intent", "conflict", "unavailable", "incomplete", "no_base",
    "both_changed", "pm_changed", "azure_changed", "unlinked", "agreement"];
/** Read the shared mapped field names after extension modules finish loading. */
function syncFields() { return [...Object.keys(ADO_FIELD_MAP), "relations"].sort(); }
const defaultLimit = 20;
const maxLimit = 100;
const tokenBudget = 8_192;
const remedies = {
    configuration: "Use an initialized tracker, a host-linked pm SDK with query pagination, Azure Work Items read credentials, and unambiguous ADO_STATUS_MAP and ADO_EXPORT_STATE_MAP mappings.",
    selection: "Use distinct exact pm IDs and a row limit between 1 and 100.",
    read_failure: "Check tracker health and Azure project scope and read access, then rerun triage.",
    stale_cursor: "Run triage again without --after to read the current selection.",
    output_budget: "Use a shorter tracker path in the generated commands, then rerun triage.",
};
/** Sanitized refusal shared by SDK and CLI callers. */
export class TriageRefusal extends Error {
    /** Stable code with no tracker content or remote diagnostics. */
    code;
    /** Usage 2, read error 3 and stale continuation 4. */
    exitCode;
    /** Match usage, failed reads and revision refusals to the existing package statuses. */
    constructor(code) {
        super(remedies[code]);
        this.name = "TriageRefusal";
        this.code = code;
        this.exitCode = code === "read_failure" ? EXIT_CODE.remote : code === "stale_cursor" ? EXIT_CODE.conflict : EXIT_CODE.usage;
    }
}
/** Declare the report's selection and pagination contract to the host. */
export const TRIAGE_FLAGS = [
    { long: "--items", value_type: "string", value_name: "ids", description: "Comma-separated exact pm IDs (default: all linked items)" },
    { long: "--include-agreement", value_type: "boolean", description: "Include items in agreement in the tracker-wide view" },
    { long: "--limit", value_type: "number", value_name: "n", default: defaultLimit, description: "Maximum rows per page (1..100, default 20)" },
    { long: "--after", value_type: "string", value_name: "cursor", description: "Continue from next_cursor; changed evidence refuses the cursor" },
];
/** Order exact IDs consistently across runtimes and output formats. */
function compareIds(a, b) { return a < b ? -1 : Number(a > b); }
/** Keep only positive Azure revision and identity coordinates. */
function coordinate(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}
/** Classify pending differences using the directions sync would choose. */
function classify(base, directions, unmapped) {
    if ([...directions].some(([key, direction]) => base.has(key) && direction === "conflict")) {
        return { class: "conflict", evidence: "sync_refuses_field" };
    }
    if (unmapped)
        return { class: "incomplete", evidence: "unmapped_relations" };
    if (base.size !== syncFields().length)
        return { class: "no_base", evidence: "unwitnessed_fields" };
    const pulls = [...directions.values()].includes("remote");
    const pushes = [...directions.values()].includes("local");
    if (pulls && pushes)
        return { class: "both_changed", evidence: "pull_and_push" };
    if (pushes)
        return { class: "pm_changed", evidence: "push_only" };
    if (pulls)
        return { class: "azure_changed", evidence: "pull_only" };
    return { class: "agreement", evidence: "equal_mapped_fields" };
}
const driftClasses = new Set(["both_changed", "pm_changed", "azure_changed", "no_base"]);
/** Select one executable, read-only diagnostic at the reported identity. */
function action(row, item, identityProblems, foreignId) {
    const scalar = !foreignId && !row.differing_fields.includes("relations");
    const drift = driftClasses.has(row.class);
    if (!row.remedy && scalar && typeof item.ado_org_url === "string" && (row.class === "conflict" || identityProblems && drift)) {
        return ["ado", "resolve-plan", "--item", row.pm_id];
    }
    if (!identityProblems && !row.remedy && (row.class === "conflict" || drift)) {
        return ["ado", "sync", "--dry-run", "--limit", "1", "--wiql",
            `SELECT [System.Id] FROM WorkItems WHERE [System.Id] = ${row.ado_id}`];
    }
    return ["get", row.pm_id, "--depth", "full"];
}
/** Compare one expanded Azure observation with the same base and history that sync sees. */
async function compareItem(item, remote, history, config, maps, normalization, identities, reader, base, known) {
    const minimum = Math.max(coordinate(item.ado_rev) ?? 0, ...Object.values(readBaseRevisions(base)), history.observed);
    if (remote.rev < minimum)
        return { class: "incomplete", evidence: "older_azure_revision", differing_fields: [] };
    const { l, r, relationPlan } = await linkedSyncValues({ ...remote, relations: remote.relations ?? [] }, localValues(item, normalization), remoteValues(remote, maps.imports, normalization), config, identities, reader);
    r.status = remoteScalarValues(remote, base, maps.imports, maps.exports, normalization).status;
    const merged = mergeSyncValues(l, r, base, undefined, normalization);
    const directions = new Map();
    for (const key of syncFields().filter((field) => merged[field] !== "equal")) {
        const direction = syncDirection(key, l, r, merged[key], history.foreign, history.owned);
        directions.set(key, key === "relations" && direction === "remote" && removesLocalRelations(l, r) ? "conflict" : direction);
    }
    const evidence = classify(known, directions, relationPlan.unmapped.length > 0 || relationPlan.unmappedLocal.length > 0);
    if (driftClasses.has(evidence.class) && directions.get("status") === "local") {
        // Both sides are already canonical here. Check only the outbound status.
        try {
            azureFields(l, ["status"], maps.exports, false);
        }
        catch {
            return { class: evidence.class, evidence: "missing_export_state_map", differing_fields: [...directions.keys()],
                remedy: "Inspect the local status with the next command and supply its Azure state in ADO_EXPORT_STATE_MAP." };
        }
    }
    return { ...evidence, differing_fields: [...directions.keys()] };
}
/** Page with the SDK cursor, whole-row budget and omission receipt in both renderings. */
function paginate(sdk, rows, totals, azureReads, hiddenAgreement, fingerprint, snapshot, limit, after) {
    let start;
    try {
        start = sdk.resolveQueryCursorStart(rows, after, fingerprint, (row) => row.pm_id);
    }
    catch {
        throw new TriageRefusal("stale_cursor");
    }
    try {
        const fitted = sdk.fitOutputEnvelope(rows.slice(start, start + limit), {
            tokenBudget,
            renderers: { json: (report) => JSON.stringify(report, null, 2), toon: (report) => sdk.encodeToon(report) },
            buildEnvelope: (kept) => {
                const last = kept.at(-1);
                const omitted = rows.length - start - kept.length;
                const cursor = omitted && last ? sdk.encodeQueryCursor(fingerprint, last.pm_id, start + kept.length - 1, snapshot) : null;
                return { ok: true, totals, azure_reads: azureReads, rows: [...kept], omitted_rows: omitted, has_more: omitted > 0, next_cursor: cursor,
                    omission_receipt: sdk.createOutputOmissionReceipt([
                        { name: "agreement_rows", restore_with: "--include-agreement" },
                        { name: "remaining_rows", restore_with: "--after <next_cursor>" },
                    ], new Set([
                        ...(hiddenAgreement ? [] : ["agreement_rows"]),
                        ...(omitted ? [] : ["remaining_rows"]),
                    ])) };
            },
        });
        if (fitted.envelope.has_more && !fitted.envelope.next_cursor)
            throw new TriageRefusal("output_budget");
        const { output_fit: _fit, ...report } = fitted.envelope;
        return report;
    }
    catch {
        throw new TriageRefusal("output_budget");
    }
}
/** Read all selected evidence in one expanded Azure request per 200 valid linked items. */
export async function observeTriage(pmRoot, pm, config, request, options = {}, sdk = loadResolutionSdk()) {
    if (typeof sdk.resolveQueryCursorStart !== "function")
        throw new TriageRefusal("configuration");
    const limit = options.limit ?? defaultLimit;
    const selection = options.items === undefined ? undefined : new Set(options.items);
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit ||
        selection && (!selection.size || selection.size !== options.items.length || selection.has("")))
        throw new TriageRefusal("selection");
    try {
        const snapshot = sdk.certifyCompleteListResult(await pm.listAllComplete());
        const all = [...snapshot.items].sort((a, b) => compareIds(a.id, b.id));
        const selected = all.filter((item) => selection === undefined || selection.has(item.id));
        if (selection && selected.length !== selection.size)
            throw new TriageRefusal(options.after === undefined ? "selection" : "stale_cursor");
        const settings = await sdk.readSettings(pmRoot);
        const normalization = { sdk, schema: settings.schema, idPrefix: settings.id_prefix };
        let maps;
        try {
            const defaults = normalizeStateMaps({ imports: { ...IMPORT_STATE_MAP, ...options.maps?.imports }, exports: STATE_MAP }, normalization);
            const overrides = normalizeStateMaps({ imports: {}, exports: options.maps?.exports ?? {} }, normalization);
            maps = { imports: defaults.imports, exports: { ...defaults.exports, ...overrides.exports } };
        }
        catch {
            throw new TriageRefusal("configuration");
        }
        const scope = sdk.resolvePmCommandScopeArgs(options.scope ?? { path: pmRoot });
        const includeAgreement = selection !== undefined || options.includeAgreement === true;
        const fingerprint = sdk.createQueryFingerprint("ado triage", [pmRoot, resolutionScopeReference(config), options.items === undefined
                ? null : [...selection].sort(compareIds), maps, includeAgreement]);
        let cursorSnapshot;
        if (options.after !== undefined) {
            try {
                cursorSnapshot = sdk.decodeQueryCursorState(options.after, fingerprint).snapshot;
            }
            catch {
                throw new TriageRefusal("stale_cursor");
            }
            if (cursorSnapshot === undefined)
                throw new TriageRefusal("stale_cursor");
        }
        const { identities, invalid, foreignIds } = indexSyncIdentities(all, config);
        const ids = new Set(selected.flatMap((item) => {
            const id = Number(item.ado_id);
            return identities.get(id) === item.id ? [id] : [];
        }));
        let azureReads = 0;
        const client = new AdoClient(config, (...args) => { azureReads++; return request(...args); });
        /** Read expanded items, refusing anything but complete evidence, and split off those in another project. */
        const readScoped = async (wanted) => {
            const project = normalizeScopeValue((await client.resolveProject()).name).toLowerCase();
            const batch = await client.getWorkItemsReport([...wanted].sort((a, b) => a - b), { relations: true });
            const seen = new Set(batch.missing);
            for (const remote of batch.items) {
                if (!wanted.has(remote.id) || seen.has(remote.id) || !coordinate(remote.rev) || typeof remote.fields?.["System.TeamProject"] !== "string" ||
                    remote.relations !== undefined && !Array.isArray(remote.relations)) {
                    throw new TriageRefusal("read_failure");
                }
                seen.add(remote.id);
            }
            // Azure project names ignore case.
            const inside = batch.items.filter((remote) => normalizeScopeValue(String(remote.fields["System.TeamProject"])).toLowerCase() === project);
            return { inside: new Map(inside.map((remote) => [remote.id, remote])), moved: batch.items.length - inside.length };
        };
        const linked = ids.size ? await readScoped(ids) : undefined;
        if (linked?.moved)
            throw new TriageRefusal("read_failure");
        const remoteById = linked?.inside ?? new Map();
        const folded = { ...config, project: config.project.toLowerCase() };
        const owned = all.filter((item) => sameScope({ ...item, ado_project: String(item.ado_project ?? "").toLowerCase() }, folded, "match"));
        const { pending, strays } = await inspectSyncOutbox(pmRoot, config, selected, remoteById, new Set(owned.map((item) => Number(item.ado_id))));
        const created = strays.size ? (await readScoped(new Set(strays.values()))).inside : new Map();
        for (const [item, id] of strays)
            if (!created.has(id))
                strays.delete(item);
        const totals = { ...Object.fromEntries(classes.map((key) => [key, 0])), selected: selected.length };
        const rows = [];
        const reader = { listAllComplete: async () => snapshot };
        for (const item of selected) {
            const intent = item.ado_resolution_intent !== undefined ? "resolution_intent"
                : item.ado_sync_intent !== undefined ? "local_sync_intent" : strays.has(item.id) ? "unlinked_creation" : pending.has(item.id) ? "active_outbox" : undefined;
            const unlinked = item.ado_id === undefined && intent === undefined;
            if (unlinked && selection === undefined) {
                totals.unlinked++;
                continue;
            }
            const history = await inspectSyncHistory(sdk, pmRoot, item, normalization);
            const adoId = coordinate(Number(item.ado_id));
            const remote = adoId === null ? undefined : remoteById.get(adoId);
            const identity = invalid.get(item.id);
            const row = { pm_id: item.id, ado_id: adoId, base_rev: null, base_fields: 0, base_revisions: {},
                local_rev: history.last ? history.last.record_hash ?? sdk.hashHistoryRecord(history.last) : null,
                remote_rev: remote?.rev ?? null, differing_fields: [] };
            const blocked = unlinked ? { class: "unlinked", evidence: "no_azure_link" }
                : identity ? { class: "invalid_identity", evidence: identity }
                    : intent === "unlinked_creation" ? { class: "unfinished_intent", evidence: intent,
                        remedy: `Azure work item ${strays.get(item.id)} was created for this item, and no pm item links to it. Import it or link it to a pm item.` }
                        : intent ? { class: "unfinished_intent", evidence: intent } : undefined;
            let evidence;
            try {
                const base = readBase(item, { ...localValues(item, normalization), relations: [] }, normalization);
                const known = new Set(baseFields(base).filter((field) => syncFields().includes(field)));
                row.base_fields = known.size;
                if (known.size)
                    row.base_rev = coordinate(item.ado_rev);
                row.base_revisions = Object.fromEntries(Object.entries(readBaseRevisions(base)).filter(([field, rev]) => known.has(field) && rev !== row.base_rev));
                if (blocked)
                    evidence = blocked;
                else if (remote === undefined)
                    evidence = { class: "unavailable", evidence: "not_returned_by_azure" };
                else if (typeof remote.fields["System.Title"] !== "string" || typeof remote.fields["System.State"] !== "string") {
                    evidence = { class: "incomplete", evidence: "missing_mapped_fields" };
                }
                else {
                    const { differing_fields, ...compared } = await compareItem(item, remote, history, config, maps, normalization, identities, reader, base, known);
                    evidence = compared;
                    row.differing_fields = differing_fields;
                }
            }
            catch (error) {
                if (!(error instanceof CommandError))
                    throw error;
                evidence = blocked ?? { class: "incomplete", evidence: "unusable_field_evidence" };
            }
            totals[evidence.class]++;
            const observed = { ...row, ...evidence };
            rows.push({ ...observed, next_action: observed.class === "agreement" ? null
                    : sdk.renderPmCommand([...scope, ...action(observed, item, invalid.size > 0, foreignIds.has(Number(item.ado_id)))]) });
        }
        const current = sdk.certifyCompleteListResult(await pm.listAllComplete()).items;
        const localSnapshot = resolutionDigest(all);
        if (localSnapshot !== resolutionDigest([...current].sort((a, b) => compareIds(a.id, b.id)))) {
            throw new TriageRefusal(options.after === undefined ? "read_failure" : "stale_cursor");
        }
        rows.sort((a, b) => classes.indexOf(a.class) - classes.indexOf(b.class) || compareIds(a.pm_id, b.pm_id));
        const view = includeAgreement ? rows : rows.filter((row) => row.class !== "agreement");
        const evidenceSnapshot = resolutionDigest([localSnapshot, [...pending], [...strays].map(([item, id]) => [item, id, created.get(id).rev]), rows.map((row) => row.local_rev),
            [...remoteById].sort(([a], [b]) => a - b)]);
        if (cursorSnapshot !== undefined && cursorSnapshot !== evidenceSnapshot)
            throw new TriageRefusal("stale_cursor");
        return paginate(sdk, view, totals, azureReads, view.length !== rows.length, fingerprint, evidenceSnapshot, limit, options.after);
    }
    catch (error) {
        if (error instanceof TriageRefusal)
            throw error;
        throw new TriageRefusal("read_failure");
    }
}
/** Bind the command to the host tracker and preserve its executable command scope. */
export async function runTriageCommand(ctx) {
    try {
        const config = readConfig(process.env);
        if (!config || !ctx.sdk?.client)
            throw new TriageRefusal("configuration");
        const sdk = loadResolutionSdk();
        const maps = { imports: stateMap(process.env.ADO_STATUS_MAP, IMPORT_STATE_MAP),
            exports: stateMap(process.env.ADO_EXPORT_STATE_MAP, {}) };
        const items = typeof ctx.options.items === "string" ? ctx.options.items.split(",").map((id) => id.trim()) : undefined;
        const includeAgreement = ctx.options.includeAgreement ?? ctx.options["include-agreement"];
        return await observeTriage(ctx.pm_root, ctx.sdk.client, config, previewTransport, { items, maps, scope: ctx.global, includeAgreement: includeAgreement === true,
            limit: ctx.options.limit, after: ctx.options.after }, sdk);
    }
    catch (error) {
        const refusal = error instanceof TriageRefusal ? error : new TriageRefusal("configuration");
        return { ok: false, code: refusal.code, remedy: refusal.message, exit_code: refusal.exitCode };
    }
}
//# sourceMappingURL=triage.js.map