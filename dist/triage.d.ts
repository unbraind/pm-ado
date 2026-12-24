/** Compact, read-only work-item reconciliation evidence for an entire selection. */
import type { PmClient, OutputOmissionReceipt, CommandScope } from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext, FlagDefinition } from "@unbrained/pm-cli/sdk/authoring";
import { type AdoConfig, type AdoTransport } from "./index.ts";
import { type ResolutionMaps } from "./resolution.ts";
declare const classes: readonly ["invalid_identity", "unfinished_intent", "conflict", "unavailable", "incomplete", "no_base", "both_changed", "pm_changed", "azure_changed", "unlinked", "agreement"];
/** Mutually exclusive evidence classes, ordered by triage urgency. */
export type TriageClass = typeof classes[number];
/** Exact selection and presentation controls for a tracker-bound report. */
export interface TriageOptions {
    /** Exact pm IDs. Omit to inspect all locally linked items and pending creations. */
    items?: readonly string[];
    /** Include agreement rows in the tracker-wide view. Explicit selections always include them. */
    includeAgreement?: boolean;
    /** Row budget, 1..100 (default 20). */
    limit?: number;
    /** Opaque continuation from an unchanged report. */
    after?: string;
    /**
     * Native status mapping overrides. Set the shell's ADO_STATUS_MAP and
     * ADO_EXPORT_STATE_MAP to the same overrides before running emitted commands.
     */
    maps?: Partial<ResolutionMaps>;
    /** Tracker scope for executable commands. SDK callers default to the bound root. */
    scope?: CommandScope;
}
/** One redacted observation; null revisions have no usable witness. */
export interface TriageRow {
    pm_id: string;
    ado_id: number | null;
    base_rev: number | null;
    base_fields: number;
    base_revisions: Record<string, number>;
    local_rev: string | null;
    remote_rev: number | null;
    differing_fields: string[];
    class: TriageClass;
    evidence: string;
    /** Executable diagnostic, or null when the item agrees and needs no work. */
    next_action: string | null;
    /** Configuration to supply before running an applicable sync preview. */
    remedy?: string;
}
/** Read-only page and complete selection totals, regardless of the row budget. */
export type TriageReport = {
    ok: true;
    totals: Record<TriageClass, number> & {
        selected: number;
    };
    azure_reads: number;
    rows: TriageRow[];
    omitted_rows: number;
    has_more: boolean;
    next_cursor: string | null;
    omission_receipt: OutputOmissionReceipt;
};
/** Stable refusal categories with the package's existing shell status conventions. */
export type TriageRefusalCode = "configuration" | "selection" | "read_failure" | "stale_cursor" | "output_budget";
/** Sanitized refusal shared by SDK and CLI callers. */
export declare class TriageRefusal extends Error {
    /** Stable code with no tracker content or remote diagnostics. */
    readonly code: TriageRefusalCode;
    /** Usage 2, read error 3 and stale continuation 4. */
    readonly exitCode: number;
    /** Match usage, failed reads and revision refusals to the existing package statuses. */
    constructor(code: TriageRefusalCode);
}
/** Declare the report's selection and pagination contract to the host. */
export declare const TRIAGE_FLAGS: FlagDefinition[];
/** Read all selected evidence in one expanded Azure request per 200 valid linked items. */
export declare function observeTriage(pmRoot: string, pm: Pick<PmClient, "listAllComplete">, config: AdoConfig, request: AdoTransport, options?: TriageOptions, sdk?: typeof import("@unbrained/pm-cli/sdk")): Promise<TriageReport>;
/** Bind the command to the host tracker and preserve its executable command scope. */
export declare function runTriageCommand(ctx: CommandHandlerContext): Promise<TriageReport | {
    ok: boolean;
    code: TriageRefusalCode;
    remedy: string;
    exit_code: number;
}>;
export {};
//# sourceMappingURL=triage.d.ts.map