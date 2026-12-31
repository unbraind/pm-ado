import { locateNativeItem } from "./native-item.ts";
import { sameScope, normalizeFieldValues, normalizeStatusValue, normalizeScopeValue, normalizeStateMaps, type ValueNormalization } from "./normalization.ts";
import { NativeWriteFence, nativeHead, NativeHistoryConflict, isNativeHead, type NativeHead } from "./history-fence.ts";
/** Portable, revision-bound decisions over the existing Azure sync field map. */
import { agreementMutation, advanceSyncBase, readBaseRevisions } from "./agreement.ts";

/** Fields written when publishing read-back agreement. */
const AGREEMENT_FIELDS: ReadonlySet<string> = new Set(["ado_sync_base", "ado_rev", "ado_sync_intent"]);
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import type * as Sdk from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext } from "@unbrained/pm-cli/sdk/authoring";
import { AdoClient, CommandError, RevisionConflict, STATE_MAP, readConfig, type AdoConfig, type AdoWorkItem, type JsonPatchOperation, buildUpdatePatch, PATCH_MEDIA_TYPE } from "./index.ts";
import { ADO_FIELD_MAP, IMPORT_STATE_MAP, azureFields, localValues, readBase, remoteValues, stateMap, transport, threeWayFieldConflict, readLocalAgreement, remoteAgreement, remoteScalarValues, type Values } from "./sync.ts";

/** Match a conflict whose changes are all agreement fields and include the expected base. */
function matchesAgreementConflict(error: unknown, serializedBase: string): boolean {
  return error instanceof NativeHistoryConflict && error.fields.ado_sync_base?.current === serializedBase
    && Object.keys(error.fields).every((name) => AGREEMENT_FIELDS.has(name));
}

/** Stable refusals agents can branch on without parsing error prose. */
export type ResolutionRefusalCode = "invalid_plan" | "invalid_choices" | "stale_local" | "stale_remote" | "scope" | "configuration" | "apply_failed" | "ado_partial_apply";
/** A failed decision with a concrete recovery action; server bodies are never exposed. */
export class ResolutionRefusal extends Error {
  /** Semantic conflict exit propagated by the host runtime. */
  readonly exitCode = 4;
  /** Stable reason for refusing the decision. */
  readonly code: ResolutionRefusalCode;
  /** Concrete recovery action for the agent. */
  readonly remedy: string;
  /** Preserve the machine-readable reason and caller remedy. */
  constructor(code: ResolutionRefusalCode, remedy: string) {
    super(`Azure resolution refused: ${code}`);
    this.name = "ResolutionRefusal";
    this.code = code;
    this.remedy = remedy;
  }

  /** Preserve semantic refusals and map REST races without exposing service bodies. */
  static from(error: unknown): ResolutionRefusal {
    if (error instanceof ResolutionRefusal) return error;
    if (error instanceof NativeHistoryConflict) return new ResolutionRefusal("stale_local", "Native history advanced. Re-read both trackers and generate a fresh plan.");
    if (error instanceof CommandError && error.exitCode === 2) return new ResolutionRefusal("configuration", "Check configured state maps and field values before generating a new plan.");
    if (typeof error === "object" && error !== null && "code" in error &&
        ["transaction_preview_non_regular_file", "transaction_preview_external_schema"].includes(String(error.code))) {
      return new ResolutionRefusal("configuration", "SDK semantic preview refuses non-regular tracker storage or external schema. Restore regular authoritative tracker files and supported schema configuration before retrying. Keep SDK links intact; older hosts may require a global pm-ado installation with its runtime outside this tracker.");
    }
    if (typeof error === "object" && error !== null && "code" in error &&
        ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(String(error.code))) {
      return new ResolutionRefusal("configuration", "Install pm-ado with pm install so the host links its SDK; standalone callers must inject their SDK into AdoResolutionService.");
    }
    if (error instanceof RevisionConflict) return new ResolutionRefusal("stale_remote", "Azure changed during PATCH. Generate a fresh plan; the revision assertion applied no fields.");
    return new ResolutionRefusal("apply_failed", "Inspect tracker health and Azure connectivity. Re-read both sides before retrying; an external write may have succeeded before a local failure.");
  }
}
/** A field decision chooses an observed value, never an unchecked replacement. */
export interface ResolutionChoice {
  /** Canonical pm field from the existing sync map. */
  field: string;
  /** Snapshot whose value wins on both sides. */
  take: "local" | "remote";
}
/** Compact field coordinates avoid copying titles, descriptions or identities into plans. */
export interface ResolutionField {
  /** Canonical field name. */
  field: string;
  /** Digest of the last shared value, or null when this key has no witnessed base. */
  base: string | null;
  /** Digest of the observed pm value. */
  local: string;
  /** Digest of the observed Azure value. */
  remote: string;
  /** Both writers changed this field since the base. */
  conflict: boolean;
}
/** Portable artifact; a core Plan item may store this JSON in its body. */
export interface ResolutionPlan {
  /** Versioned package decision contract, independent of core Plan storage. */
  schema: "pm-ado/resolution/2";
  /** New plans bind normalized semantic fields; absent on supported legacy version-2 artifacts. */
  normalization?: "pm-ado/fields/1";
  /** Opaque credential-keyed scope reference; configuration is never persisted. */
  scope: { ref: string };
  /** Exact local identity and canonical whole-document revision digest. */
  local: { id: string; revision: string; head?: NativeHead };
  /** Azure identity, revision and full REST snapshot digest. */
  remote: { id: number; revision: number; digest: string };
  /** Digests for every mapped scalar field; no implicit field winner. */
  fields: ResolutionField[];
  /** Normalized state-map digest prevents configuration changes reinterpreting decisions. */
  mapping: string;
  /** Exactly one choice per differing field; initially empty for agent review. */
  choices: ResolutionChoice[];
}
/** Successful application receipt, intentionally independent of private field values. */
export interface ResolutionReceipt {
  /** Successful commit or an already committed decision. */
  ok: true;
  /** Stable idempotency coordinate including the selected choices. */
  decision: string;
  /** True when the saved receipt already proves application. */
  replayed: boolean;
  /** Local item whose immutable history holds the decision. */
  pm_id: string;
}

/** Optional SDK progress observer, invoked only after the recovery intent is durable. */
export type ResolutionObserver = (event: {
  /** Durable preparation has completed or an existing intent was recovered. */
  phase: "prepared";
  /** Opaque decision identity; field contents are excluded. */
  decision: string;
}) => void | Promise<void>;

/** Durable forward-recovery intent owned by the target item's audited metadata/history. */
export interface ResolutionIntent {
  /** Canonical reviewed plan and choice identity. */
  plan_id: string;
  /** Original local revision before the prepare mutation. */
  local_revision: string;
  /** Content fingerprint excluding only the prepare timestamp and intent itself. */
  guard: string;
  /** Bound Azure identity and revision before PATCH. */
  remote_id: number;
  /** Azure revision asserted by the saved PATCH. */
  remote_revision: number;
  /** Full remote snapshot before the side effect. */
  remote_digest: string;
  /** Revision expected after one PATCH, or unchanged for a local-only decision. */
  expected_remote_revision: number;
  /** Exact REST JSON Patch, including /rev test and unique history marker. */
  patch: JsonPatchOperation[];
  /** Reviewed canonical outcome, retained only on the target item. */
  values: Values;
  /** Original remote field coordinates; older pending intents omit this witness and retain their exact wire validation. */
  remote_values?: Values;
  /** Existing per-key sync base; null preserves legacy absence. */
  base: Values | null;
}

/** Bind organization and project without storing either value or a dictionary-testable plain hash. */
export function resolutionScopeReference(config: AdoConfig, literal = false): string {
  return createHmac("sha256", config.token).update(JSON.stringify(literal ? [config.orgUrl, config.project] : [normalizeScopeValue(config.orgUrl, true), normalizeScopeValue(config.project)])).digest("hex");
}

/** Hash recursively sorted JSON so artifact property order has no semantics. */
export function resolutionDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : 1)) : entry)).digest("hex");
}

/** Name the organization behind either Azure host form, ignoring case; undefined when the stored value names none. */
function azureOrganization(value: unknown): string | undefined {
  const url = normalizeScopeValue(String(value ?? ""), true).toLowerCase();
  if (!URL.canParse(url)) return undefined;
  return url.replace(/^https:\/\/([^./]+)\.visualstudio\.com(?:\/defaultcollection)?$/u, "https://dev.azure.com/$1");
}

/**
 * One Azure work item cannot be selected through two local identities. Work item IDs are unique per organization,
 * so a row stored for another organization is a different work item; a row without one stays ambiguous.
 */
export function hasUniqueAzureLink(items: readonly Sdk.ItemMetadata[], item: Sdk.ItemMetadata): boolean {
  const organization = azureOrganization(item.ado_org_url);
  return items.filter((row) => row.ado_id === item.ado_id &&
    [undefined, organization].includes(azureOrganization(row.ado_org_url))).length === 1;
}

/** Both the imported revision and any audited per-field agreements witness a minimum Azure revision. */
export function witnessedAzureRevision(item: Sdk.ItemMetadata): number {
  const base = readBase(item, { ...localValues(item, false), relations: [] }, false); // Revision-only inspection preserves legacy validation and injected SDK ownership.
  return Math.max(Number(item.ado_rev ?? 0), 0, ...Object.values(readBaseRevisions(base)));
}

/** Preserve a typed refusal in the host's structured JSON and TOON outputs. */
export function resolutionFailureReceipt<Code extends string>(refusal: { code: Code; remedy: string; exitCode: number }) {
  return { ok: false as const, code: refusal.code, remedy: refusal.remedy, exit_code: refusal.exitCode };
}

/** Load resolution primitives from package imports or caller-supplied anchors, never inferred launcher paths. */
export function loadResolutionSdk(anchors: readonly string[] = [import.meta.url]): typeof Sdk {
  for (const anchor of anchors) {
    try {
      const request = createRequire(anchor);
      return request(realpathSync(request.resolve("@unbrained/pm-cli/sdk"))) as typeof Sdk;
    } catch { /* Try the next explicitly supplied package anchor. */ }
  }
  throw new ResolutionRefusal("configuration", "Install pm-ado with pm install so the host links its SDK, or supply the installed SDK explicitly to AdoResolutionService.");
}

/** Refuse malformed portable input before opening a mutation or contacting Azure. */
export function validateResolutionPlan(input: unknown): asserts input is ResolutionPlan {
  if (typeof input !== "object" || input === null) throw new ResolutionRefusal("invalid_plan", "Generate a new plan with ado resolve-plan.");
  const p = input as Partial<ResolutionPlan>;
  const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  if (p.schema !== "pm-ado/resolution/2" || p.normalization !== undefined && p.normalization !== "pm-ado/fields/1" || !hash(p.scope?.ref) || Object.keys(p.scope!).length !== 1 ||
      typeof p.local?.id !== "string" || !hash(p.local.revision) || !Number.isSafeInteger(p.remote?.id) || Number(p.remote?.id) < 1 ||
      p.local.head !== undefined && !isNativeHead(p.local.head) ||
      !Number.isSafeInteger(p.remote?.revision) || Number(p.remote?.revision) < 1 || !hash(p.remote?.digest) || !hash(p.mapping) ||
      !Array.isArray(p.fields) || p.fields.length !== Object.keys(ADO_FIELD_MAP).length ||
      p.fields.some((f) => typeof f !== "object" || f === null || !Object.hasOwn(ADO_FIELD_MAP, f.field) || !hash(f.local) || !hash(f.remote) ||
        !(f.base === null || hash(f.base)) || typeof f.conflict !== "boolean") || new Set(p.fields.map((f) => f.field)).size !== p.fields.length) {
    throw new ResolutionRefusal("invalid_plan", "Generate a complete version 2 plan; do not edit its snapshot coordinates.");
  }
  const required = p.fields.filter((f) => f.local !== f.remote).map((f) => f.field);
  if (!Array.isArray(p.choices) || p.choices.length !== required.length || new Set(p.choices.map((c) => c?.field)).size !== p.choices.length ||
      p.choices.some((c) => typeof c !== "object" || c === null || !required.includes(c.field) || !["local", "remote"].includes(c.take))) {
    throw new ResolutionRefusal("invalid_choices", "Choose local or remote exactly once for every differing field; remove unknown, duplicate and redundant choices.");
  }
}

/** Configured state interpretation bound into every portable plan. */
export interface ResolutionMaps {
  /** Azure-to-pm lifecycle states. */
  imports: Readonly<Record<string, string>>;
  /** pm-to-Azure lifecycle states. */
  exports: Readonly<Record<string, string>>;
}

/** Build digests from the same field projections and three-way base used by sync. */
export function resolutionFields(item: Sdk.ItemMetadata, remote: AdoWorkItem, maps: ResolutionMaps, normalization?: ValueNormalization | false): ResolutionField[] {
  const local = localValues(item, normalization);
  const base = readBase(item, { ...remoteValues(remote, maps.imports, normalization), relations: [] }, normalization);
  const incoming = remoteScalarValues(remote, base, maps.imports, maps.exports, normalization);
  return Object.keys(ADO_FIELD_MAP).map((field) => ({ field, base: base === undefined || !Object.hasOwn(base, field) ? null : resolutionDigest(base[field]),
    local: resolutionDigest(local[field]), remote: resolutionDigest(incoming[field]),
    conflict: threeWayFieldConflict(local[field], incoming[field], base?.[field]) }));
}


/** Revision-bound decisions use core reads, Plan storage and audited item mutation, never git. */
export class AdoResolutionService {
  private readonly pmRoot: string;
  private readonly author: string;
  private readonly pm: Sdk.PmClient;
  private readonly client: AdoClient;
  private readonly config: AdoConfig;
  private readonly sdk: typeof Sdk;
  private readonly observer: ResolutionObserver | undefined;
  /** Bind the tracker and REST client; omitted SDK preserves the legacy package-import default. */
  constructor(pmRoot: string, author: string, pm: Sdk.PmClient,
    client: AdoClient, config: AdoConfig, sdk = loadResolutionSdk(), observer?: ResolutionObserver) {
    this.pmRoot = pmRoot; this.author = author; this.pm = pm;
    this.client = client; this.config = config; this.sdk = sdk; this.observer = observer;
  }

  /** Load authoritative item bytes with the same SDK normalization used by the mutation lock. */
  private async document(id: string, beforeRead?: (id: string) => Promise<void>) {
    const { settings, located } = await locateNativeItem(this.sdk, this.pmRoot, id);
    if (located === null) throw new ResolutionRefusal("scope", "Select an existing linked pm item and generate a fresh plan.");
    await beforeRead?.(located.id);
    const { document } = await this.sdk.readLocatedItem(located, { schema: settings.schema });
    return document;
  }

  /** Check identity and scope on every read, including when applying a portable artifact. */
  private scope(item: Sdk.ItemMetadata, remote: AdoWorkItem): void {
    if (!sameScope(item, this.config, "refuse") || item.ado_id !== remote.id ||
        !Number.isSafeInteger(remote.rev) || remote.rev < 1) {
      throw new ResolutionRefusal("scope", "Use the original organization, project and linked identities; import first if provenance is missing.");
    }
    if (remote.rev < witnessedAzureRevision(item)) throw new ResolutionRefusal("stale_remote", "Azure returned an older revision than witnessed agreement; re-read the current work item.");
  }

  /** Require one hydrated REST work item rather than accepting an omitted batch row. */
  private async remote(id: number): Promise<AdoWorkItem> {
    const rows = await this.client.getWorkItems([id]);
    const remote = rows[0];
    if (rows.length !== 1 || remote.id !== id || typeof remote.fields !== "object" || remote.fields === null || Array.isArray(remote.fields)) {
      throw new ResolutionRefusal("stale_remote", "Azure omitted or changed the linked work item. Re-read its identity before planning.");
    }
    return remote;
  }

  /** Read normalized configured maps once per operation and bind their interpretation to the plan. */
  private maps(normalization?: ValueNormalization) {
    return { imports: stateMap(process.env.ADO_STATUS_MAP, IMPORT_STATE_MAP), exports: stateMap(process.env.ADO_EXPORT_STATE_MAP, STATE_MAP, normalization) };
  }

  /** Preview one linked item's scalar decisions with no tracker or REST writes. */
  async plan(id: string): Promise<ResolutionPlan> {
    try {
      const { items } = await this.pm.listAllComplete();
      let inspectedHead: NativeHead | undefined;
      const document = await this.document(id, async (canonicalId) => { inspectedHead = await nativeHead(this.sdk, this.pmRoot, canonicalId); });
      const item = document.metadata;
      if (!hasUniqueAzureLink(items, item) || !Number.isSafeInteger(item.ado_id) || Number(item.ado_id) < 1) {
        throw new ResolutionRefusal("scope", "Import and establish one unique local link for this Azure work item before planning.");
      }
      const remote = await this.remote(Number(item.ado_id));
      this.scope(item, remote);
      const settings = await this.sdk.readSettings(this.pmRoot), normalization = this.normalization(settings), maps = this.maps(normalization);
      return { normalization: "pm-ado/fields/1", schema: "pm-ado/resolution/2", scope: { ref: resolutionScopeReference(this.config) },
        local: { id: item.id, revision: resolutionDigest(document), head: inspectedHead },
        remote: { id: remote.id, revision: remote.rev, digest: resolutionDigest(remote) },
        fields: resolutionFields(item, remote, maps, normalization), mapping: resolutionDigest(normalizeStateMaps(maps, normalization)), choices: [] };
    } catch (error) { throw ResolutionRefusal.from(error); }
  }

  /** Fingerprint content independently of the prepare write's timestamp and recovery field. */
  private guard(document: Sdk.ItemDocument): string {
    const snapshot = structuredClone(document);
    delete snapshot.metadata.ado_resolution_intent;
    snapshot.metadata.updated_at = "";
    return resolutionDigest(snapshot);
  }

  /** Recognize durable settlement using the same immutable receipt used by normal replay. */
  private async settled(item: Sdk.ItemMetadata, decision: string): Promise<boolean> {
    return item.ado_resolution_receipt === decision ||
      (await this.sdk.readHistorySnapshot(this.sdk.getHistoryPath(this.pmRoot, item.id), item.id)).entries.some((entry) => entry.context?.ado_resolution === decision);
  }

  /** Name the exact recovery coordinate without disclosing configuration or field contents. */
  private partial(decision: string, expected: number | null): ResolutionRefusal {
    return new ResolutionRefusal("ado_partial_apply", `Intent ${decision} ${expected === null ? "has unreadable revision coordinates" : `expects Azure revision ${expected}`}. Restore tracker write access or lease ownership, then rerun ado resolve-apply with the SAME --plan or --artifact. If either side changed after prepare, preserve the intent and reconcile the recorded PATCH and item history manually; do not apply a new plan or repeat the PATCH blindly.`);
  }

  /** Rebuild the exact guarded wire document from reviewed values, including an ownership marker. */
  private patch(plan: ResolutionPlan, values: Values, maps: ResolutionMaps, decision: string, normalization: ValueNormalization, remote?: Values): JsonPatchOperation[] {
    const canonical = normalizeFieldValues(values, normalization), incoming = remote === undefined ? undefined : normalizeFieldValues(remote, normalization);
    const exports = plan.fields.filter((field) => incoming === undefined ? resolutionDigest(values[field.field]) !== field.remote :
      resolutionDigest(canonical[field.field]) !== resolutionDigest(incoming[field.field])).map((field) => field.field).sort();
    return exports.length === 0 ? [] : buildUpdatePatch(plan.remote.revision,
      { ...azureFields(incoming === undefined ? values : canonical, exports, maps.exports, incoming === undefined ? false : normalization), "System.History": `pm-ado resolution ${decision}` }, [], "add");
  }

  /** Reject corrupted or substituted recovery data before using its stored PATCH. */
  private intent(raw: unknown, plan: ResolutionPlan, decision: string, maps: ResolutionMaps, normalization: ValueNormalization): ResolutionIntent {
    let recoveryId = decision;
    let expected: number | null = null;
    try {
      const intent = JSON.parse(String(raw)) as ResolutionIntent;
      if (typeof intent?.plan_id === "string" && /^[a-f0-9]{64}$/u.test(intent.plan_id)) recoveryId = intent.plan_id;
      if (Number.isSafeInteger(intent?.expected_remote_revision) && intent.expected_remote_revision > 0) expected = intent.expected_remote_revision;
      if (intent === null || intent.plan_id !== decision || intent.local_revision !== plan.local.revision ||
          intent.remote_id !== plan.remote.id || intent.remote_revision !== plan.remote.revision ||
          intent.remote_digest !== plan.remote.digest || typeof intent.guard !== "string" ||
          typeof intent.values !== "object" || intent.values === null ||
          plan.fields.some((field) => resolutionDigest(intent.values[field.field]) !==
            (plan.choices.find((choice) => choice.field === field.field)?.take === "local" ? field.local : field.remote)) ||
          plan.normalization !== undefined && intent.remote_values === undefined ||
          intent.remote_values !== undefined && (typeof intent.remote_values !== "object" || intent.remote_values === null ||
            plan.fields.some((field) => resolutionDigest(intent.remote_values![field.field]) !== field.remote)) ||
          resolutionDigest(intent.patch) !== resolutionDigest(this.patch(plan, intent.values, maps, decision, normalization, intent.remote_values)) ||
          intent.expected_remote_revision !== plan.remote.revision + (intent.patch.length === 0 ? 0 : 1)) {
        throw this.partial(recoveryId, expected);
      }
      return intent;
    } catch { throw this.partial(recoveryId, expected); }
  }

  /** Share the host SDK schema and prefix across all field projections, writes and read-backs. */
  private normalization(settings: Sdk.PmSettings): ValueNormalization { return { sdk: this.sdk, schema: settings.schema, idPrefix: settings.id_prefix }; }

  /** Audit intent before the remote side effect; ordinary stale plans still make no item writes. */
  private async prepare(plan: ResolutionPlan, decision: string, maps: ResolutionMaps, settings: Sdk.PmSettings): Promise<ResolutionIntent | null> {
    let prepared: ResolutionIntent | null = null;
    await this.sdk.mutateItemWithHistoryContext({ pmRoot: this.pmRoot, settings, id: plan.local.id, author: this.author,
      op: "update", skipNoop: true, message: `Prepare Azure resolution ${decision}`, historyContext: { ado_resolution_prepare: decision },
      mutate: async (document) => {
        const item = document.metadata;
        if (await this.settled(item, decision)) return { changedFields: [] };
        if (item.ado_resolution_intent !== undefined) {
          prepared = this.intent(item.ado_resolution_intent, plan, decision, maps, this.normalization(settings));
          return { changedFields: [] };
        }
        if (resolutionDigest(document) !== plan.local.revision) throw new ResolutionRefusal("stale_local", "A local writer changed the item. Generate a new plan and review its choices.");
        const currentHead = await nativeHead(this.sdk, this.pmRoot, item.id);
        if (plan.local.head !== undefined && resolutionDigest(currentHead) !== resolutionDigest(plan.local.head)) throw new NativeHistoryConflict();
        if (plan.local.head === undefined) {
          const history = (await this.sdk.readHistorySnapshot(this.sdk.getHistoryPath(this.pmRoot, item.id), item.id)).entries;
          const inspected = history.findIndex((_entry, index) => resolutionDigest(this.sdk.replayToItemDocument(this.sdk.replayHistoryToTarget(history, index))) === plan.local.revision);
          if (inspected !== history.length - 1) throw new NativeHistoryConflict();
        }
        const remote = await this.remote(plan.remote.id);
        this.scope(item, remote);
        if (remote.rev !== plan.remote.revision || resolutionDigest(remote) !== plan.remote.digest) {
          throw new ResolutionRefusal("stale_remote", "An Azure writer changed the item. Generate a new plan and review its choices.");
        }
        if (resolutionDigest(resolutionFields(item, remote, maps, plan.normalization === undefined ? false : this.normalization(settings)).sort((a, b) => a.field.localeCompare(b.field))) !== resolutionDigest(plan.fields)) {
          throw new ResolutionRefusal("invalid_plan", "Snapshot field digests were edited; generate a fresh plan.");
        }
        const normalization = this.normalization(settings), coordinates = plan.normalization === undefined ? false : normalization;
        const local = localValues(item, coordinates);
        const base = readBase(item, { ...remoteValues(remote, maps.imports, coordinates), relations: [] }, coordinates);
        const incoming = remoteScalarValues(remote, base, maps.imports, maps.exports, coordinates);
        const values = { ...incoming };
        for (const choice of plan.choices) if (choice.take === "local") values[choice.field] = local[choice.field];
        const canonical = normalizeFieldValues(values, normalization), nativeStatus = normalizeStatusValue(String(values.status), normalization);
        await this.sdk.previewItemMutations({ pmRoot: this.pmRoot, transactionId: `ado-${decision}`, author: this.author,
          mutations: [{ op: "update", id: item.id, options: { title: String(canonical.title), description: String(canonical.description),
            ...(nativeStatus === item.status ? {} : { status: nativeStatus, closeReason: "Azure conflict resolution" }),
            priority: Number(canonical.priority), tags: JSON.stringify(canonical.tags),
            ...(canonical.assignee === "" ? { unset: ["assignee"] } : { assignee: String(canonical.assignee) }) } }] });
        // Markerless legacy plans keep their raw-wire compatibility: the legacy patch path
        // compares reviewed values directly and a fresh intent omits the normalized witness.
        const witnessed = plan.normalization === undefined ? undefined : incoming;
        const patch = this.patch(plan, values, maps, decision, normalization, witnessed);
        prepared = { plan_id: decision, local_revision: plan.local.revision, guard: this.guard(document),
          remote_id: remote.id, remote_revision: remote.rev, remote_digest: plan.remote.digest,
          expected_remote_revision: remote.rev + (patch.length === 0 ? 0 : 1), patch, values,
          ...(witnessed === undefined ? {} : { remote_values: witnessed }), base: base ?? null };
        item.ado_resolution_intent = JSON.stringify(prepared);
        return { changedFields: ["ado_resolution_intent"] };
      } });
    return prepared;
  }

  /** Prove a prepared PATCH was applied, including its unique marker and complete mapped result. */
  private applied(intent: ResolutionIntent, remote: AdoWorkItem, maps: ResolutionMaps, normalization: ValueNormalization): boolean {
    if (remote.rev !== intent.expected_remote_revision) return false;
    if (intent.patch.length === 0) return resolutionDigest(remote) === intent.remote_digest;
    const values = remoteScalarValues(remote, intent.values, maps.imports, maps.exports, normalization);
    return String(remote.fields["System.History"]).includes(`pm-ado resolution ${intent.plan_id}`) && resolutionDigest(values) === resolutionDigest(normalizeFieldValues(intent.values, normalization));
  }

  /** Commit mapped values, lifecycle evidence and the settled receipt as one fenced SDK mutation. */
  private async settle(plan: ResolutionPlan, decision: string, intent: ResolutionIntent, maps: ResolutionMaps, settings: Sdk.PmSettings): Promise<{ replayed: boolean; version: string }> {
    let replayed = false;
    const settled = await this.sdk.mutateItemWithHistoryContext({ pmRoot: this.pmRoot, settings, id: plan.local.id, author: this.author,
      op: "update", skipNoop: true, message: `Settle Azure resolution ${decision}`, historyContext: { ado_resolution: decision },
      mutate: async (document) => {
        const item = document.metadata;
        if (await this.settled(item, decision)) { replayed = true; return { changedFields: [] }; }
        const history = await this.sdk.readHistorySnapshot(this.sdk.getHistoryPath(this.pmRoot, item.id), item.id);
        if (item.ado_resolution_intent !== JSON.stringify(intent) || this.guard(document) !== intent.guard ||
            history.entries.at(-1)?.context?.ado_resolution_prepare !== decision) throw this.partial(decision, intent.expected_remote_revision);
        let remote = await this.remote(intent.remote_id);
        this.scope(item, remote);
        if (!this.applied(intent, remote, maps, this.normalization(settings))) {
          if (remote.rev !== intent.remote_revision || resolutionDigest(remote) !== intent.remote_digest) throw this.partial(decision, intent.expected_remote_revision);
          // The exact wire body is already durable in the item's prepare history.
          await this.client.request("PATCH", `/_apis/wit/workitems/${intent.remote_id}?api-version=7.1&$expand=relations`, intent.patch, PATCH_MEDIA_TYPE);
          remote = await this.remote(intent.remote_id);
          if (!this.applied(intent, remote, maps, this.normalization(settings))) throw this.partial(decision, intent.expected_remote_revision);
        }
        const previousStatus = normalizeStatusValue(item.status, this.normalization(settings));
        const values = normalizeFieldValues(intent.values, this.normalization(settings));
        for (const key of Object.keys(ADO_FIELD_MAP)) item[key] = values[key];
        item.status = normalizeStatusValue(String(values.status), this.normalization(settings));
        if (values.assignee === "") delete item.assignee;
        const statuses = this.sdk.resolveRuntimeStatusRegistry(settings.schema);
        const lifecycleFields: string[] = [];
        if (item.status !== previousStatus) {
          if (item.status === statuses.close_status) {
            item.closed_at = this.sdk.nowIso(); item.completed_at = item.closed_at; item.close_reason = "Azure conflict resolution";
            lifecycleFields.push("closed_at", "completed_at", "close_reason");
          } else if (!this.sdk.isTerminalStatus(item.status, statuses) && this.sdk.isTerminalStatus(previousStatus, statuses)) {
            for (const key of ["closed_at", "completed_at", "close_reason", "resolution", "expected_result", "actual_result", "fixed_version"]) {
              delete item[key]; lifecycleFields.push(key);
            }
          }
        }
        item.ado_resolution_receipt = decision;
        delete item.ado_resolution_intent;
        return { changedFields: [...lifecycleFields, ...Object.keys(ADO_FIELD_MAP), "ado_resolution_receipt", "ado_resolution_intent"] };
      } });
    return { replayed, version: settled.item.updated_at };
  }

  /** Prepare durably, then resume or settle under core item leases without replaying a successful PATCH. */
  async apply(input: unknown): Promise<ResolutionReceipt> {
    let recovery: ResolutionIntent | null = null;
    try {
      validateResolutionPlan(input);
      const plan = structuredClone(input);
      plan.fields.sort((a, b) => a.field.localeCompare(b.field));
      plan.choices.sort((a, b) => a.field.localeCompare(b.field));
      const settings = await this.sdk.readSettings(this.pmRoot), normalization = this.normalization(settings),
        normalizedMaps = this.maps(normalization), maps = plan.normalization === undefined ? this.maps() : normalizedMaps;
      const inspected = (await this.document(plan.local.id)).metadata;
      if (plan.normalization !== undefined) plan.local.id = inspected.id;
      const decision = resolutionDigest(plan);
      if (plan.scope.ref !== resolutionScopeReference(this.config, plan.normalization === undefined) || plan.mapping !== resolutionDigest(plan.normalization === undefined ? maps : normalizeStateMaps(maps, normalization))) {
        throw new ResolutionRefusal("scope", "Restore the original local configuration and token, or regenerate the plan before any intent is prepared.");
      }
      const pending = inspected.ado_resolution_intent;
      let expectedVersion = inspected.updated_at;
      if (pending !== undefined) recovery = this.intent(pending, plan, decision, maps, normalization);
      const intent = await this.prepare(plan, decision, maps, settings);
      recovery = intent;
      let replayed = true;
      if (intent !== null) {
        try {
          await this.observer?.({ phase: "prepared", decision });
          const result = await this.settle(plan, decision, intent, normalizedMaps, settings);
          replayed = result.replayed; expectedVersion = result.version;
        }
        catch { throw this.partial(decision, intent.expected_remote_revision); }
      }
      let readback: Awaited<ReturnType<typeof readLocalAgreement>>;
      const nativeWrites = new NativeWriteFence(this.sdk, this.pmRoot, this.author);
      await nativeWrites.capture(inspected.id);
      const agreement = await advanceSyncBase({ expectedVersion, minimumRemoteRevision: intent?.expected_remote_revision ?? plan.remote.revision,
        readLocal: async () => { readback = await readLocalAgreement(this.pm, inspected.id, this.config, expectedVersion, normalization); return readback; },
        readRemote: async (local) => {
          const remote = await this.remote(plan.remote.id);
          this.scope(readback.item, remote);
          return { revision: remote.rev, values: remoteAgreement(remote, local.values, this.config, readback.identities, normalizedMaps.imports, normalizedMaps.exports, normalization) };
        },
        publish: async (base, revision, version) => {
          try {
            await nativeWrites.assertCurrent(inspected.id);
            const { field, unset } = agreementMutation(readback.item, base, revision);
            if (field.length || unset !== undefined) await nativeWrites.update(plan.local.id, { field, unset, message: "Azure read-back agreement" },
              `ado-agreement-${this.sdk.deriveMutationTransactionId(JSON.stringify([plan.local.id, version, field]))}`);
          } catch (error) {
            const serializedBase = JSON.stringify(base);
            if (matchesAgreementConflict(error, serializedBase)) {
              // update() can report only the fields it would write. Verify the complete fence delta.
              const fullConflict = await nativeWrites.assertCurrent(inspected.id).catch((current: unknown) => current);
              if (matchesAgreementConflict(fullConflict, serializedBase)) {
                throw new ResolutionRefusal("ado_partial_apply", `A peer recorded matching Azure agreement for decision ${decision}. Rerun ado resolve-apply with the SAME --plan or --artifact to verify settlement; do not repeat the PATCH manually.`);
              }
            }
            throw error;
          }
        } });
      if (agreement.differences.length) throw this.partial(decision, agreement.remote.revision);
      return { ok: true, decision, replayed, pm_id: plan.local.id };
    } catch (error) {
      if (error instanceof NativeHistoryConflict) throw ResolutionRefusal.from(error);
      if (recovery !== null && !(error instanceof ResolutionRefusal)) throw this.partial(recovery.plan_id, recovery.expected_remote_revision);
      throw ResolutionRefusal.from(error);
    }
  }
}

/** CLI bridge with host-owned compact TOON/JSON rendering and core Plan persistence. */
export async function runResolutionCommand(ctx: CommandHandlerContext, mode: "plan" | "apply") {
  try {
    const config = readConfig(process.env);
    if (config === undefined || ctx.sdk === undefined) throw new ResolutionRefusal("configuration", "Set ADO_ORG_URL, ADO_PROJECT and ADO_TOKEN; run with pm CLI 2026.10.23 or newer.");
    const client = ctx.sdk.client;
    /** Acquire low-level primitives only after the command selection is valid. */
    const service = async () => {
      const sdk = loadResolutionSdk();
      const settings = await sdk.readSettings(ctx.pm_root);
      const author = sdk.selectImportAuthor(ctx.global.author, settings.author_default);
      return new AdoResolutionService(ctx.pm_root, author, client, new AdoClient(config, transport), config, sdk);
    };
    if (mode === "plan") {
      if (typeof ctx.options.item !== "string") throw new ResolutionRefusal("configuration", "Supply --item with one linked pm item ID.");
      const plan = await (await service()).plan(ctx.options.item);
      if (ctx.options.save === true) {
        const saved = await ctx.sdk.client.planCreate({ title: "Azure field conflict decisions", body: JSON.stringify(plan) });
        return { ok: true, plan_id: saved.plan.id, plan };
      }
      return { ok: true, plan };
    }
    if ((typeof ctx.options.plan === "string") === (typeof ctx.options.artifact === "string")) {
      throw new ResolutionRefusal("configuration", "Supply exactly one of --plan (core Plan ID) or --artifact (portable JSON file).");
    }
    const raw = typeof ctx.options.plan === "string" ? (await ctx.sdk.client.get(ctx.options.plan, { depth: "full" })).item.body
      : await readFile(String(ctx.options.artifact), "utf8");
    let plan: unknown;
    try { plan = JSON.parse(String(raw)); } catch { throw new ResolutionRefusal("invalid_plan", "Use a core Plan body or JSON artifact produced by ado resolve-plan."); }
    return await (await service()).apply(plan);
  } catch (error) {
    const refusal = ResolutionRefusal.from(error);
    return resolutionFailureReceipt(refusal);
  }
}
