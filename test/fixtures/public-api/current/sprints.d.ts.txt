/** Read-only Azure team settings with counts from one complete pm snapshot. */
import type { CommandScope, PmClient } from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext, FlagDefinition } from "@unbrained/pm-cli/sdk/authoring";
import { type AdoConfig, type AdoTransport } from "./index.ts";
import { loadResolutionSdk } from "./resolution.ts";
/** Bounds for each Azure list/body and each sample of local IDs. */
export declare const SPRINT_LIMITS: {
    readonly rows: 1000;
    readonly responseBytes: 1048576;
    readonly ids: 50;
};
/** Selection, rendering and clock inputs for a team observation. */
export interface SprintOptions {
    /** Azure team name within the configured project. */
    team: string;
    /** Return all sprint metadata within the documented list limit. */
    all?: boolean;
    /** Include a bounded sample of outside-team pm IDs. */
    includeOutsideIds?: boolean;
    /** Tracker scope preserved by the suggested command. Defaults to the bound root. */
    scope?: CommandScope;
    /** Observation clock. Defaults to the current UTC date. */
    now?: Date;
}
/** Derived only from inclusive UTC calendar dates, or undated when both dates are absent. Azure's own label is not
 * read: it follows Azure's clock and has no value for an undated sprint. */
export type SprintTimeframe = "past" | "current" | "future" | "undated";
type Sprint = {
    path: string;
    start: string | null;
    finish: string | null;
    timeframe: SprintTimeframe;
};
type Area = {
    path: string;
    include_children: boolean;
};
type AreaReport = {
    default: string | null;
    values: Area[];
} | {
    code: "unsupported_team_field";
    remedy: string;
};
/** Compact team discovery and planning evidence from the paths stored in the tracker. */
export interface SprintReport {
    ok: true;
    paths_from: "tracker";
    azure_reads: number;
    sprints: Sprint[];
    areas: AreaReport;
    open_by_sprint: {
        path: string;
        count: number;
    }[];
    leftovers: {
        total: number;
        ids: string[];
        truncated: boolean;
    };
    outside_team: {
        count: number;
        ids?: string[];
        truncated?: boolean;
    };
    unclassified: number;
    next: string | null;
}
declare const remedies: {
    configuration: string;
    permission_denied: string;
    team_not_found: string;
    network_unavailable: string;
    remote_failure: string;
    invalid_response: string;
    size_limit: string;
    read_failure: string;
};
/** Stable CLI and SDK refusal codes, without remote diagnostics. */
export type SprintRefusalCode = keyof typeof remedies;
/** Typed read or configuration failure with an actionable message. */
export declare class SprintRefusal extends Error {
    /** Machine-readable failure category. */
    readonly code: SprintRefusalCode;
    /** Configuration exits 2 and failed reads exit 3. */
    readonly exitCode: number;
    /** Construct a sanitized refusal. */
    constructor(code: SprintRefusalCode);
}
/** CLI selection and presentation flags. */
export declare const SPRINT_FLAGS: FlagDefinition[];
/** Read team settings and aggregate open linked ids from one certified SDK snapshot. */
export declare function observeSprints(pmRoot: string, pm: Pick<PmClient, "listAllComplete">, config: AdoConfig, request: AdoTransport, options: SprintOptions, sdk?: ReturnType<typeof loadResolutionSdk>): Promise<SprintReport>;
/** Bind the CLI command to the host tracker and preserve its command scope. */
export declare function runSprintsCommand(ctx: CommandHandlerContext): Promise<SprintReport | {
    ok: boolean;
    code: "configuration" | "invalid_response" | "network_unavailable" | "permission_denied" | "read_failure" | "remote_failure" | "size_limit" | "team_not_found";
    remedy: string;
    exit_code: number;
}>;
export {};
//# sourceMappingURL=sprints.d.ts.map