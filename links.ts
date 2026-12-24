/** Append typed Azure delivery links at a revision a caller has reviewed. */
import { createReadStream } from "node:fs";
import type { ReadableStream } from "node:stream/web";
import type { PmClient } from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext } from "@unbrained/pm-cli/sdk/authoring";
import { AdoClient, AdoHttpError, EXIT_CODE, PATCH_MEDIA_TYPE, buildUpdatePatch, readConfig,
  type AdoConfig, type AdoTransport, type AdoWorkItem } from "./index.ts";
import { artifactKey, positiveId, readLink, writeLink, type ArtifactLink } from "./artifacts.ts";
import { isAdoOrganizationUrl, normalizeScopeValue, projectKey, sameScope } from "./normalization.ts";
import { hasUniqueAzureLink, resolutionDigest, resolutionFailureReceipt, resolutionScopeReference, witnessedAzureRevision } from "./resolution.ts";
import { PREVIEW_RESPONSE_BYTES as limit } from "./preview-transport.ts";

/** Machine-readable link planning and application refusals. */
export type LinkRefusalCode = "configuration" | "scope" | "invalid_plan" | "read_failure" | "write_failure" | "revision_conflict" | "unknown_outcome";

const remedies: Record<LinkRefusalCode, string> = {
  configuration: "Use an initialized tracker and configure Azure organization, project and Work Items access.",
  scope: "Select one uniquely linked pm item in the original Azure organization and project.",
  invalid_plan: "Generate a fresh link-plan with 1 to 20 typed references and use its unedited JSON.",
  read_failure: "Check tracker health and Azure Work Items read access before planning again.",
  write_failure: "Check Azure Work Items write access and rules before planning again.",
  revision_conflict: "Azure revision changed. Run ado link-plan again before applying.",
  unknown_outcome: "The PATCH may have succeeded. Run ado link-plan to inspect current links before deciding whether to apply again.",
};

/** Actionable refusal that never carries an Azure response, URL or credential. */
export class LinkRefusal extends Error {
  /** Stable category for CLI and SDK consumers. */
  readonly code: LinkRefusalCode;
  /** Safe recovery instructions for the invoking agent. */
  readonly remedy: string;
  /** Host exit status associated with the refusal. */
  readonly exitCode: number;
  /** Convert a known category into a credential-free receipt. */
  constructor(code: LinkRefusalCode) {
    super(remedies[code]);
    this.name = "LinkRefusal";
    this.code = code;
    this.remedy = this.message;
    this.exitCode = code === "revision_conflict" ? EXIT_CODE.conflict
      : ["read_failure", "write_failure", "unknown_outcome"].includes(code) ? EXIT_CODE.remote : EXIT_CODE.usage;
  }
}

type LinkEntry<Action> = { reference: ArtifactLink; action: Action };
type LinkTarget = { pm_id: string; ado_id: number; rev: number };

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
const maxReferences = 20;

/** Bound the input before canonicalizing equivalent coordinates and removing duplicates. */
function references(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > maxReferences) throw new LinkRefusal("invalid_plan");
  const typed = new Map<string, { reference: ArtifactLink; relation: NonNullable<ReturnType<typeof writeLink>> }>();
  for (const raw of input) {
    const relation = writeLink(raw);
    if (!relation) throw new LinkRefusal("invalid_plan");
    const reference = readLink(relation.url, relation.attributes!.name)!;
    typed.set(artifactKey(reference), { reference, relation });
  }
  return typed;
}

/** Digest the normalized fields and reject changes before selecting an item. */
function verifiedPlan(input: unknown) {
  const plan = input as LinkPlan | undefined;
  // Exact keys also keep unknown nested values out of the digest.
  if (plan?.ok !== true || Object.keys(plan).length !== 8 || plan.schema !== "pm-ado/link/1" || typeof plan.pm_id !== "string" ||
      !positiveId(plan.ado_id) || !positiveId(plan.rev) || typeof plan.scope !== "string" ||
      typeof plan.digest !== "string" || !Array.isArray(plan.links) || plan.links.length > maxReferences) throw new LinkRefusal("invalid_plan");
  const typed = references(plan.links.map((entry) => entry?.reference));
  const { digest, ...body } = plan;
  const links = [...typed.values()].map(({ reference }, index) => ({ ...body.links[index]!, reference }));
  const canonical = { ...body, scope: body.scope.toLowerCase(), links };
  if (links.length !== plan.links.length ||
      links.some((entry) => Object.keys(entry).length !== 2 || (entry.action !== "add" && entry.action !== "present")) ||
      resolutionDigest(canonical) !== digest.toLowerCase()) throw new LinkRefusal("invalid_plan");
  return { plan: { ...canonical, digest: digest.toLowerCase() }, typed };
}

/** Bind the original project and resolve its server-side spelling only by verified identity. */
async function select(pm: LinkTracker, config: AdoConfig, request: AdoTransport, id: string, saved?: LinkPlan) {
  const orgUrl = normalizeScopeValue(config.orgUrl, true), project = projectKey(config.project);
  const scope = resolutionScopeReference({ ...config, orgUrl, project });
  if (!URL.canParse(orgUrl) || !isAdoOrganizationUrl(new URL(orgUrl))) throw new LinkRefusal("configuration");
  try {
    const { items } = await pm.listAllComplete();
    const item = items.find((row) => row.id === id);
    if (!item || !positiveId(item.ado_id) || !sameScope({ ...item, ado_project: projectKey(String(item.ado_project ?? "")) },
      { orgUrl, project }, "refuse") || !hasUniqueAzureLink(items, item) ||
      (saved && (saved.scope !== scope || saved.ado_id !== item.ado_id))) throw new LinkRefusal("scope");
    const ado_id = item.ado_id, floor = witnessedAzureRevision(item);
    const client = new AdoClient({ ...config, orgUrl, project: config.project.trim() }, async (method, url, body, headers) => {
      const response = await request(method, url, body, headers, AbortSignal.timeout(30_000));
      if (response.status < 200 || response.status >= 300) return { status: response.status, body: "" };
      if (Buffer.byteLength(response.body) > limit) throw new LinkRefusal("read_failure");
      return response;
    });
    const { name } = await client.resolveProject();
    /** Verify the REST identity and inspect all relations, including links past the display cap. */
    const inspect = (remote: AdoWorkItem | undefined) => {
      if (remote?.id !== ado_id || !positiveId(remote.rev) || remote.rev < floor ||
          typeof remote.fields?.["System.TeamProject"] !== "string" || projectKey(remote.fields["System.TeamProject"]) !== projectKey(name) ||
          (remote.relations !== undefined && !Array.isArray(remote.relations))) throw new LinkRefusal("read_failure");
      const keys = new Set<string>();
      for (const relation of remote.relations ?? []) {
        if (relation?.rel !== "ArtifactLink") continue;
        const link = readLink(relation.url, relation.attributes?.name);
        if (link) keys.add(artifactKey(link));
      }
      return { pm_id: id, ado_id, rev: remote.rev, keys };
    };
    /** One expanded work-item read, with a sanitized failure even from injected transports. */
    const read = async () => {
      try {
        const { items: rows } = await client.getWorkItemsReport([ado_id], { relations: true });
        return inspect(rows.length === 1 ? rows[0] : undefined);
      } catch { throw new LinkRefusal("read_failure"); }
    };
    return { client, inspect, read, scope };
  } catch (error) {
    if (error instanceof LinkRefusal) throw error;
    throw new LinkRefusal("read_failure");
  }
}

/** Preview one linked work item without writing to Azure or changing PM history. */
export async function planArtifactLinks(pm: LinkTracker, config: AdoConfig, request: AdoTransport,
  pmId: string, input: readonly ArtifactLink[]): Promise<LinkPlan> {
  const typed = references(input);
  const { read, scope } = await select(pm, config, request, pmId);
  const { keys, ...target } = await read();
  const links = [...typed].map(([key, { reference }]): LinkPlan["links"][number] => ({
    reference, action: keys.has(key) ? "present" : "add",
  }));
  const body = { ok: true, schema: "pm-ado/link/1", scope, ...target, links } as const;
  return { ...body, digest: resolutionDigest(body) };
}

/** Append missing links once, or reconcile ambiguous delivery with one read-back. */
export async function applyArtifactLinks(pm: LinkTracker, config: AdoConfig, request: AdoTransport,
  input: unknown, dryRun = false): Promise<LinkReceipt> {
  const { plan, typed } = verifiedPlan(input);
  const { read, inspect, client } = await select(pm, config, request, plan.pm_id, plan);
  const before = await read();
  const missing = [...typed].filter(([key]) => !before.keys.has(key));
  /** Render only the selected typed coordinates and witnessed revision. */
  const receipt = (rev: number, addition: "added" | "add" | "present"): LinkReceipt => ({
    ok: true, pm_id: plan.pm_id, ado_id: plan.ado_id, rev, digest: plan.digest,
    links: [...typed].map(([key, { reference }]) => ({ reference, action: before.keys.has(key) ? "present" : addition })),
  });
  if (before.rev < plan.rev || (missing.length && before.rev !== plan.rev)) throw new LinkRefusal("revision_conflict");
  if (!missing.length) return receipt(before.rev, "present");
  if (dryRun) return receipt(before.rev, "add");
  const patch = buildUpdatePatch(plan.rev, {}, missing.map(([, { relation }]) => ({
    op: "add", path: "/relations/-", value: relation,
  })));
  const allPresent = (keys: Set<string>) => [...typed.keys()].every((key) => keys.has(key));
  try {
    const remote = await client.request("PATCH", `/_apis/wit/workitems/${plan.ado_id}?api-version=7.1&$expand=relations`, patch, PATCH_MEDIA_TYPE);
    const after = inspect(remote as AdoWorkItem);
    if (after.rev > plan.rev && allPresent(after.keys)) return receipt(after.rev, "added");
  } catch (error) {
    if (error instanceof AdoHttpError) {
      if ([409, 412].includes(error.status)) throw new LinkRefusal("revision_conflict");
      if (error.status !== 408 && error.status < 500) throw new LinkRefusal("write_failure");
    }
  }
  const after = await read().catch(() => undefined);
  if (after && allPresent(after.keys)) return receipt(after.rev, "present");
  throw new LinkRefusal("unknown_outcome");
}

/** Decode bounded bytes from a file or response without retaining an oversized body. */
async function boundedText(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw new LinkRefusal("read_failure");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Keep response limits and redirects under caller control without forwarding error bodies. */
const linkTransport: AdoTransport = async (method, url, body, headers, signal) => {
  const response = await fetch(url, { method, body, headers, redirect: "error", signal });
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  const stream = response.body as unknown as ReadableStream<Uint8Array> | null;
  return { status: response.status, body: response.ok && stream ? await boundedText(stream) : "" };
};

/** Bridge portable JSON files and host-owned command rendering. */
export async function runLinkCommand(ctx: CommandHandlerContext, mode: "plan" | "apply") {
  try {
    const config = readConfig(process.env), pm = ctx.sdk?.client;
    if (!config || !pm) throw new LinkRefusal("configuration");
    const option = mode === "plan" ? ctx.options.refs : ctx.options.artifact;
    if (typeof option !== "string") throw new LinkRefusal("invalid_plan");
    const input = await (async () => {
      try {
        const text = mode === "plan" ? option : await boundedText(createReadStream(option, { end: limit }));
        if (Buffer.byteLength(text) > limit) throw new LinkRefusal("invalid_plan");
        return JSON.parse(text);
      } catch { throw new LinkRefusal("invalid_plan"); }
    })();
    return mode === "plan" ? await planArtifactLinks(pm, config, linkTransport, ctx.args[0]!, input)
      : await applyArtifactLinks(pm, config, linkTransport, input, ctx.options.dryRun === true || ctx.options["dry-run"] === true);
  } catch (error) {
    return resolutionFailureReceipt(error as LinkRefusal);
  }
}
