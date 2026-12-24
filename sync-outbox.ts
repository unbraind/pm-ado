/** Durable package intents for revision-checked Azure effects and recoverable creation. */
import { mkdir, readFile, chmod, readdir, lstat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ItemMetadata, LockLease, PmSettings } from "@unbrained/pm-cli/sdk";
import { ADO_FIELD_MAP, localValues, readBase, type Values } from "./sync.ts";
import { baseFields, readBaseRevisions } from "./agreement.ts";
import { loadResolutionSdk, resolutionDigest } from "./resolution.ts";
import { AdoClient, AdoHttpError, buildUpdatePatch, CommandError, EXIT_CODE, RevisionConflict, type AdoConfig, type AdoWorkItem, type JsonPatchOperation } from "./index.ts";

/** Observable SDK/REST boundaries; observers never provide or replace storage or transport. */
export interface SyncBoundary {
  /** Operation domain whose durable boundary was reached. */
  boundary: "remote" | "local" | "intent";
  /** Immediately before or after the operation. */
  phase: "before" | "after";
  /** Safe operation name, excluding item contents and credentials. */
  operation: string;
  /** Local identity when already allocated. */
  item?: string;
}
/** Optional boundary observer for diagnostics and real process-crash acceptance. */
export type SyncObserver = (event: SyncBoundary) => void | Promise<void>;

/** Durable knowledge about one original Azure plan, including definitive refusal. */
export type OutboxState = "prepared" | "dispatched" | "observed" | "rejected";
/** Every input affecting durable operation knowledge, including a corrected retry. */
export type OutboxEvent = "dispatch" | "success" | "rejection" | "ambiguity" | "retry";
/** Total transition table; successful proof is never downgraded by a later failure. */
export const OUTBOX_TRANSITIONS: Readonly<Record<OutboxState, Readonly<Record<OutboxEvent, OutboxState>>>> = {
  prepared: { dispatch: "dispatched", success: "observed", rejection: "rejected", ambiguity: "dispatched", retry: "prepared" },
  dispatched: { dispatch: "dispatched", success: "observed", rejection: "rejected", ambiguity: "dispatched", retry: "dispatched" },
  observed: { dispatch: "observed", success: "observed", rejection: "observed", ambiguity: "observed", retry: "observed" },
  rejected: { dispatch: "dispatched", success: "observed", rejection: "rejected", ambiguity: "dispatched", retry: "prepared" },
};

/** Distinguish a proven atomic refusal from an unknown external outcome. */
export function classifyOutboxFailure(error: unknown): "rejection" | "ambiguity" {
  return error instanceof RevisionConflict || error instanceof AdoHttpError && error.status >= 400 && error.status < 500 && error.status !== 408
    ? "rejection" : "ambiguity";
}

/** Private journal record, retained across commands and local revision conflicts. */
interface Intent {
  /** Versioned package outbox contract. */
  schema: "pm-ado/outbox/1";
  /** Scope digest prevents cross-project recovery. */
  scope: string;
  /** Local identity owning this side effect. */
  item: string;
  /** Non-idempotent create or revision-conditional PATCH. */
  operation: "create" | "patch";
  /** Local identity, operation and canonical original plan digest. */
  key: string;
  /** Original work item type, empty for PATCH. */
  type: string;
  /** Original scalar request, never replaced by a retry's edited local values. */
  fields: Record<string, unknown>;
  /** Original canonical local values, retained for three-way recovery before linking. */
  base: Values | null;
  /** Original relation request, protected by the remote revision assertion. */
  relations: JsonPatchOperation[];
  /** Zero until Azure assigns an identity. */
  remote: number;
  /** Zero for creation, otherwise the asserted revision. */
  revision: number;
  /** Dispatch is durable before POST; ambiguous outcomes never authorize another POST. */
  state: OutboxState;
  /** Exact response for replay, using proven history when the immediate response was lost. */
  response?: AdoWorkItem;
  /** Archival acceptance proof when the replay snapshot does not contain the operation marker. */
  proof?: AdoWorkItem;
}

/** Active intent and optional historical proof independently read from Azure. */
interface TrackedPatch {
  intent: Intent;
  accepted?: AdoWorkItem;
  /** Records found during planning share the command's migration allowance. */
  legacy: boolean;
}

const MIGRATION_MAX_RECORDS = 32;
const MIGRATION_BUDGET_MS = 750;
const MIGRATION_PROOF_BUDGET_MS = 150;

/** A revision only witnesses a key when its value is also present in the durable base. */
function patchWitnesses(base: Values | undefined): ReadonlyMap<string, number> {
  const fields = new Set(baseFields(base));
  return new Map(Object.entries(readBaseRevisions(base)).filter(([key]) => fields.has(key)));
}

/** Require a newer witness for each written scalar and for the complete patched relation set. */
function allWrittenKeysWitnessed(intent: Intent, witnesses: ReadonlyMap<string, number>): boolean {
  const fields = Object.keys(intent.fields);
  const relations = intent.relations.length > 0;
  const mappings = Object.entries(ADO_FIELD_MAP);
  return (fields.length > 0 || relations) && fields.every((reference) => {
    const key = mappings.find(([, azure]) => azure === reference)?.[0];
    return key !== undefined && (witnesses.get(key) ?? 0) > intent.revision;
  }) && (!relations || (witnesses.get("relations") ?? 0) > intent.revision);
}

/** Creation ownership and its initial accepted snapshot survive delayed local publication. */
export interface CreatedRemote {
  /** Current scoped Azure object. */
  remote: AdoWorkItem;
  /** True when the durable creation predates this attempt. */
  recovered: boolean;
  /** Original canonical local values, before any external side effect. */
  base: Values | null;
  /** Azure's accepted creation snapshot, including server defaults. */
  accepted: AdoWorkItem;
}

/** Recognize only the reserved complete marker, preserving ordinary user tags. */
export function isProtocolTag(tag: string): boolean {
  return /^pm-ado-idempotency-[a-f0-9]{64}$/u.test(tag.trim().toLowerCase());
}

/** Resolve the private active journal, excluding settled archives. */
function journalPath(pmRoot: string): string { return join(pmRoot, "transactions/pm-ado-sync"); }

/** A symlinked or special stand-in cannot provide private intent evidence. */
async function certifyJournalDirectory(directory: string): Promise<void> {
  if (!(await lstat(directory)).isDirectory()) throw new CommandError("Azure sync journal directory must be a real private directory; inspect transactions/pm-ado-sync before retrying", EXIT_CODE.conflict);
}

/** Reject non-regular journal paths so a symlink cannot redirect private intent contents. */
async function certifyJournalFile(path: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try { stats = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!stats.isFile()) throw new CommandError(`Azure sync journal entry must be a regular file: ${basename(path)}`, EXIT_CODE.conflict);
}

/** Read an exact journal entry, allowing a missing name after a concurrent archive. */
async function readIntent(path: string): Promise<Intent | undefined> {
  try {
    await certifyJournalFile(path);
    return JSON.parse(await readFile(path, "utf8")) as Intent;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}


/** Refuse altered scope, ownership or plan bytes before consulting remote identities. */
function validateIntent(intent: Intent, item: string, operation: Intent["operation"], expectedScope: string): void {
  const { schema, scope, key, state, response: _response, proof: _proof, ...plan } = intent;
  if (schema !== "pm-ado/outbox/1" || scope !== expectedScope || plan.item !== item || plan.operation !== operation ||
      key !== `${plan.item}:${plan.operation}:${resolutionDigest([scope, plan])}` ||
      !["prepared", "dispatched", "observed", "rejected"].includes(state)) {
    throw new CommandError("Azure outbox intent is invalid; preserve it and inspect recovery before retrying", EXIT_CODE.conflict);
  }
}


/** Local creation publication determines whether sync checks the recorded owner. */
function needsCreationRecovery(item: ItemMetadata): boolean {
  return item.ado_id === undefined || item.ado_sync_base === undefined || item.ado_rev === undefined;
}

/** Recovery tracks PATCHes at the same linked identity after Azure advances. */
function matchesAdvancedPatch(intent: Intent, local: ItemMetadata, current: AdoWorkItem | undefined): boolean {
  return current !== undefined && local.ado_id === intent.remote && !(current.rev <= intent.revision);
}

/** Both recovery and settlement require a potentially accepted dispatch. */
function hasPatchOutcome(intent: Intent): boolean {
  return intent.state === "observed" || intent.state === "dispatched";
}

/** Identify PATCHes to validate and consider for historical proof. */
function canRecoverPatch(intent: Intent, local: ItemMetadata): intent is Intent & { base: Values } {
  const fenced = local.ado_rev !== undefined && (!Number.isSafeInteger(local.ado_rev) || Number(local.ado_rev) > intent.revision);
  return !fenced && intent.base !== null && intent.state !== "prepared" && intent.state !== "rejected";
}

/** Preserve the writer's witness checks when inspecting a legacy active record. */
function readPatchWitnesses(item: ItemMetadata): ReadonlyMap<string, number> {
  return patchWitnesses(readBase(item, { ...localValues(item, false), relations: [] }, false));
}

/** Settlement considers only recoverable states whose effects have durable field witnesses. */
function canSettlePatch(intent: Intent, remote: number, witnesses: ReadonlyMap<string, number>): boolean {
  return intent.remote === remote && hasPatchOutcome(intent) && allWrittenKeysWitnessed(intent, witnesses);
}

/** Unreadable field evidence cannot rule a recorded PATCH out, and must not fail the report for other items. */
function maySettlePatch(intent: Intent, item: ItemMetadata): boolean {
  let witnesses: ReadonlyMap<string, number>;
  try { witnesses = readPatchWitnesses(item); }
  catch { return true; }
  return canSettlePatch(intent, intent.remote, witnesses);
}

/**
 * Inspect scoped active intents without leases, chmod, remote proof reads or settlement.
 * `strays` holds recorded Azure IDs created for a pm item that now links elsewhere, while no pm item in `linked` owns them.
 * The caller checks that they still exist.
 */
export async function inspectSyncOutbox(pmRoot: string, config: AdoConfig, items: readonly ItemMetadata[],
  remotes: ReadonlyMap<number, AdoWorkItem>, linked: ReadonlySet<number>) {
  const directory = journalPath(pmRoot);
  const scope = resolutionDigest([config.orgUrl, config.project]);
  const pending = new Map<string, string[]>();
  const strays = new Map<string, number>();
  try { await certifyJournalDirectory(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { pending, strays }; throw error; }
  const names = await readdir(directory);
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const intent = await readIntent(join(directory, name));
    if (!intent || typeof intent.scope !== "string" || !/^[a-f0-9]{64}$/u.test(intent.scope)) {
      throw new CommandError("Azure outbox changed or has unverified scope; reread recovery evidence", EXIT_CODE.conflict);
    }
    if (intent.scope !== scope) continue;
    validateIntent(intent, intent.item, intent.operation, scope);
    const item = byId.get(intent.item);
    if (item === undefined) continue;
    if (intent.operation === "create") {
      if (!needsCreationRecovery(item)) {
        if (intent.response === undefined || linked.has(intent.response.id)) continue;
        strays.set(item.id, intent.response.id);
        continue;
      }
    } else {
      if (!matchesAdvancedPatch(intent, item, remotes.get(intent.remote)) || !hasPatchOutcome(intent)) continue;
      if (!canRecoverPatch(intent, item) && !maySettlePatch(intent, item)) continue;
    }
    pending.set(item.id, [...(pending.get(item.id) ?? []), resolutionDigest(intent)]);
  }
  return { pending, strays };
}

/** Serialize shared-tracker effects with SDK leases and atomically persisted private intents. */
export class SyncOutbox {
  private readonly sdk: ReturnType<typeof loadResolutionSdk>;
  private readonly scope: string;
  private readonly pmRoot: string;
  private readonly author: string;
  private readonly client: AdoClient;
  private readonly observer: SyncObserver | undefined;
  private readonly dryRun: boolean;
  private readonly patches = new Map<string, Map<string, TrackedPatch>>();
  private migrationAttempts = 0;
  private migrationElapsed = 0;
  private migrationProofElapsed = 0;
  /** Bind the existing real Azure client and tracker to one attributable caller. */
  constructor(pmRoot: string, author: string, config: AdoConfig, client: AdoClient, observer?: SyncObserver, sdk: ReturnType<typeof loadResolutionSdk> = loadResolutionSdk(), dryRun = false) {
    this.sdk = sdk;
    this.pmRoot = pmRoot; this.author = author; this.client = client; this.observer = observer;
    this.scope = resolutionDigest([config.orgUrl, config.project]);
    this.project = config.project;
    this.dryRun = dryRun;
  }
  private readonly project: string;

  /** Derive the stable creation marker without exposing local identity in Azure tags. */
  private marker(intent: Intent): string { return `pm-ado-idempotency-${resolutionDigest([this.scope, intent.key])}`; }

  /** Persist through the SDK's atomic file writer, with private file permissions. */
  private async save(path: string, intent: Intent, lease: LockLease): Promise<void> {
    await this.observer?.({ boundary: "intent", phase: "before", operation: intent.state, item: intent.item });
    await lease.fence(async () => {
      await this.journalDirectory();
      await certifyJournalFile(path);
      await this.sdk.writeFileAtomic(path, JSON.stringify(intent));
      await chmod(path, 0o600);
    });
    await this.observer?.({ boundary: "intent", phase: "after", operation: intent.state, item: intent.item });
  }

  /** Certify the private journal directory and harden permissions only during applying commands. */
  private async journalDirectory(create = false, archive = false): Promise<string> {
    const directory = archive ? join(await this.journalDirectory(), "settled-patches") : journalPath(this.pmRoot);
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    await certifyJournalDirectory(directory);
    if (!this.dryRun) await chmod(directory, 0o700);
    return directory;
  }

  /** Read settled evidence by identity without enumerating the archive. */
  private async archivedIntent(name: string): Promise<Intent | undefined> {
    try {
      return await readIntent(join(await this.journalDirectory(false, true), `${name}.json`));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }

  /** A listed active intent can only disappear once its replacement has been published. */
  private async requireMovedPatch(name: string): Promise<Intent> {
    const archived = await this.archivedIntent(name);
    if (archived === undefined) throw new CommandError("Azure outbox entry disappeared without an archive; inspect recovery before retrying", EXIT_CODE.conflict);
    return archived;
  }

  /** An archived name can only replay the proven accepted response for that exact original request. */
  private validateArchivedPatch(name: string, intent: Intent): void {
    validateIntent(intent, intent.item, "patch", this.scope);
    if (name !== this.patchName(intent) || intent.state !== "observed" || intent.response === undefined ||
        !this.acceptedPatch(intent, intent.proof ?? intent.response)) {
      throw new CommandError("Azure archived PATCH is invalid; preserve it and inspect recovery", EXIT_CODE.conflict);
    }
  }

  /** Derive the active and archived name of the same original conditional PATCH. */
  private patchName(intent: Intent): string { return resolutionDigest([intent.scope, intent.item, "patch", intent.key]); }

  /** Serialize active and archived names with the same lease used by dispatch. */
  private async intentLease(name: string, settings: PmSettings, legacy = false): Promise<LockLease> {
    return this.sdk.acquireLockLease(this.pmRoot, `ado-outbox-${name}`, settings.locks.ttl_seconds,
      this.author, false, settings.governance.force_required_for_stale_lock, legacy ? 0 : settings.locks.wait_ms,
      legacy ? { maxWaitMs: 0 } : undefined);
  }

  /** Keep selected PATCH records available for settlement after durable base publication. */
  private trackPatch(name: string, intent: Intent, legacy: boolean) {
    const byName = this.patches.get(intent.item) ?? new Map<string, TrackedPatch>();
    const tracked: TrackedPatch = { intent, legacy };
    byName.set(name, tracked);
    this.patches.set(intent.item, byName);
    return tracked;
  }

  /** Prove that a snapshot belongs to this exact revision-conditional request. */
  private acceptedPatch(intent: Intent, response: AdoWorkItem | undefined): response is AdoWorkItem {
    return response?.id === intent.remote && response.rev === intent.revision + 1 &&
      response.fields?.["System.History"] === `pm-ado operation ${intent.key}`;
  }

  /** Read the revision which can contain this request, including the accepted graph. */
  private async patchRevision(intent: Intent, signal?: AbortSignal): Promise<AdoWorkItem> {
    return await this.client.request("GET", `/_apis/wit/workitems/${intent.remote}/revisions/${intent.revision + 1}?api-version=7.1&$expand=relations`,
      undefined, undefined, signal) as AdoWorkItem;
  }

  /** Keep optional historical probes from exhausting the local archive allowance. */
  private async settlementProof({ intent, accepted, legacy }: TrackedPatch): Promise<AdoWorkItem | undefined> {
    if (accepted !== undefined) return accepted;
    const recorded = intent.proof ?? intent.response;
    if (this.acceptedPatch(intent, recorded)) return recorded;
    if (!legacy) return this.patchRevision(intent);
    const remaining = Math.min(MIGRATION_PROOF_BUDGET_MS - this.migrationProofElapsed, MIGRATION_BUDGET_MS - this.migrationElapsed);
    if (remaining <= 0) return undefined;
    const started = performance.now();
    const signal = AbortSignal.timeout(Math.ceil(remaining));
    try { return await this.patchRevision(intent, signal); }
    catch (error) {
      // The deadline can expire while a boundary observer fails independently.
      if (!signal.aborted || error !== signal.reason) throw error;
    } finally { this.migrationProofElapsed += performance.now() - started; }
    return undefined;
  }

  /** Archive only when every requested scalar and the complete patched relation set have durable witnesses. */
  async settlePatches(item: string, remote: number, base: Values | undefined, includeLegacy = true): Promise<void> {
    const patches = this.patches.get(item);
    if (!patches?.size) return;
    const witnesses = patchWitnesses(base);
    let settings: PmSettings | undefined;
    for (const [name, tracked] of patches) {
      const { intent, legacy } = tracked;
      if (legacy && (!includeLegacy || this.migrationAttempts >= MIGRATION_MAX_RECORDS || this.migrationElapsed >= MIGRATION_BUDGET_MS)) continue;
      const started = performance.now();
      try {
        if (!canSettlePatch(intent, remote, witnesses)) continue;
        validateIntent(intent, item, "patch", this.scope);
        if (name !== this.patchName(intent)) {
          throw new CommandError("Azure outbox PATCH has an invalid filename; preserve it and inspect recovery", EXIT_CODE.conflict);
        }
        const response = await this.settlementProof(tracked);
        if (!this.acceptedPatch(intent, response)) continue;
        settings ??= await this.sdk.readSettings(this.pmRoot);
        if (legacy) {
          if (this.migrationElapsed + performance.now() - started >= MIGRATION_BUDGET_MS) continue;
          this.migrationAttempts++;
        }
        await this.archivePatch(name, intent, response, settings, legacy);
        patches.delete(name);
      } catch (error) {
        if (!(legacy && error instanceof this.sdk.PmCliError && error.code === "lock_conflict")) throw error;
      } finally {
        if (legacy) this.migrationElapsed += performance.now() - started;
      }
    }
  }

  /** Publish the exact accepted snapshot before removing its active name; a retry can finish either step. */
  private async archivePatch(name: string, intent: Intent, accepted: AdoWorkItem, settings: PmSettings, legacy: boolean): Promise<void> {
    const { item } = intent;
    const lease = await this.intentLease(name, settings, legacy);
    try {
      const active = join(await this.journalDirectory(), `${name}.json`);
      const current = await readIntent(active);
      if (current === undefined) {
        this.validateArchivedPatch(name, await this.requireMovedPatch(name));
        return; // A peer already moved this exact name.
      }
      validateIntent(current, item, "patch", this.scope);
      if (current.key !== intent.key) throw new CommandError("Azure outbox PATCH changed before archival", EXIT_CODE.conflict);
      const destination = join(await this.journalDirectory(true, true), `${name}.json`);
      const archived = await readIntent(destination);
      if (archived !== undefined) this.validateArchivedPatch(name, archived);
      // Older versions could publish a different replay snapshot while the active copy still held the response.
      if (archived === undefined || current.response !== undefined && resolutionDigest(current.response) !== resolutionDigest(archived.response)) {
        const response = current.response ?? accepted;
        const proof = this.acceptedPatch(current, response) ? undefined : accepted;
        await this.observer?.({ boundary: "intent", phase: "before", operation: "archive-patch", item });
        await lease.fence(async () => {
          await this.journalDirectory(false, true);
          await certifyJournalFile(destination);
          await this.sdk.writeFileAtomic(destination, JSON.stringify({ ...current, state: "observed", response, proof }), { mode: 0o600 });
        });
        await this.observer?.({ boundary: "intent", phase: "after", operation: "archive-patch", item });
      }
      await this.observer?.({ boundary: "intent", phase: "before", operation: "remove-patch", item });
      await lease.fence(async () => unlink(active));
      await this.observer?.({ boundary: "intent", phase: "after", operation: "remove-patch", item });
    } finally { await lease.release(); }
  }

  /** Keep the first create plan stable across local edits, under a fenced SDK lease. */
  private async withIntent<T>(initial: Omit<Intent, "schema" | "scope" | "key" | "state" | "response" | "proof">,
    run: (intent: Intent, persist: () => Promise<void>, replan: () => Promise<void>, changed: boolean) => Promise<T>): Promise<T> {
    const key = `${initial.item}:${initial.operation}:${resolutionDigest([this.scope, initial])}`;
    const name = resolutionDigest([this.scope, initial.item, initial.operation, initial.operation === "create" ? "" : key]);
    const directory = await this.journalDirectory(true);
    const path = join(directory, `${name}.json`);
    const settings = await this.sdk.readSettings(this.pmRoot);
    const lease = await this.intentLease(name, settings);
    try {
      let intent = await readIntent(path);
      if (initial.operation === "patch" && intent?.response === undefined) {
        const archived = await this.archivedIntent(name);
        if (archived !== undefined) {
          this.validateArchivedPatch(name, archived);
          intent = archived;
        }
      }
      if (intent === undefined) {
        intent = { ...initial, schema: "pm-ado/outbox/1", scope: this.scope, key, state: "prepared" };
        await this.save(path, intent, lease);
      }
      validateIntent(intent, initial.item, initial.operation, this.scope);
      if (intent.operation === "patch") this.trackPatch(name, intent, false);
      const active = intent;
      const persist = () => this.save(path, active, lease);
      /** Only an undispatched or durably rejected plan may be replaced by corrected input. */
      const replan = async () => {
        Object.assign(active, initial, { key, state: OUTBOX_TRANSITIONS[active.state].retry });
        delete active.response;
        await persist();
      };
      return await run(intent, persist, replan, intent.key !== key);
    } finally { await lease.release(); }
  }

  /** Record successful effect proof, including a response recovered by marker lookup. */
  private async accept(intent: Intent, persist: () => Promise<void>, response: AdoWorkItem): Promise<AdoWorkItem> {
    intent.response = response;
    intent.state = OUTBOX_TRANSITIONS[intent.state].success;
    await persist();
    return response;
  }

  /** One outcome policy for every create/PATCH, with dispatch durable before effects. */
  private async execute(intent: Intent, persist: () => Promise<void>, request: () => Promise<AdoWorkItem>): Promise<AdoWorkItem> {
    intent.state = OUTBOX_TRANSITIONS[intent.state].dispatch;
    await persist();
    let response: AdoWorkItem;
    try { response = await request(); }
    catch (error) {
      intent.state = OUTBOX_TRANSITIONS[intent.state][classifyOutboxFailure(error)];
      await persist();
      throw error;
    }
    return this.accept(intent, persist, response);
  }

  /** Recover pending export owners before import/sync can allocate another local identity. */
  async owners(remotes: readonly AdoWorkItem[], locals: readonly ItemMetadata[]): Promise<Map<number, { item: string; creation: CreatedRemote }>> {
    const owners = new Map<number, { item: string; creation: CreatedRemote }>();
    for (const local of locals.filter(needsCreationRecovery)) {
      const name = resolutionDigest([this.scope, local.id, "create", ""]);
      let intent: Intent;
      try {
        const path = join(await this.journalDirectory(), `${name}.json`);
        await certifyJournalFile(path);
        intent = JSON.parse(await readFile(path, "utf8")) as Intent;
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      validateIntent(intent, local.id, "create", this.scope);
      const matches = remotes.filter((remote) => remote.id === intent.response?.id ||
        String(remote.fields["System.Tags"] ?? "").split(";").some((tag) => tag.trim() === this.marker(intent)));
      if (matches.length > 1 || matches.length === 1 && owners.has(matches[0]!.id)) {
        throw new CommandError("Azure outbox ownership is ambiguous; preserve both identities and inspect recovery", EXIT_CODE.conflict);
      }
      if (matches.length) owners.set(matches[0]!.id, { item: local.id, creation: await this.creation(intent, matches[0]!, true) });
    }
    return owners;
  }

  /** Recover actual creation defaults rather than treating an unfinished link as a legacy base. */
  private async creation(intent: Intent, remote: AdoWorkItem, recovered: boolean): Promise<CreatedRemote> {
    const accepted = intent.response ?? (remote.rev === 1 ? remote :
      await this.client.request("GET", `/_apis/wit/workitems/${remote.id}/revisions/1?api-version=7.1&$expand=relations`) as AdoWorkItem);
    if (accepted.id !== remote.id || accepted.rev !== 1 ||
        !String(accepted.fields["System.Tags"]).split(";").some((tag) => tag.trim() === this.marker(intent))) {
      throw new CommandError("Azure creation acceptance does not prove the scoped intent", EXIT_CODE.conflict);
    }
    return { remote, recovered, base: intent.base, accepted };
  }

  /** Reconcile a proven prior PATCH before treating its own effect as a competing writer. */
  async recoverEffects(remotes: readonly AdoWorkItem[], locals: readonly ItemMetadata[]): Promise<Map<string, { original: Values; accepted: AdoWorkItem; fields: Record<string, unknown>; relations: JsonPatchOperation[]; revision: number }[]>> {
    const recovered = new Map<string, { original: Values; accepted: AdoWorkItem; fields: Record<string, unknown>; relations: JsonPatchOperation[]; revision: number }[]>();
    let directory: string, names: string[];
    try { directory = await this.journalDirectory(); names = await readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return recovered; throw error; }
    const localById = new Map(locals.map((item) => [item.id, item]));
    const remoteById = new Map(remotes.map((item) => [item.id, item]));
    const witnessesByItem = new Map<string, ReadonlyMap<string, number>>();
    const records: { name: string; intent: Intent }[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".json"))) {
      const identity = name.slice(0, -5);
      const active = await readIntent(join(directory, name));
      const intent = active ?? await this.requireMovedPatch(identity);
      if (intent.operation !== "patch" || intent.scope !== this.scope) continue;
      if (active === undefined) this.validateArchivedPatch(identity, intent);
      records.push({ name: identity, intent });
    }
    // Retain every proven request; the planner selects the latest evidence separately for each key.
    for (const { name, intent } of records.sort((left, right) => left.intent.revision - right.intent.revision)) {
      const local = localById.get(intent.item);
      const current = remoteById.get(intent.remote);
      if (local === undefined || !matchesAdvancedPatch(intent, local, current)) continue;
      const tracked = this.trackPatch(name, intent, true);
      if (!canRecoverPatch(intent, local)) continue;
      validateIntent(intent, local.id, "patch", this.scope);
      let witnesses = witnessesByItem.get(local.id);
      if (witnesses === undefined) {
        witnesses = readPatchWitnesses(local);
        witnessesByItem.set(local.id, witnesses);
      }
      if (allWrittenKeysWitnessed(intent, witnesses)) continue;
      const accepted = await this.patchRevision(intent);
      if (!this.acceptedPatch(intent, accepted)) continue;
      tracked.accepted = accepted;
      const effects = recovered.get(local.id) ?? [];
      effects.push({ original: intent.base, accepted, fields: intent.fields, relations: intent.relations, revision: intent.revision });
      recovered.set(local.id, effects);
    }
    return recovered;
  }

  /** Find the stamped object before considering creation; never silently choose between duplicate markers. */
  private async lookup(intent: Intent): Promise<AdoWorkItem | undefined> {
    const marker = this.marker(intent);
    const project = this.project.replaceAll("'", "''");
    const ids = await this.client.queryIds(`SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${project}' AND [System.Tags] CONTAINS '${marker}'`, 2);
    if (ids.length > 1) throw new CommandError("Azure creation marker is not unique; inspect the remote identities before retrying", EXIT_CODE.conflict);
    if (ids.length === 0) return undefined;
    const [remote] = await this.client.getWorkItems(ids);
    if (remote === undefined || !String(remote.fields["System.Tags"]).split(";").some((tag) => tag.trim() === marker)) {
      throw new CommandError("Azure marker lookup did not return the exact scoped object", EXIT_CODE.conflict);
    }
    return remote;
  }

  /** Reuse the first durable create intent and remote marker after crashes or failed local links. */
  async create(item: string, type: string, fields: Record<string, unknown>, base: Values | null = null): Promise<CreatedRemote> {
    return this.withIntent({ item, operation: "create", type, fields, base, relations: [], remote: 0, revision: 0 }, async (intent, persist, replan, changed) => {
      const found = await this.lookup(intent);
      if (found !== undefined) {
        const creation = await this.creation(intent, found, true);
        await this.accept(intent, persist, creation.accepted);
        return creation;
      }
      if (intent.response !== undefined) {
        const current = await this.client.getWorkItemsReport([intent.response.id]);
        if (current.missing.length) throw new CommandError("Recorded Azure creation is unavailable; preserve its intent. No replacement POST was sent.", EXIT_CODE.conflict);
        return this.creation(intent, current.items[0]!, true);
      }
      if (intent.state === "rejected" || intent.state === "prepared" && changed) await replan();
      if (intent.state !== "prepared") {
        throw new CommandError("Azure create outcome is uncertain and its marker is not visible; retry lookup later. No second POST was sent.", EXIT_CODE.conflict);
      }
      await this.observer?.({ boundary: "remote", phase: "before", operation: "create", item });
      const remote = await this.execute(intent, persist, async () => {
        const marked = [String(intent.fields["System.Tags"] ?? ""), this.marker(intent)].filter(Boolean).join("; ");
        let response: AdoWorkItem;
        try { response = await this.client.createWorkItem(intent.type, { ...intent.fields, "System.Tags": marked }); }
        finally { await this.observer?.({ boundary: "remote", phase: "after", operation: "create", item }); }
        // A malformed 2xx response proves neither rejection nor a usable identity.
        await this.creation({ ...intent, response }, response, false);
        return response;
      });
      return this.creation(intent, remote, false);
    });
  }

  /** Journal links/comments/scalars before PATCH; its revision assertion makes exact replay safe. */
  async patch(item: string, remote: AdoWorkItem, fields: Record<string, unknown>, relations: readonly JsonPatchOperation[], base: Values | null = null): Promise<AdoWorkItem> {
    buildUpdatePatch(remote.rev, fields, relations, "add"); // Validate before any durable intent or remote call.
    return this.withIntent({ item, operation: "patch", type: "", fields, base, relations: [...relations], remote: remote.id, revision: remote.rev }, async (intent, persist, replan) => {
      if (intent.response !== undefined) return intent.response;
      const marker = `pm-ado operation ${intent.key}`;
      if (intent.state === "dispatched") {
        const [current] = await this.client.getWorkItems([intent.remote]);
        // errorPolicy "omit": Azure drops an item that was deleted or became unreadable. Refuse like the create path
        // does, keep the dispatched intent as evidence, and send no second PATCH.
        if (current === undefined) {
          throw new CommandError(`Azure work item ${intent.remote} is no longer readable (deleted, or its permissions changed); the dispatched PATCH stays journaled. Restore access or resolve the remote item, then retry.`, EXIT_CODE.conflict);
        }
        if (current.rev > intent.revision) {
          const historical = await this.patchRevision(intent);
          if (!this.acceptedPatch(intent, historical)) {
            intent.state = OUTBOX_TRANSITIONS[intent.state].rejection;
            await persist();
            throw new RevisionConflict(intent.remote, intent.revision, current);
          }
          return this.accept(intent, persist, historical);
        }
      }
      if (intent.state === "rejected") await replan();
      const outgoing: Record<string, unknown> = { ...intent.fields, "System.History": marker };
      if (Object.hasOwn(outgoing, "System.Tags")) {
        const protocol = String(remote.fields["System.Tags"] ?? "").split(";").filter(isProtocolTag);
        outgoing["System.Tags"] = [String(outgoing["System.Tags"]), ...protocol].filter(Boolean).join("; ");
      }
      return this.execute(intent, persist, () => this.client.updateWorkItem(intent.remote, intent.revision, outgoing, intent.relations));
    });
  }
}
