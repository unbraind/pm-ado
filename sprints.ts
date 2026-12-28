/** Read-only Azure team settings with counts from one complete pm snapshot. */
import type { CommandScope, ItemMetadata, PmClient } from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext, FlagDefinition } from "@unbrained/pm-cli/sdk/authoring";
import { AdoClient, AdoHttpError, EXIT_CODE, readConfig, type AdoConfig, type AdoTransport } from "./index.ts";
import { MOVE_LIMITS } from "./moves.ts";
import { classificationPath, isAdoOrganizationUrl, normalizeScopeValue, projectKey } from "./normalization.ts";
import { PREVIEW_RESPONSE_BYTES, previewTransport } from "./preview-transport.ts";
import { loadResolutionSdk } from "./resolution.ts";
import { indexSyncIdentities } from "./sync.ts";

/** Bounds for each Azure list/body and each sample of local IDs. */
export const SPRINT_LIMITS = { rows: 1_000, responseBytes: PREVIEW_RESPONSE_BYTES, ids: 50 } as const;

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
type Sprint = { path: string; start: string | null; finish: string | null; timeframe: SprintTimeframe };
type Area = { path: string; include_children: boolean };
type AreaReport = { default: string | null; values: Area[] } | { code: "unsupported_team_field"; remedy: string };
/** Compact team discovery and planning evidence from the paths stored in the tracker. */
export interface SprintReport {
  ok: true;
  paths_from: "tracker";
  azure_reads: number;
  sprints: Sprint[];
  areas: AreaReport;
  open_by_sprint: { path: string; count: number }[];
  leftovers: { total: number; ids: string[]; truncated: boolean };
  outside_team: { count: number; ids?: string[]; truncated?: boolean };
  unclassified: number;
  next: string | null;
}

const remedies = {
  configuration: "Supply an initialized tracker, an explicit project and team name, ADO_ORG_URL and a Work Items read token.",
  permission_denied: "Use a token with Work Items read (vso.work) and grant its identity visibility of this project and team.",
  team_not_found: "Select an existing, visible project and team in the configured organization.",
  network_unavailable: "Restore connectivity to the configured Azure organization and rerun sprints.",
  remote_failure: "Check Azure service availability and retry the team settings reads.",
  invalid_response: "Verify complete REST 7.1 team settings and correct missing, duplicate or contradictory values before retrying.",
  size_limit: "Use a team with at most 1,000 configured iterations and 1,000 field values whose settings replies fit within 1 MiB each.",
  read_failure: "Restore a healthy tracker with a complete SDK item read and rerun sprints.",
};

/** Stable CLI and SDK refusal codes, without remote diagnostics. */
export type SprintRefusalCode = keyof typeof remedies;

/** Typed read or configuration failure with an actionable message. */
export class SprintRefusal extends Error {
  /** Machine-readable failure category. */
  readonly code: SprintRefusalCode;
  /** Configuration exits 2 and failed reads exit 3. */
  readonly exitCode: number;
  /** Construct a sanitized refusal. */
  constructor(code: SprintRefusalCode) {
    super(remedies[code]);
    this.name = "SprintRefusal";
    this.code = code;
    this.exitCode = code === "configuration" ? EXIT_CODE.usage : EXIT_CODE.remote;
  }
}

/** CLI selection and presentation flags. */
export const SPRINT_FLAGS: FlagDefinition[] = [
  { long: "--project", value_type: "string", required: true, description: "Azure project name; the configured project is not used" },
  { long: "--team", value_type: "string", required: true, description: "Azure team name" },
  { long: "--all", value_type: "boolean", description: "List every sprint (at most 1,000)" },
  { long: "--include-outside-ids", value_type: "boolean", description: "Include up to 50 pm IDs outside the team" },
];

/** Refuse incomplete or contradictory Azure evidence. */
function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new SprintRefusal("invalid_response");
}

/** Narrow an Azure JSON object before accessing its fields. */
function record(value: unknown): Record<string, unknown> {
  requireEvidence(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

/** Require a complete, bounded Azure list. */
function list(value: unknown): Record<string, unknown>[] {
  requireEvidence(Array.isArray(value));
  if (value.length > SPRINT_LIMITS.rows) throw new SprintRefusal("size_limit");
  return value.map(record);
}

/** Use one strict GET path for both REST reads and classify client errors without leaking them. */
async function readTeamSettings(client: AdoClient, team: string, endpoint: "iterations" | "teamfieldvalues") {
  try { return record(await client.request("GET", `/${team}/_apis/work/teamsettings/${endpoint}?api-version=7.1`)); }
  catch (error) {
    if (error instanceof SprintRefusal) throw error;
    if (error instanceof AdoHttpError) {
      const code: Record<number, SprintRefusalCode> = { 401: "permission_denied", 403: "permission_denied", 404: "team_not_found" };
      throw new SprintRefusal(code[error.status] ?? "remote_failure");
    }
    throw new SprintRefusal("invalid_response");
  }
}

/** Azure's sprint boundary dates are UTC calendar days, including the finish day. */
function date(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  requireEvidence(typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/u.test(value));
  const parsed = new Date(value);
  requireEvidence(Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value.slice(0, 10));
  return value.slice(0, 10);
}

/** Sort report coordinates independently of process locale. */
function compare(a: string, b: string): number { return a < b ? -1 : Number(a > b); }

/** Verify unique iteration identities, paths and complete date ranges. */
function iterations(reply: Record<string, unknown>, project: string, today: string): Sprint[] {
  const rows = list(reply.value), ids = new Set<string>(), paths = new Set<string>();
  requireEvidence(reply.count === undefined || reply.count === rows.length);
  const sprints = rows.map((row): Sprint => {
    const path = classificationPath(row.path), id = row.id;
    requireEvidence(path && projectKey(path.split("\\")[0]!) === project && typeof id === "string" && id.trim());
    const key = path.toLowerCase(), identity = id.toLowerCase();
    requireEvidence(!ids.has(identity) && !paths.has(key));
    ids.add(identity); paths.add(key);
    const attributes = row.attributes === undefined ? {} : record(row.attributes);
    const start = date(attributes.startDate), finish = date(attributes.finishDate);
    requireEvidence(start === null ? finish === null : finish !== null && start <= finish);
    const timeframe = !start || !finish ? "undated" : today < start ? "future" : today > finish ? "past" : "current";
    return { path, start, finish, timeframe };
  });
  return sprints.sort((a, b) => compare(a.start ?? "\uffff", b.start ?? "\uffff") || compare(a.path, b.path));
}

/** Compare canonical paths on segment boundaries for include-children areas. */
function inArea(path: string, areas: readonly Area[]): boolean {
  return areas.some((area) => path === area.path || area.include_children && path.startsWith(`${area.path}\\`));
}

/** Parse the team's area paths only when Azure uses the system area field. */
function teamAreas(reply: Record<string, unknown>, project: string): AreaReport {
  const ref = record(reply.field).referenceName;
  requireEvidence(typeof ref === "string" && ref.trim());
  const values = list(reply.values);
  requireEvidence(values.every((row) => typeof row.value === "string" && row.value.trim() && typeof row.includeChildren === "boolean"));
  const rawDefault = reply.defaultValue;
  requireEvidence(rawDefault === null || typeof rawDefault === "string" && rawDefault.trim());
  if (ref.toLowerCase() !== "system.areapath") return { code: "unsupported_team_field", remedy: "Configure the team field to System.AreaPath to evaluate item areas." };
  const areas = values.map((row): Area => {
    const path = classificationPath(row.value);
    requireEvidence(path && projectKey(path.split("\\")[0]!) === project);
    return { path, include_children: row.includeChildren as boolean };
  }).sort((a, b) => compare(a.path, b.path));
  requireEvidence(new Set(areas.map((area) => area.path.toLowerCase())).size === areas.length);
  const defaultArea = rawDefault === null ? null : classificationPath(rawDefault);
  const keys = areas.map((area) => ({ ...area, path: area.path.toLowerCase() }));
  requireEvidence(defaultArea !== undefined && (defaultArea === null ? areas.length === 0 : inArea(defaultArea.toLowerCase(), keys)));
  return { default: defaultArea, values: areas };
}

/** Check nonempty CLI coordinates before constructing a REST path. */
function coordinate(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && ![".", ".."].includes(value.trim());
}
/** Read team settings and aggregate open linked ids from one certified SDK snapshot. */
export async function observeSprints(pmRoot: string, pm: Pick<PmClient, "listAllComplete">, config: AdoConfig,
  request: AdoTransport, options: SprintOptions, sdk?: ReturnType<typeof loadResolutionSdk>): Promise<SprintReport> {
  let today: string, team: string;
  try {
    if (!coordinate(config.project) || !coordinate(options.team) || !config.token.trim() ||
        !isAdoOrganizationUrl(new URL(config.orgUrl))) throw new SprintRefusal("configuration");
    encodeURIComponent(config.project);
    team = encodeURIComponent(options.team.trim());
    sdk ??= loadResolutionSdk();
    today = (options.now ?? new Date()).toISOString().slice(0, 10);
  } catch { throw new SprintRefusal("configuration"); }
  const project = projectKey(config.project);
  let azureReads = 0;
  const client = new AdoClient({ ...config, orgUrl: normalizeScopeValue(config.orgUrl, true), project: config.project.trim() }, async (...args) => {
    azureReads++;
    let response: Awaited<ReturnType<AdoTransport>>;
    try { response = await request(...args); }
    catch { throw new SprintRefusal("network_unavailable"); }
    if (response.status >= 200 && response.status < 300 && Buffer.byteLength(response.body) > SPRINT_LIMITS.responseBytes) {
      throw new SprintRefusal("size_limit");
    }
    return response;
  });
  const sprints = iterations(await readTeamSettings(client, team, "iterations"), project, today);
  const areas = teamAreas(await readTeamSettings(client, team, "teamfieldvalues"), project);
  try {
    const { items } = sdk.certifyCompleteListResult(await pm.listAllComplete());
    const status = sdk.resolveRuntimeStatusRegistry((await sdk.readSettings(pmRoot)).schema);
    const scoped = items.map<ItemMetadata>((item) => ({ ...item, ado_project: typeof item.ado_project === "string" ? projectKey(item.ado_project) : "",
      ado_org_url: typeof item.ado_org_url === "string" ? item.ado_org_url : item.ado_org_url === undefined ? undefined : "",
      ado_id: item.ado_id === undefined || typeof item.ado_id === "number" || typeof item.ado_id === "string" ? item.ado_id : NaN }));
    const { invalid } = indexSyncIdentities(scoped, { ...config, project });
    const byPath = new Map(sprints.map((sprint) => [sprint.path.toLowerCase(), sprint]));
    const areaKeys = "values" in areas ? areas.values.map((area) => ({ ...area, path: area.path.toLowerCase() })) : null;
    const counts = new Map<string, number>(), leftovers: string[] = [], move: string[] = [], outside: string[] = [];
    let type: string | undefined, unclassified = 0, pastTotal = 0, outsideCount = 0;
    for (const item of scoped.sort((a, b) => compare(a.id, b.id))) {
      const reason = invalid.get(item.id);
      if (item.ado_id === undefined || reason === "foreign_scope" || sdk.isTerminalStatus(item.status, status)) continue;
      if (reason) { unclassified++; continue; }
      const iteration = classificationPath(item.ado_iteration_path)?.toLowerCase();
      const area = classificationPath(item.ado_area_path)?.toLowerCase();
      const sprint = byPath.get(iteration ?? "");
      if (!iteration || areaKeys && !area) unclassified++;
      const outsideTeam = iteration && !sprint || areaKeys && area && !inArea(area, areaKeys);
      if (outsideTeam) {
        outsideCount++;
        if (options.includeOutsideIds && outside.length < SPRINT_LIMITS.ids) outside.push(item.id);
      }
      if (!sprint) continue;
      counts.set(sprint.path, (counts.get(sprint.path) ?? 0) + 1);
      if (sprint.timeframe === "past" && !outsideTeam && (!areaKeys || area)) {
        pastTotal++;
        // A custom team field cannot show whose items these are, so only their number is reported.
        if (!areaKeys) continue;
        if (leftovers.length < SPRINT_LIMITS.ids) leftovers.push(item.id);
        if (!item.ado_org_url || typeof item.ado_id !== "number") continue;
        const itemType = typeof item.ado_type === "string" && item.ado_type.trim() || "Task";
        type ??= itemType;
        if (itemType === type && move.length < MOVE_LIMITS.items) move.push(item.id);
      }
    }
    const [current, ambiguous] = sprints.filter((sprint) => sprint.timeframe === "current");
    const upcoming = sprints.find((sprint) => sprint.timeframe === "future");
    const next = current && !ambiguous && move.length ? sdk.renderPmCommand(["ado", "move-preview", ...sdk.resolvePmCommandScopeArgs(options.scope ?? { path: pmRoot }),
      "--project", config.project.trim(), "--items", move.join(","), "--iteration-path", current.path, "--type", type!], undefined, "posix") : null;
    return {
      ok: true, paths_from: "tracker", azure_reads: azureReads, areas, next, unclassified,
      sprints: options.all ? sprints : sprints.filter((sprint) => sprint.timeframe === "current" || sprint === upcoming || sprint.timeframe === "past" && counts.has(sprint.path)),
      open_by_sprint: sprints.filter((sprint) => counts.has(sprint.path)).map((sprint) => ({ path: sprint.path, count: counts.get(sprint.path)! })),
      leftovers: { total: pastTotal, ids: leftovers, truncated: pastTotal > leftovers.length },
      outside_team: { count: outsideCount, ...(options.includeOutsideIds ? { ids: outside, truncated: outsideCount > outside.length } : {}) },
    };
  } catch { throw new SprintRefusal("read_failure"); }
}

/** Bind the CLI command to the host tracker and preserve its command scope. */
export async function runSprintsCommand(ctx: CommandHandlerContext) {
  try {
    const { project, team, all } = ctx.options;
    const config = readConfig({ ...process.env, ADO_PROJECT: typeof project === "string" ? project : undefined });
    if (!config || !coordinate(team) || !ctx.sdk?.client) throw new SprintRefusal("configuration");
    return await observeSprints(ctx.pm_root, ctx.sdk.client, config, previewTransport, { team, all: all === true,
      includeOutsideIds: (ctx.options.includeOutsideIds ?? ctx.options["include-outside-ids"]) === true, scope: ctx.global });
  } catch (error) {
    const refusal = error instanceof SprintRefusal ? error : new SprintRefusal("configuration");
    return { ok: false, code: refusal.code, remedy: refusal.message, exit_code: refusal.exitCode };
  }
}
