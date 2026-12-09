import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectReleaseCaller } from "pm-ops/release-caller";
import { parse } from "yaml";

/** Local caller fields owned by this package. */
interface ReleaseCaller {
  on: {
    schedule: { cron: string }[];
    workflow_dispatch: { inputs: Record<string, { type: string; default?: boolean; required?: boolean; description: string }> };
  };
  permissions: Record<string, string>;
  jobs: { release: { uses: string; permissions: Record<string, string>; with: Record<string, string> } };
}

export const callerSource = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
export const caller = parse(callerSource) as ReleaseCaller;
export const approvedReleaseRefs = "${{ vars.PM_RELEASE_APPROVED == 'true' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')) }}";

/** Check the caller shape without depending on a live GitHub tag lookup. */
export function releaseCallerPolicy(): ReturnType<typeof inspectReleaseCaller> {
  return inspectReleaseCaller(callerSource, () => { throw new Error("Only local caller structure is under test"); });
}

/** The reusable release job needs scoped rights, never caller-wide writes. */
export function assertReleaseCallerPermissions(): void {
  assert.deepEqual(caller.permissions, {});
  assert.deepEqual(caller.jobs.release.permissions, {
    contents: "write", "pull-requests": "write", actions: "write", checks: "read", "id-token": "write", issues: "write",
  });
}
