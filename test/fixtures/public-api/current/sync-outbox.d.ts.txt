import type { ItemMetadata } from "@unbrained/pm-cli/sdk";
import { type Values } from "./sync.ts";
import { loadResolutionSdk } from "./resolution.ts";
import { AdoClient, type AdoConfig, type AdoWorkItem, type JsonPatchOperation } from "./index.ts";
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
export declare const OUTBOX_TRANSITIONS: Readonly<Record<OutboxState, Readonly<Record<OutboxEvent, OutboxState>>>>;
/** Distinguish a proven atomic refusal from an unknown external outcome. */
export declare function classifyOutboxFailure(error: unknown): "rejection" | "ambiguity";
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
export declare function isProtocolTag(tag: string): boolean;
/**
 * Inspect scoped active intents without leases, chmod, remote proof reads or settlement.
 * `strays` holds recorded Azure IDs created for a pm item that now links elsewhere, while no pm item in `linked` owns them.
 * The caller checks that they still exist.
 */
export declare function inspectSyncOutbox(pmRoot: string, config: AdoConfig, items: readonly ItemMetadata[], remotes: ReadonlyMap<number, AdoWorkItem>, linked: ReadonlySet<number>): Promise<{
    pending: Map<string, string[]>;
    strays: Map<string, number>;
}>;
/** Serialize shared-tracker effects with SDK leases and atomically persisted private intents. */
export declare class SyncOutbox {
    private readonly sdk;
    private readonly scope;
    private readonly pmRoot;
    private readonly author;
    private readonly client;
    private readonly observer;
    private readonly dryRun;
    private readonly patches;
    private migrationAttempts;
    private migrationElapsed;
    private migrationProofElapsed;
    /** Bind the existing real Azure client and tracker to one attributable caller. */
    constructor(pmRoot: string, author: string, config: AdoConfig, client: AdoClient, observer?: SyncObserver, sdk?: ReturnType<typeof loadResolutionSdk>, dryRun?: boolean);
    private readonly project;
    /** Derive the stable creation marker without exposing local identity in Azure tags. */
    private marker;
    /** Persist through the SDK's atomic file writer, with private file permissions. */
    private save;
    /** Certify the private journal directory and harden permissions only during applying commands. */
    private journalDirectory;
    /** Read settled evidence by identity without enumerating the archive. */
    private archivedIntent;
    /** A listed active intent can only disappear once its replacement has been published. */
    private requireMovedPatch;
    /** An archived name can only replay the proven accepted response for that exact original request. */
    private validateArchivedPatch;
    /** Derive the active and archived name of the same original conditional PATCH. */
    private patchName;
    /** Serialize active and archived names with the same lease used by dispatch. */
    private intentLease;
    /** Keep selected PATCH records available for settlement after durable base publication. */
    private trackPatch;
    /** Prove that a snapshot belongs to this exact revision-conditional request. */
    private acceptedPatch;
    /** Read the revision which can contain this request, including the accepted graph. */
    private patchRevision;
    /** Keep optional historical probes from exhausting the local archive allowance. */
    private settlementProof;
    /** Archive only when every requested scalar and the complete patched relation set have durable witnesses. */
    settlePatches(item: string, remote: number, base: Values | undefined, includeLegacy?: boolean): Promise<void>;
    /** Publish the exact accepted snapshot before removing its active name; a retry can finish either step. */
    private archivePatch;
    /** Keep the first create plan stable across local edits, under a fenced SDK lease. */
    private withIntent;
    /** Record successful effect proof, including a response recovered by marker lookup. */
    private accept;
    /** One outcome policy for every create/PATCH, with dispatch durable before effects. */
    private execute;
    /** Recover pending export owners before import/sync can allocate another local identity. */
    owners(remotes: readonly AdoWorkItem[], locals: readonly ItemMetadata[]): Promise<Map<number, {
        item: string;
        creation: CreatedRemote;
    }>>;
    /** Recover actual creation defaults rather than treating an unfinished link as a legacy base. */
    private creation;
    /** Reconcile a proven prior PATCH before treating its own effect as a competing writer. */
    recoverEffects(remotes: readonly AdoWorkItem[], locals: readonly ItemMetadata[]): Promise<Map<string, {
        original: Values;
        accepted: AdoWorkItem;
        fields: Record<string, unknown>;
        relations: JsonPatchOperation[];
        revision: number;
    }[]>>;
    /** Find the stamped object before considering creation; never silently choose between duplicate markers. */
    private lookup;
    /** Reuse the first durable create intent and remote marker after crashes or failed local links. */
    create(item: string, type: string, fields: Record<string, unknown>, base?: Values | null): Promise<CreatedRemote>;
    /** Journal links/comments/scalars before PATCH; its revision assertion makes exact replay safe. */
    patch(item: string, remote: AdoWorkItem, fields: Record<string, unknown>, relations: readonly JsonPatchOperation[], base?: Values | null): Promise<AdoWorkItem>;
}
//# sourceMappingURL=sync-outbox.d.ts.map