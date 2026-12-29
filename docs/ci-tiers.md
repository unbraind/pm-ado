# Fleet CI v2

Required checks remain `test (22)` and `test (26)`. PRs and dispatch use
GitHub-hosted runners, quick deterministic seed prefixes, cancellation and 30-minute
job limits. The job target is about 18 minutes. Both Node jobs use `test:ci`
to defer the longest sync boundary matrices, mapping sweep and two seeded
models to the existing full-depth validation. Ordinary `npm test` still
selects the whole suite.

Main pushes, dispatch and nightly 02:41 UTC run four distinct deep jobs
on Node 22/26 × npm/Bun, one release gate each, with 120-minute limits and scale 3.
The npm gates run at full depth. The Bun gates start the same Node, so they run
every step and test file at quick depth, with the same coverage thresholds.
The Deep job target is about 90 minutes.
The local pool is used unless PM_LOCAL_DEEP is off. Local npm cache is persistent;
Bun is preinstalled and its version is logged.

Each npm leg runs the 512 sequences of the two-sided model and the 500-sequence
import/export/sync model once at full depth. Four tests share the 512 sequences,
because each sequence adds to the history of the item and makes the next one slower.
Each of these tests starts in its own V8 worker. The independent Istanbul statement pass runs the other tests in a
serial shard that shares the two-worker queue with native V8. It can start as
soon as the shorter model finishes. Both package managers use the same source
inventory and 100% thresholds. [Coverage reports and enforcement](statement-coverage.md).

Daily Release prepares at 03:23 UTC and reconciles release intent hourly at
minute 41. The pinned pm-ops caller uses `release:check:quick` for preparation
with npm and Bun. Run it from a checkout with `npm run release:check:quick` or
`bun run release:check:quick`. The launcher selects quick model depth for the
complete release gate, including when npm uses the default Windows shell. The
Windows CI job runs a small release probe through the same launcher and tests
the tracked coverage and packed-install commands with lightweight fixtures under
the pinned PM runner's default Windows shell. The coverage link sets quick depth
in PM metadata and clears `NODE_OPTIONS` (including Windows case aliases) in
the launcher before npm starts. The packed link keeps the
1,200-second test deadline after typechecking and the 1,260-second PM limit for
the whole command. Keep new linked-test environment settings in PM metadata
instead of shell assignments.
Publication verifies the merged tree against the prepared artifact.
Ordinary workflow tests exercise the local caller. The publish attestation gate
also checks the immutable upstream workflow source.

| Check | PR Node 22 | PR Node 26 | Docs/tracker only (both) | Deep (each matrix leg) |
| --- | --- | --- | --- | --- |
| npm ci, strict pm health and merge drivers | install | yes | yes | yes |
| Build and committed dist drift | yes | yes | — | yes |
| Tests / property sequences | quick | quick | applicable docs suites | full |
| Typecheck, docstrings | — | release gate | — | release gate |
| Coverage (100% statements/lines/branches/functions) | — | — | — | full |
| Production audit and pack dry run | — | yes | pack dry run | yes |
| Changelog consistency | — | yes | yes | yes |
| Publish attestation / tracker-derived changelog date | via tests | yes | date verifier | yes |
| Native monotonic precondition probe | — | yes | — | yes |
| Identity audit | via tests | via tests | yes | via tests |
| SDK docs, tracker-linked selectors and license contracts | via tests | via tests | yes | via tests |
| Public API contracts | via tests | via tests | — | via tests |
| Packed npm/global/npx/Bun/global/bunx/copied extension acceptance | via tests | via tests | — | via tests |
| Bun graph smoke | — | yes | — | yes |
| CodeQL (not required) | separate workflow, code paths | separate workflow | filtered | main code paths + unchanged weekly schedule |

The docs path includes SDK documentation tests, tracker-command audits, package dry run and release/license contracts, in addition to identity and changelog.
The Node 26 job runs lint through `ci:quick`. Packed acceptance exercises Bun
and bunx installation paths. The extra smoke installs the graph. Test depth
defaults to full. Quick depth uses one tenth rounded up, at least 25, retaining
seed order. Small exhaustive matrices
and product size boundaries are unchanged. Scaled packed watchdogs validate a
finite positive factor before launching children and round up milliseconds.
The adversarial URL timing check is a harness regression budget, not a product SLA.

Owner measurement: 39,929 fleet runner-minutes in 24 h; median PR wall time
45–90 min including about 28 min queueing. New timings are pending PR execution;
full depth is deliberately not run on the overloaded development host.
Supersedes wave-1 PR #109; that PR remains open. Companion: pm-cli-website-dyhg.

## Measurements

### CI headroom baseline

On release PR #191, attempt 2 cancelled Node 22 at 30m06s while Node 26
passed in 13m38s. The Node 22 rerun passed in 18m18s.
[Release CI attempts](https://github.com/unbraind/pm-ado/actions/runs/49449346654/attempts/2).

The final #188 PR run has the same tree as the merge at `4750a47`. Job times
are start-to-completion. File figures sum the reported durations of top-level
tests, including their subtests, so file figures from overlapping workers
need not add up to elapsed job time.
[Final #188 quick run](https://github.com/unbraind/pm-ado/actions/runs/49494942427).

| Quick job | Elapsed | `sync.test.ts` | Selected stress cases | Next slowest file, `packed-install-shapes.test.ts` |
| --- | ---: | ---: | ---: | ---: |
| Node 22 | 27m25s | 24m00s | 18m44s | 2m44s |
| Node 26 | 20m29s | 17m13s | 13m24s | 2m14s |

The #188 Deep dispatch used the same test and workflow code as the merge.
The first main run after the merge was superseded by a tracker-only merge
before its coverage timers completed. Figures from the #188 dispatch show
the job timestamps and the reported test and statement pass durations.
[#188 CI Deep run](https://github.com/unbraind/pm-ado/actions/runs/49479889745)
and [superseded main run](https://github.com/unbraind/pm-ado/actions/runs/49500830848).

These times are from before 29 December 2026, when the Bun gates still ran at full depth.

| Deep job | Elapsed | 512-sequence test | 500-sequence test | Serial statement pass |
| --- | ---: | ---: | ---: | ---: |
| Node 22 / npm | 61m10s | 43m13s | 10m21s | 16m29s |
| Node 22 / Bun | 99m43s | 71m38s | 17m00s | 26m23s |
| Node 26 / npm | 65m44s | 48m12s | 11m13s | 16m42s |
| Node 26 / Bun | 68m46s | 49m41s | 11m38s | 18m10s |

### Original hosted Deep measurements

The first GitHub-hosted run before model sharding had these elapsed job times,
measured from job start to completion. The native V8 pass alone took about
104 minutes on Node 22/npm. [CI Deep run 49360381299](https://github.com/unbraind/pm-ado/actions/runs/49360381299).

| Matrix leg | Elapsed | Outcome |
| --- | ---: | --- |
| Node 22 / npm | 120m16s | Timed out |
| Node 22 / Bun | 120m15s | Timed out |
| Node 26 / npm | 84m07s | Passed |
| Node 26 / Bun | 120m15s | Timed out |

### Earlier PR measurements

Initial quick PR run 43757691680 failed the publish verifier after 12m54s
(Node 26) and 13m26s (Node 22), measured from job creation to completion.
The verifier refuses dynamic command executables; deep now uses explicit
conditional npm and Bun steps, each matrix job still executing exactly one gate.
The unchanged verifier and its eight tests pass locally after this correction.
Final-head CI is pending.

| Corpus | Quick PR Node 26 | Full previous main Node 26 |
| --- | --- | --- |
| Sync model (50 / 500) | 19.00 s | 571.86–655.41 s |
| Two-sided model (52 / 512) | 47.11 s | 2052.45–2352.34 s |
| Packed acceptance (unchanged scenarios) | 119.12 s | 150.44–178.52 s |

These are different runs, with different contention, rather than controlled
hardware comparisons. Full depth was not run locally. Local strict health has
an existing managed-extension host version mismatch, tracked separately; hosted
strict health passed. Final quick coverage and the full deep matrix remain
uncertified until their workflows complete.
