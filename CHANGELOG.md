# Changelog

## 2027.1.1 - 2027-01-01

### Fixed

- Resolving a conflict records unknown although the project has a default author ([pm-ado-project-author](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-project-author.toon))

### Other

- Make the pm-ado README runnable from a fresh project ([pm-ado-readme-walk](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-readme-walk.toon))

### Dependencies

- Bump jscpd ([#258](https://github.com/unbraind/pm-ado/pull/258))

## 2026.12.31 - 2026-12-31

### Fixed

- Release checks stop at jobs that call another workflow ([pm-ado-called-release-workflows](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-called-release-workflows.toon))

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#255](https://github.com/unbraind/pm-ado/pull/255))
- Bump the pm-github-workflows group with 2 updates ([#254](https://github.com/unbraind/pm-ado/pull/254))
- Bump minimatch from 11.0.12 to 11.0.31 ([#253](https://github.com/unbraind/pm-ado/pull/253))

## 2026.12.30 - 2026-12-30

### Fixed

- Run the Bun gate of CI Deep at quick depth ([pm-ado-quick-bun-gate](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-quick-bun-gate.toon))
- One test takes 90 of 110 minutes in CI Deep ([pm-ado-two-sided-model-in-parts](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-two-sided-model-in-parts.toon))
- A pull that changes and closes an item reports a conflict with new pm versions ([pm-ado-single-closure-event](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-single-closure-event.toon))

## 2026.12.29 - 2026-12-29

### Added

- Inspect Azure PR and pipeline links from linked pm items ([pm-ado-artifact-evidence](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-artifact-evidence.toon)) (recorded late, declared release v2026.11.19)

### Fixed

- Cover the coverage runner fallback with Node options set ([pm-ado-coverage-node-options](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-coverage-node-options.toon)) (recorded late, declared release v2026.11.20)
- Daily Release repeats multi-hour sync validation ([pm-ado-release-duration](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-release-duration.toon)) (recorded late, declared release v2026.11.29)
- Install the pinned release npm into a job-local prefix ([pm-ado-lmey](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-lmey.toon)) (recorded late, declared release v2026.11.19)
- Node 26 hosted quick gate repeats exhaustive coverage suites past the job deadline ([pm-ado-node26-timeout](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-node26-timeout.toon)) (recorded late, declared release v2026.11.17)
- Scheduled GitHub sync privacy preflight refuses the plan over absolute host paths in a mirrored item comment ([pm-ado-z51z](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-z51z.toon)) (recorded late, declared release v2026.11.25)

### Other

- Adopt pm-cli 2026.11.24 host-aligned SDK behaviour ([pm-ado-sdk-host-alignment-1122](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-sdk-host-alignment-1122.toon)) (recorded late, declared release v2026.11.25)
- Close delivered pm items and reserve in progress for active work (2026-10-24) ([pm-ado-rku1](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-rku1.toon)) (recorded late, declared release v2026.10.26)
- Use the unbrained commit identity ([pm-ado-identity-unbrained](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-identity-unbrained.toon)) (recorded late, declared release v2026.11.20)
- Tell pm which options a command needs ([pm-ado-needed-options](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-needed-options.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#244](https://github.com/unbraind/pm-ado/pull/244))

## 2026.12.28 - 2026-12-28

### Other

- Describe the declarations that the docstring check did not see ([pm-ado-docstrings-after-interfaces](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-docstrings-after-interfaces.toon))

## 2026.12.27 - 2026-12-27

No changes.

## 2026.12.26 - 2026-12-26

### Other

- Test partly stored closes with pm CLI 2026.12.24 and newer ([pm-ado-close-phase-tests](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-close-phase-tests.toon))

## 2026.12.25 - 2026-12-25

No changes.

## 2026.12.24 - 2026-12-24

### Added

- Plan and attach Azure PR and build references at a checked revision ([pm-ado-artifact-link-write](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-artifact-link-write.toon))
- Discover team sprint and area mappings before batch moves ([pm-ado-team-sprint-mapping](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-team-sprint-mapping.toon))
- Triage Azure drift and conflicts across selected pm items ([pm-ado-bulk-triage](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-bulk-triage.toon))

### Fixed

- Node 26 Deep release gates fail branch coverage in sync.ts after \#228 ([pm-ado-github-5532dc4b9a65-230](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-230.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#234](https://github.com/unbraind/pm-ado/pull/234))
- Bump the dependencies group across 1 directory with 3 updates ([#220](https://github.com/unbraind/pm-ado/pull/220))
- Bump the codeql-action group with 2 updates ([#226](https://github.com/unbraind/pm-ado/pull/226))
- Bump the pm-github-workflows group with 2 updates ([#227](https://github.com/unbraind/pm-ado/pull/227))
- Bump the pm-toolchain group with 2 updates ([#225](https://github.com/unbraind/pm-ado/pull/225))

## 2026.12.23 - 2026-12-23

### Other

- Test the release caller contract, not the pm-ops workflow internals ([pm-ado-release-caller-contract](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-release-caller-contract.toon))

## 2026.12.22 - 2026-12-22

### Dependencies

- Bump pm-ops ([#221](https://github.com/unbraind/pm-ado/pull/221))

## 2026.12.19 - 2026-12-19

### Fixed

- CI Deep never completes: the suite runs twice and two seeded model tests take about 30 minutes per pass ([pm-ado-github-5532dc4b9a65-184](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-184.toon))

## 2026.12.18 - 2026-12-18

No changes.

## 2026.12.17 - 2026-12-17

### Other

- Restore published release dates from their original tags ([pm-ado-vv26](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-vv26.toon))

### Dependencies

- Bump pm-ops from 2026.12.13 to 2026.12.14 in the pm-toolchain group ([#213](https://github.com/unbraind/pm-ado/pull/213))
- Bump the pm-github-workflows group with 2 updates ([#209](https://github.com/unbraind/pm-ado/pull/209))
- Bump the codeql-action group with 2 updates ([#207](https://github.com/unbraind/pm-ado/pull/207))
- Bump pm-ops ([#208](https://github.com/unbraind/pm-ado/pull/208))

## 2026.12.16 - 2026-12-16

### Fixed

- Follow-ups from \#188: witnessed-PATCH history reads, stable replay snapshot, recovery doc wording, test watchdog ([pm-ado-github-5532dc4b9a65-193](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-193.toon))
- Quick CI test job takes up to 28 of its 30 minutes and timed out on release PR \#191 ([pm-ado-github-5532dc4b9a65-192](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-192.toon))
- Isolate the empty-release changelog fixture from Daily Release re-prepare date pins ([pm-ado-07rz](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-07rz.toon))

### Other

- Prune or archive settled PATCH intents so sync recovery cost stops growing with every PATCH ([pm-ado-04v5](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-04v5.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 2 updates ([#196](https://github.com/unbraind/pm-ado/pull/196))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml from 2026.12.06 to 2026.12.11 ([#204](https://github.com/unbraind/pm-ado/pull/204))
- Bump the dependencies group with 2 updates ([#197](https://github.com/unbraind/pm-ado/pull/197))

## 2026.12.14 - 2026-12-15

### Fixed

- Adopt the canonical fleet ESLint and duplication gates ([pm-ado-quality-gates-165](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-quality-gates-165.toon))
- Adapt the empty-release fixture to pm-changelog's pending-only check contract ([pm-ado-github-5532dc4b9a65-154](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-154.toon))
- Make coverage and packed-install diagnostic test links portable ([pm-ado-github-5532dc4b9a65-151](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-151.toon))
- Quick-depth release verifier uses a POSIX-only environment assignment in npm scripts ([pm-ado-github-5532dc4b9a65-146](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-146.toon))
- Use canonical command registration for strict extension health ([pm-ado-github-5532dc4b9a65-137](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-137.toon))
- Published pm-ado 2026.11.25 registers legacy handler aliases that fail strict PM CLI verification ([pm-ado-github-5532dc4b9a65-136](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-136.toon))
- Audit linked Node test selectors and verify relation recovery ([pm-ado-vj0q](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-vj0q.toon))
- Closeout records gap-reporting PR \#16 as statement-enforcement delivery instead of \#19 ([pm-ado-github-5532dc4b9a65-33](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-33.toon))

### Closed

- Closed: Daily gated issue sync is failing ([pm-ado-github-5532dc4b9a65-141](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-141.toon))
- Closed: PR97 SDK update fails typecheck: update-shaped pmFields result passed to create ([pm-ado-github-5532dc4b9a65-98](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-98.toon))
- Closed: Changelog check adds an empty Unreleased section and blocks otherwise passing PR gates ([pm-ado-github-5532dc4b9a65-90](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-90.toon))
- Closed: Release timeout asks for workflow approval after automatic approval succeeded ([pm-ado-github-5532dc4b9a65-84](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-84.toon))
- Closed: PR46 native-claim fixture fails build:test: GetItemProjection passed to ItemMetadata helper ([pm-ado-github-5532dc4b9a65-67](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-67.toon))
- Closed: PR46 history-fence revision fails terminal reconciliation and seeded assignee-preservation gates ([pm-ado-github-5532dc4b9a65-60](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-60.toon))
- Closed: PR46 passes712 tests but fails unchanged branch-coverage gate at99.36% ([pm-ado-github-5532dc4b9a65-59](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-github-5532dc4b9a65-59.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#182](https://github.com/unbraind/pm-ado/pull/182))
- Bump @types/node ([#183](https://github.com/unbraind/pm-ado/pull/183))

## 2026.12.12 - 2026-12-12

### Fixed

- Keep the coverage gate's statement-counter environment in pinned changelog hook tests ([pm-ado-zrac](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-zrac.toon))

## 2026.12.11 - 2026-12-11

### Other

- Use pm-ops' shared changelog date verifier export ([pm-ado-shared-changelog-date](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-shared-changelog-date.toon))

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#175](https://github.com/unbraind/pm-ado/pull/175))

## 2026.12.10 - 2026-12-10

### Dependencies

- Bump @unbrained/pm-cli ([#171](https://github.com/unbraind/pm-ado/pull/171))

## 2026.12.9 - 2026-12-09

### Dependencies

- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#168](https://github.com/unbraind/pm-ado/pull/168))
- Bump the pm-github-workflows group with 2 updates ([#167](https://github.com/unbraind/pm-ado/pull/167))
- Bump the pm-toolchain group with 2 updates ([#169](https://github.com/unbraind/pm-ado/pull/169))

## 2026.12.8 - 2026-12-08

No changes.

## 2026.12.6 - 2026-12-06

No changes.

## 2026.12.3 - 2026-12-03

No changes.

## 2026.11.29 - 2026-11-29

No changes.

## 2026.11.26 - 2026-11-26

No changes.

## 2026.11.25 - 2026-11-25

No changes.

## 2026.11.20 - 2026-11-20

No changes.

## 2026.11.19 - 2026-11-19

No changes.

## 2026.11.17 - 2026-11-17

### Fixed

- Adopt decision-bound native revision guards for Azure lifecycle writes ([pm-ado-sdk-history-fence](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-sdk-history-fence.toon))

### Other

- Migrate pm-toolchain PR 87 to the November 4 SDK contract ([pm-ado-toolchain-1104](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-toolchain-1104.toon))
- Finish the pm-github 2026.11.15 caller pin gates ([pm-ado-pmgh-pin-1115](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-pmgh-pin-1115.toon))
- Adopt pm-cli option contract and current pm-toolchain ([pm-ado-option-contract-1114](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-option-contract-1114.toon))

## 2026.11.5 - 2026-11-05

No changes.

## 2026.11.4 - 2026-11-04

### Changed

- Use SDK settings-aware item reads and guarded sync persistence ([pm-ado-sdk-adoption](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-sdk-adoption.toon))

## 2026.11.2 - 2026-11-02

### Fixed

- The daily release generated its changelog with a drifted copy of the generator flags and its own check refused it ([pm-ado-r5ps](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-r5ps.toon))
- Restore the prepared 2026.10.29 release notes ([pm-ado-release-notes-1029](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-release-notes-1029.toon))

## 2026.10.29 - 2026-10-29

No changes.

## 2026.10.28 - 2026-10-28

### Added

- Compile sparse Azure refresh plans with explicit field accounting ([pm-ado-sparse-refresh](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-sparse-refresh.toon))

### Other

- Stop Hound from linting generated dist/ output ([pm-ado-hound-generated-dist](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-hound-generated-dist.toon))

## 2026.10.26 - 2026-10-26

### Breaking Changes

- Map typed work item relations onto pm parent and dependency kinds in both directions ([pm-ado-1zuu](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-1zuu.toon))
- Reject cross-organization and imprecise Azure DevOps relation targets ([pm-ado-ns93](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-ns93.toon))

### Added

- Resolve sync conflicts with revision-bound portable field decisions ([pm-ado-4x3u](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-4x3u.toon))
- Discover Azure project field contracts before planning sync ([pm-ado-field-contracts](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-field-contracts.toon))
- Preview Azure area and iteration moves with rule and relation evidence ([pm-ado-move-simulator](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-move-simulator.toon))
- Import, export and reconcile Azure DevOps work items with revision-checked commands ([pm-ado-nc7z](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-nc7z.toon))
- Map typed work item relations onto pm parent and dependency kinds in both directions ([pm-ado-1zuu](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-1zuu.toon))
- Read a project through the work item batch endpoint instead of one request per item ([pm-ado-ntkc](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-ntkc.toon))
- Assert System.Rev on every write so a concurrent agent cannot silently overwrite another ([pm-ado-8zx9](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/features/pm-ado-8zx9.toon))

### Changed

- Adopt pm-github 2026.10.16: default-branch-safe gated sync and daily gated closeout PRs ([pm-ado-m8c1](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-m8c1.toon))
- Enable the gated GitHub issue sync ([pm-ado-fiw8](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-fiw8.toon))

### Fixed

- Enforce the declared statement-coverage threshold instead of silently ignoring it ([pm-ado-5w3m](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-5w3m.toon))
- Reject cross-organization and imprecise Azure DevOps relation targets ([pm-ado-ns93](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-ns93.toon))
- A publish that npm accepts late is reported as failed and the GitHub Release is skipped on bun mirror lag ([pm-ado-qc9l](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-qc9l.toon))
- Consume the canonical pm-ops attestation gate rather than carrying a twentieth vendored copy ([pm-ado-1udj](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-1udj.toon))
- Fix polynomial-redos in readConfig trailing-slash regex (CodeQL alert \#1) ([pm-ado-mih0](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-mih0.toon))

### Security

- Consume the canonical attestation gate instead of carrying a copy of it ([pm-ado-ky8s](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-ky8s.toon))

### Other

- Release readiness behind PM_RELEASE_APPROVED ([pm-ado-release-gate](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-release-gate.toon))
- Reconcile stale in-progress tracker records (2026-10-23) ([pm-ado-reconcile-1023](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-reconcile-1023.toon))
- Certify pm-ado on PM CLI/SDK 2026.10.4 and consolidate pending dependency updates ([pm-ado-qq1p](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-qq1p.toon))
- Auto-merge green Dependabot updates and group the pm toolchain into one daily PR ([pm-ado-14nn](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-14nn.toon))
- Certify pm CLI 2026.9.23 and adopt the guarded pm-ops merge-driver launcher ([pm-ado-qvld](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-qvld.toon))
- Certify pm CLI 2026.9.21 and install merge drivers through the canonical pm-ops launcher ([pm-ado-2woi](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/tasks/pm-ado-2woi.toon))
- Certify pm CLI 2026.9.17 ([pm-ado-tzyo](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-tzyo.toon))
- Track the automated daily release for pm-ado ([pm-ado-glif](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-glif.toon))
- Certify pm CLI 2026.9.12 and the pm-ops 2026.9.11 auditor ([pm-ado-g5y6](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-g5y6.toon))
- Certify pm CLI 2026.9.10 and pick up the canonical auditor fixes the lockfile was holding back ([pm-ado-88lm](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-88lm.toon))
- Scaffold the package with the fleet's mandatory gates and its own pm tracker ([pm-ado-o0ik](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/chores/pm-ado-o0ik.toon))

### Closed

- Closed: Require the existing CI matrix at the main merge boundary ([pm-ado-hawk](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-hawk.toon))
- Closed: This package claims to be publishable while its release is gated and npm answers 404, which would render an install button that cannot work ([pm-ado-tg1f](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-tg1f.toon))
- Closed: Closed the polynomial expression in the relation parser that a coverage edit had introduced ([pm-ado-muqg](https://github.com/unbraind/pm-ado/blob/main/.agents/pm/issues/pm-ado-muqg.toon))
