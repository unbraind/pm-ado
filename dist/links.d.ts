import type { PmClient } from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext } from "@unbrained/pm-cli/sdk/authoring";
import { type AdoConfig, type AdoTransport } from "./index.ts";
import { type ArtifactLink } from "./artifacts.ts";
/** Machine-readable link planning and application refusals. */
export type LinkRefusalCode = "configuration" | "scope" | "invalid_plan" | "read_failure" | "write_failure" | "revision_conflict" | "unknown_outcome";
/** Actionable refusal that never carries an Azure response, URL or credential. */
export declare class LinkRefusal extends Error {
    /** Stable category for CLI and SDK consumers. */
    readonly code: LinkRefusalCode;
    /** Safe recovery instructions for the invoking agent. */
    readonly remedy: string;
    /** Host exit status associated with the refusal. */
    readonly exitCode: number;
    /** Convert a known category into a credential-free receipt. */
    constructor(code: LinkRefusalCode);
}
type LinkEntry<Action> = {
    reference: ArtifactLink;
    action: Action;
};
type LinkTarget = {
    pm_id: string;
    ado_id: number;
    rev: number;
};
/** Portable preview of the exact references and Azure revision selected for append. */
export interface LinkPlan extends LinkTarget {
    ok: true;
    /** Version of the portable artifact contract. */
    schema: "pm-ado/link/1";
    /** Opaque binding to the configured scope. */
    scope: string;
    /** Distinct typed references and their observed state. */
    links: LinkEntry<"add" | "present">[];
    /** Digest of the canonical plan fields. */
    digest: string;
}
/** Receipt for a committed, already satisfied, or dry-run application. */
export interface LinkReceipt extends LinkTarget {
    ok: true;
    /** Digest identifying the applied plan. */
    digest: string;
    /** Additions witnessed in the PATCH response, observed links, or proposed additions in a dry run. */
    links: LinkEntry<"added" | "present" | "add">[];
}
type LinkTracker = Pick<PmClient, "listAllComplete">;
/** Preview one linked work item without writing to Azure or changing PM history. */
export declare function planArtifactLinks(pm: LinkTracker, config: AdoConfig, request: AdoTransport, pmId: string, input: readonly ArtifactLink[]): Promise<LinkPlan>;
/** Append missing links once, or reconcile ambiguous delivery with one read-back. */
export declare function applyArtifactLinks(pm: LinkTracker, config: AdoConfig, request: AdoTransport, input: unknown, dryRun?: boolean): Promise<LinkReceipt>;
/** Bridge portable JSON files and host-owned command rendering. */
export declare function runLinkCommand(ctx: CommandHandlerContext, mode: "plan" | "apply"): Promise<LinkReceipt | {
    ok: false;
    code: LinkRefusalCode;
    remedy: string;
    exit_code: number;
}>;
export {};
//# sourceMappingURL=links.d.ts.map