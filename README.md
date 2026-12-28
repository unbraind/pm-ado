# pm-ado

Azure DevOps work-item sync for [`pm-cli`](https://github.com/unbraind/pm-cli).

## Install

Install the package and compatible pm host, then activate the extension in an
initialized pm project:

```sh
npm install pm-ado @unbrained/pm-cli
npx --no-install pm package install ./node_modules/pm-ado

bun add pm-ado @unbrained/pm-cli
bunx --bun --no-install pm package install ./node_modules/pm-ado

pm package install npm:pm-ado
pm ado --help
```

The package exports its SDK through `main` and `types` and registers commands
with pm. It has no standalone `bin`: use `npx pm` or `bunx --bun pm` through
the installed host. npm/Bun dependency installation alone does not activate it.

After activation, check extension compatibility in a fresh project with the
intended host version. Both commands run locally without Azure credentials.

```sh
npx --no-install pm health --strict-exit --full --json
bunx --bun --no-install pm health --strict-exit --full --output-format toon
```

For a release check, install the candidate tarball in place of `pm-ado` in the
npm or Bun install command above and pin `@unbrained/pm-cli@<host-version>`.
After publication, repeat in a fresh project with `pm-ado@<published-version>`
and the same host. A successful project install lists all fourteen `ado` commands.
Strict health must then exit 0 with zero warnings. These verdict fields have
the same values in JSON and TOON.

```toon
ok: true
warning_count: 0
warnings_truncated: false
```

With `pm-ado@2026.11.25`, installation succeeds but strict health exits 1
and lists a legacy handler warning for each of the ten commands.

### Daily release

Configure the npm trusted publisher for `unbraind/pm-ado` with workflow file
`release.yml` and allow direct `npm publish`. Then set the `PM_RELEASE_APPROVED`
repository variable to `true`. Approval allows new releases only on `main` and
lets the release bot continue an approved publication on its version tag.
npm publisher authorization is configured in npm, and the pinned
workflow stops at its OIDC preflight if the publisher is missing.
[npm trusted publishing setup](https://docs.npmjs.com/trusted-publishers/#configuring-trusted-publishing)

Preparation is scheduled at 03:23 UTC.
Hourly reconciliation at minute 41 reads the current candidate and its
exact-head checks. The workflow requests protected auto-merge and uses npm
trusted publishing with OIDC provenance after verifying the merged candidate.

## Why this is not just another tracker bridge

Azure DevOps is the one major tracker whose write API is natively conflict-aware.
Work items are updated with a JSON Patch document, and that document may carry a
`test` operation asserting the current `System.Rev`:

```jsonc
[
  { "op": "test",    "path": "/rev", "value": 42 },
  { "op": "replace", "path": "/fields/System.State", "value": "Active" }
]
```

If another writer moved the item first, the **whole patch is rejected atomically**
rather than silently overwriting their edit. That is a compare-and-swap on a remote
tracker, and it is the primitive `pm` already organises itself around for multi-agent
work. Every other integration in this fleet performs last-write-wins updates and can
lose a concurrent edit. `pm-ado` does not have to, so it does not: **every** remote
update asserts a revision. Creation allocates its first revision on the server.

Three further Azure DevOps capabilities map onto `pm` primitives more directly than
Jira or Linear can express:

| Azure DevOps | `pm` | why it matters |
| --- | --- | --- |
| `System.Rev` plus the revisions endpoint | the append-only item history | a remote append-only log to reconcile against, instead of flattening to one `updated_at` |
| typed relations (`Parent`, `Child`, `Related`, `Duplicate`, `Predecessor`, `Successor`) | `parent` and dependency kinds | a real mapping rather than an ad hoc convention |
| the work item batch endpoint (200 sub-requests per call) | — | a project sync costs a handful of round trips, not hundreds: directly an agent's latency and token budget |

The relation mapper accepts only canonical work-item URLs from the configured
organization with positive, exactly representable IDs. Foreign organizations,
attachments, malformed URLs and imprecise IDs are reported as unmapped instead of
being linked to a different local item. The same-organization URL check follows
[Azure DevOps' work-item update and relation contract](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update?view=azure-devops-rest-7.1).

## Status

Under `pm ado`, the package registers `validate`, `import`, `export`, `sync`,
`artifact-plan`, `link-plan`, `link-apply`, `refresh-plan`, `resolve-plan`, `resolve-apply`, `move-preview`,
`sprints`, `triage` and `contract`. The sync commands use the host SDK for item mutations, expanded batch
reads, revision-checked updates, typed relation adapters and a dedicated base
snapshot for per-field three-way reconciliation. Conflicts have structured
receipts and nonzero exits; dry-run previews perform no item or remote writes.

[Sync command usage, field maps and conflict semantics](docs/sync.md) document the
implemented behavior and preservation boundaries. The command suite is accepted
against a local Azure REST contract server and real disposable pm trackers.
**Live Azure acceptance is pending organization credentials.** The
[package epic](.agents/pm/epics/pm-ado-g4v1.toon) remains open.

See [typed relation usage and semantics](docs/typed-relations.md) for the SDK API,
custom mappings, preservation rules and offline acceptance evidence.

This repository is tracked with `pm` and gated by
the same mandatory quality gates as the rest of the fleet: 100% independent Istanbul statement coverage and 100% measured Node V8
lines, branches and functions, a 100% docstring gate, CodeQL, and a
publish-attestation gate that refuses a release whose `npm publish` would run without
`--provenance`. The coverage gate runs the whole suite under Node V8 coverage.
It gives each of the two seeded sync stress cases its own worker and runs each
case once. A second pass collects independent AST statement coverage from the
other tests over the same required source inventory. The gate rejects missing
or invalid counters even at a zero threshold and compares merged counters
without rounding. [Statement-coverage evidence](docs/statement-coverage.md)
describes the reports and the regression cases. These local checks do not
establish live Azure integration or release approval.

Publishing to npm is **deliberately gated** behind `PM_RELEASE_APPROVED`, as it is for
every new package in this fleet, until the repository is approved as carrying no
private data in its entire history.

## Configuration

| variable | meaning |
| --- | --- |
| `ADO_ORG_URL` | e.g. `https://dev.azure.com/your-org` |
| `ADO_PROJECT` | the project name or ID |
| `ADO_TOKEN` | a personal access token with Work Items (read & write) |

A credential preflight aborts a network-mutating command **before** any store read or
remote call when these are absent, so a missing token fails fast instead of half way
through a sync.

## Licence

MIT — see [LICENSE](./LICENSE).

## Project field-contract discovery

Run `pm ado contract --project Example --type Task --check-tracker --json` before
planning a sync. The project must be selected explicitly; `ADO_PROJECT` is not a
fallback for discovery. Set `ADO_ORG_URL` and `ADO_TOKEN` with **Work Items read**.
Omit `--type` to discover every project type, including custom and disabled types;
use it to keep agent output small. The host renders JSON or compact TOON
(`--output-format toon`). The command returns metadata without work item bodies.

The typed `discoverProjectContract` SDK export returns writable/read-only fields,
required/allowed/default values, dependent fields, states, relation capabilities
and mapping incompatibilities. `--check-tracker` reads a complete certified SDK
snapshot and aggregates incompatible values/types. With `--type`, enabled items
of other remote types are counted in `skipped_items`; unknown/disabled types
still produce incompatibilities. `checked_items` counts assessed items. It shares
the existing sync field conversions and state maps (`ADO_STATUS_MAP`, `ADO_EXPORT_STATE_MAP`).
Discovery uses only GET requests and makes no item/history/settings mutations.
The host may populate disposable derived read caches.

`ok` means discovery succeeded; `compatible` means no known mapping issue was
found. Effective field/link write ACLs and conditional process rules remain
**unknown**: relation `enabled`/`editable` flags do not grant caller permissions.
Have a project administrator verify these before authorizing writes. Discovery
is an explicit pre-planning step; it does not change the existing sync commands.

Save the returned fingerprint and pass `--expect-fingerprint <sha256>` on a fresh
discovery to refuse schema drift. Permission, scope, schema and configuration
failures return typed codes plus remedies. SDK schema/tracker read failures use
`remote_failure`, not a configuration remedy. Shell exits are 2 (configuration),
3 (metadata/permission/network), or 4 (schema drift). Mapping incompatibilities
are successful diagnostic results; inspect `compatible` before planning.
See the [SDK and CLI example](docs/field-contracts.md).

## Preview area and iteration moves

`pm ado sprints --project Example --team "Platform Team" --json` shows team
iterations and areas alongside open-item counts based on paths from the last
sync. When a current sprint and leftovers exist, it supplies a POSIX
`move-preview` command. [Team sprint report and SDK usage](docs/team-sprints.md)
describe filtering, limits and remedies.

`pm ado move-preview --project Example --items example-a,example-b --iteration-path 'Example\Release' --json`
validates an explicit linked backlog through the existing field contract and
Azure revision-checked `validateOnly` requests. Rows report allowed/refused
decisions with remedies for inherited permission denials and conditional rules.
Direct relation boundaries show downstream classification scope; links remain
preserved. No apply option is exposed. Limits are 50 items, 200 direct links and
56 requests; JSON and TOON output omit item bodies and remote error messages.
See the [SDK/CLI example and limits](docs/move-simulator.md).

Durable creation recovery and conditional local publication are described in
[Sync recovery](docs/sync-recovery.md), including the fail-closed ambiguous
create-dispatch boundary.

## Without git

Guarded sync requires the SDK module link created by `pm package install`. Manually
removing it produces an explicit dependency refusal; read-only refresh still works.

`ado validate`, `ado contract`, `ado import`, `ado export`, `ado sync`,
`ado move-preview`, `ado resolve-plan`, `ado resolve-apply`, `ado refresh-plan`,
`ado artifact-plan`, `ado link-plan`, `ado link-apply`, `ado sprints` and `ado triage` work in plain trackers without git. Network operations
still need Azure configuration. Contract discovery requires an explicit project.
Release, changelog and GitHub workflows need a git checkout.

## Resolve field conflicts at their saved revisions

`pm ado resolve-plan --item <id> [--save]` returns compact base/local/remote
field digests. Review and add explicit `local`/`remote` choices, then use
`pm ado resolve-apply --artifact decision.json` or `--plan <core-plan-id>`.
Changed local document hashes or Azure revisions refuse; successful replay adds no additional Azure PATCH or resolution history event; it can still publish local agreement metadata.

## Concurrency

Sync is forward-only. Before each pm write it re-reads SDK-normalized target
fields and checks the saved plan state and native history. A changed item stops
that item and dependent work with `ADO_CONFLICT`, `kind: sync_conflict`, and
item/field/base/current evidence. Completed writes stay durable. Neither sync
nor relation import rolls them back, so rollback cannot overwrite a peer or
restore an invalid parent cycle. Obsolete local intents are discarded with a
recognized history reason; subsequent import/export/sync re-plans current state.
A fresh import and its dry-run also refuse fields edited locally since the agreed
base; retrying does not force a peer's status or title back to Azure's value.
Use the reviewed resolution choices above to choose a conflicting remote value.
An absent or partial base never authorizes overwriting a locally edited or unknown-ancestry field; native birth proof may initialize untouched fields during first import.

On SDK hosts exposing `withExpectedItemRevisions` (2026.11.4 onward), each
native lifecycle dispatch also binds the SDK's canonical hash of the saved
decision document. The SDK checks it under the item write lock and advances it
past the operation's own writes. A separate process changing that document in
the final read/write interval is refused before mutation. The guard covers
the whole document, including fields the Azure update does not write, and an
unchecked dispatch cannot report success.

Older supported hosts keep the previous pre/post history detection behavior;
they do not acquire a locked revision guard. Content hashes are not monotonic:
fixed-clock ABA and history-only events still need the separate history checks,
and an event in the final interval can be detected only after dispatch. No
rollback runs. This is not full serializable isolation or a transaction spanning
Azure and pm. The pinned 2026.11.4 acceptance uses filesystem storage without
storage overrides; native database backends and the later SDK storage-override
corrections require separate conformance evidence. See the
[remaining backend acceptance work](docs/sdk-adoption.md#remaining-backend-roadmap).

Tests guarantee no rollback overwrites a peer, SDK hierarchy validation remains
active, no rollback creates cycles, and stale intents never require manual
repair. The crash/peer boundary matrix runs real no-git trackers and second OS
processes. `npm run test:native-precondition` checks fixed-clock edits before
native dispatch. The history-fence suite separately checks ordinary OS-process
writes during dispatch, native lifecycle transitions and retries.

Resolution outbox intents resume settlement after a post-PATCH lease or write failure.
Saved resolution plans retain an opaque scope reference instead of organization/project
configuration.
The [SDK, portable artifact example and refusal remedies](docs/conflict-resolution.md)
describe the lease and cross-system recovery boundaries. Requires pm CLI
2026.10.23 or newer.

## Sparse refresh plans

`pm ado refresh-plan --fields title,status,relations --json` reads current Azure
revisions and compiles sparse, 200-item follow-up batches with costs and complete
field accounting. Exact revision matches reuse saved base fields; omitted rows
remain unavailable. The SDK and CLI never mutate either tracker.

See the [typed SDK example, limits and remedies](docs/sparse-refresh.md). This
command works in a plain tracker without git and includes every configured status.

## Triage linked work items

```sh
pm ado triage --pm-path .agents/pm --json
pm ado triage --pm-path .agents/pm --after '<next_cursor>' --output-format toon
```

Omit `--items` to survey the tracker for work that needs attention. The default
view counts items in agreement and omits their rows. Use `--include-agreement`
to see the full view, or set `includeAgreement: true` in the SDK options.
Comma-separated exact pm IDs passed to `--items` always get a row, including
items in agreement and unlinked items. The tracker-wide views count unlinked
items separately and show those with pending intents. The identity index checks
for duplicates across the entire tracker. The SDK export is
`observeTriage(pmRoot, pm, config, transport, options)`.
If SDK callers pass `maps`, set the same `ADO_STATUS_MAP` and
`ADO_EXPORT_STATE_MAP` overrides in the shell before using the emitted commands.
The commands take their mappings from that environment.

Triage uses the host-linked SDK's pagination and output fitting APIs, verified
with pm CLI 2026.12.15.

| Class, in display order | Evidence |
| --- | --- |
| `invalid_identity` | The sync identity index found a duplicate, invalid Azure ID or foreign scope. |
| `unfinished_intent` | A local sync or resolution marker or a scoped active outbox record remains. |
| `conflict` | Sync refuses a difference on a witnessed field, including a remote relation removal its additive import cannot apply. |
| `unavailable` | Azure did not return the ID (`not_returned_by_azure`). The work item may be deleted, moved, or hidden from the current token. |
| `incomplete` | The revision predates a local witness, required Azure fields are absent, field evidence is unusable, or a relation could not be mapped. |
| `no_base` | The shared agreement base lacks at least one mapped field. |
| `both_changed` | The remaining differences include fields to pull and fields to push. |
| `pm_changed` | All remaining differences point from pm to Azure. |
| `azure_changed` | All remaining differences point from Azure to pm. |
| `unlinked` | An explicitly selected item has no Azure link or pending intent. |
| `agreement` | Every mapped field has a base and the current mapped values agree. |

Rows carry the last acknowledged Azure base revision, the number of witnessed
fields, and any per-field revisions that differ from that base revision. They
also carry the locally observed native history head hash and the current Azure
revision where available. Differences list field names. The next command opens
a scalar decision plan, previews an exact-Azure-ID sync, or inspects the local
item and its stored Azure coordinates. An unavailable item points to `pm get`
so the stored URL and revision can be checked. Agreement rows have
`next_action: null` because no action is needed. Sync still checks the graph
and write preconditions when planning a change. If a local status to push has
no Azure mapping, `missing_export_state_map` points to local inspection and a
remedy naming `ADO_EXPORT_STATE_MAP`. Conflicting status aliases exit 2.

Triage counts active PATCH records only when the current linked revision and
field witnesses make them eligible for sync recovery or archival. A create
record stays relevant until its local link, base and revision have been
published. If the pm item links elsewhere by then and no pm item owns the
created work item, the row reports `unlinked_creation` and names its Azure ID, as
long as Azure still returns it from the configured project. Sync dry runs read the journal and may read Azure revision evidence.
They leave authoritative tracker and journal files and directory modes intact.
They take no write lease and archive no records. The pm SDK may maintain
disposable derived read caches.

Each page rereads the selection, so P pages cost `P × ceil(N / 200)` expanded
Azure batch reads, plus P project lookups for a project GUID when N is positive,
where N counts unique, valid linked IDs selected for reading. A GUID lookup
requires Project and Team read access. A recorded creation that no pm item owns
adds one batch read, and one more lookup for a project GUID. Both Azure operations are reads,
including the HTTP POST to the work-items batch endpoint. Triage takes no write
lease and leaves authoritative tracker, history and outbox files unchanged.

Rows sort by class then pm ID. The default page limit is 20 and the maximum is
100, with an SDK whole-row output budget. Totals cover the complete selection.
The omission receipt uses `agreement_rows` with `--include-agreement` for
agreements hidden by the view, and `remaining_rows` with `--after <next_cursor>`
for later pages. `omitted_rows`, `has_more` and the cursor apply to the chosen
view. Continue with the same selection and view. Evidence changes invalidate
the cursor. A survey where all linked items agree has zero default rows and
reports the count in `totals.agreement`.

Conflicts and other item findings exit 0. Invalid usage exits 2, a failed read
or a returned item from another Azure project exits 3, and a stale cursor exits
4. In TOON, the host may encode arrays and objects as table cells and abbreviate
an empty omission receipt as `complete`.

Complete JSON stdout on the local contract fixture with 204 linked items and
three items needing attention:

| Route | Pages | JSON bytes | Azure reads |
| --- | ---: | ---: | ---: |
| `refresh-plan`, `sync --dry-run`, and `resolve-plan` for the one conflict | 3 command outputs | 40,641 | 6 |
| `triage` | 1 | 2,127 | 2 |
| `triage --include-agreement` | 11 | 85,968 | 22 |

The full view used more bytes and reads than the three-command route. The
default view finished on its first page and counted 201 agreements in its totals.
This excerpt is from its first row:

```toon
pm_id: fixture-triage-3
ado_id: 3
base_rev: 1
remote_rev: 2
differing_fields[1]: title
class: conflict
next_action: pm --pm-path .agents/pm ado resolve-plan --item fixture-triage-3
```

Reproduce the measurement after `npm run build`.

```sh
node --test --test-concurrency=2 --test-name-pattern="^triage measures" test/sync.test.ts
```

## Inspect linked pull requests and pipeline builds

With `ADO_ORG_URL`, `ADO_PROJECT` and an `ADO_TOKEN` with **Work Items read**,
inspect up to 20 exact pm IDs already linked by import, export or sync.

```sh
pm ado artifact-plan --items example-a,example-b --json
pm ado artifact-plan --items example-a --output-format toon
```

The same preview is available to SDK consumers as
`observeArtifactPlan(pm, config, transport, ["example-a", "example-b"])`.
It checks the complete PM identity index, then reads expanded relations in one
Azure work-items batch. A GUID in `ADO_PROJECT` adds one project lookup and
requires **Project and Team read** access for artifact plans and generated sync
queries. Each row reports the PM ID, Azure work-item ID, observed
revision and up to 10 distinct links ordered by kind and canonical coordinates.
A pull request includes its project, repository and PR IDs. A build includes its
run ID and distinguishes `build`, `found_in_build` and `integrated_in_build`.
The receipt omits item bodies, raw URLs and link comments.
[Azure artifact link types](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/artifact-link-types/list?view=azure-devops-rest-7.1) ·
[Azure PR artifact IDs](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/get-pull-requests?view=azure-devops-rest-7.1)

Inspect `complete` before interpreting an empty link list. `rev: null` means
Azure omitted the work item. `omitted_links`, `invalid_links` and
`unsupported_links` count capped, malformed and other artifact links. An
incomplete receipt still returns the available evidence. Invalid configuration
or ambiguous identity exits 2. A failed tracker or Azure read, including a
returned work item from another project, exits 3 with a sanitized remedy.

The command only reads both trackers. The receipt describes associations at the
observed work-item revision. PR merge state, build results and classic release
links require separate evidence.

## Attach pull requests and builds to a work item

Use an Azure token with **Work Items read and write** access for this workflow.
A GUID in `ADO_PROJECT` also requires **Project and Team read** access. Plan
against the exact PM ID of an existing item linked to the configured project.
Review the plan's observed revision, digest and per-reference `add` or
`present` actions before applying the JSON file.

```sh
pm ado link-plan example-a --refs '[
  {"kind":"pull_request","project_id":"01234567-89ab-cdef-0123-456789abcdef","repository_id":"fedcba98-7654-3210-fedc-ba9876543210","id":17},
  {"kind":"build","id":41},
  {"kind":"found_in_build","id":42},
  {"kind":"integrated_in_build","id":43}
]' --json > links.json
pm ado link-apply --artifact links.json --dry-run --json
pm ado link-apply --artifact links.json --json
```

Provide up to 20 references. Pull request coordinates can name another project
in the same organization. Azure artifact existence is not checked. Link apply
appends missing links in one revision-checked PATCH and preserves existing
relations. Sync does not attach or remove artifact links.

A `revision_conflict` means the work item changed before the PATCH could
apply. Make and review a fresh plan. Changing the Azure token or project
also requires a fresh plan. Reapplying a satisfied plan reports
`present` for all requested links without sending a PATCH. When a PATCH
response is lost, the command reads the work item once. If that read cannot
confirm every link, `unknown_outcome` means you should run `link-plan` to
inspect the current state before deciding whether to apply again.

The SDK offers `planArtifactLinks(pm, config, transport, pmId, refs)` and
`applyArtifactLinks(pm, config, transport, plan[, dryRun])`. They return
`LinkPlan` and `LinkReceipt` respectively, and throw `LinkRefusal` with a
stable `LinkRefusalCode`. See the [artifact link contract](docs/typed-relations.md#artifact-links).

## Empty prepared releases

Historical changelog generation and checking explicitly use `--include-empty`.
This preserves a truthful `No changes.` section for an already prepared version
whose only intervening changes were tracker synchronization, such as 2026.10.29.
The section is generated from the tracker; open work is never relabeled as
shipped to fill it. This option does not approve publication or dispatch a release.

## Code quality

Run `npm run lint` and `npm run duplication` to check authored TypeScript with
the fleet policies provided by `pm-ops`. The duplication gate requires zero
clone pairs at the fleet's 50-token minimum. Both checks run before the build
in `npm run ci:quick` and `npm run release:check`.
