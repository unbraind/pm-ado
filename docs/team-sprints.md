# Discover team sprints and areas

```sh
pm ado sprints --project Example --team "Platform Team" --json
pm ado sprints --project Example --team "Platform Team" --all --include-outside-ids --output-format toon
```

Set `ADO_ORG_URL` and `ADO_TOKEN` with Work Items read access. The command
uses the explicit project name and team, and works in a plain tracker without
git. The two Azure REST 7.1 GETs read team iterations and team field values.
The tracker contributes one complete SDK snapshot. `paths_from: tracker`
means the item paths are the values stored in pm: those of the last sync plus
local edits that were not pushed yet. `move-preview` compares against Azure. The host SDK may
refresh derived runtime caches during the read. Tracker items, settings,
history and outbox contents are preserved.

- `sprints` shows the current sprint, earliest future sprint and past sprints
  with open linked items. `--all` includes the remaining sprints, including
  undated entries. Dates use UTC calendar days and include the finish day.
  The dates alone decide the timeframe. Azure's own label follows Azure's clock
  and has no value for a sprint without dates. Sprints that overlap today, such
  as two that share a changeover day, are all current. A partial or reversed
  date range refuses the report.
- `areas` shows the default area and paths with their include-children settings.
  A custom team field reports `unsupported_team_field` and a remedy. Iteration
  counts remain available in that case. `leftovers` then has a total but no
  IDs, and `next` is null, because the items could belong to another team.
- `open_by_sprint` lists nonzero counts for all known sprints, including sprints
  whose metadata is outside the default view. Project names and paths ignore
  case and classification paths accept either slash style. Counts exclude
  terminal items, unlinked items and links to other organizations or projects.
  Legacy links without a stored organization inherit the configured scope.
- `leftovers` carries a total and at most 50 exact pm IDs from past sprints
  for links whose stored paths are within the team for each evaluated dimension.
  `outside_team` counts items with a known iteration or area outside the team,
  even if the other path belongs to the team. With `--include-outside-ids`,
  it shows up to 50 exact IDs. Both samples have a `truncated` marker.
  `unclassified` counts in-scope open links with ambiguous identities or
  missing or malformed paths for an evaluated dimension. A usable path can
  still contribute to its own count.
- `next` previews an iteration move when the team has exactly one current sprint and
  leftovers with a stored organization and numeric Azure ID. It
  preserves tracker scope and uses POSIX shell quoting. Each preview selects
  up to 50 eligible IDs of the first eligible ID's stored Azure type (Task
  if unset).
  The preview checks live type, provenance, permission and process rules.

Each Azure list is limited to 1,000 records and each reply to 1 MiB before JSON
decoding. Oversize and incomplete replies return typed refusals. HTTP
401/403 returns `permission_denied`, HTTP 404 returns `team_not_found` and a
failed connection returns `network_unavailable`.
Each includes a remedy with configuration errors exiting 2 and failed reads
exiting 3. JSON and TOON exclude item bodies and remote error text.

The SDK uses the same pipeline and returns the same report. It exports
`observeSprints(pmRoot, pm, config, transport, { team, all, includeOutsideIds })`
and throws `SprintRefusal` with a stable `code` and a remedy in `message`.
