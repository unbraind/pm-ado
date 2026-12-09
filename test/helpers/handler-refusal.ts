/** Raw handler option tests bypass host coercion but keep the real SDK binding. */
import assert from "node:assert/strict";
import { createExtensionCommandSdk, type PmClient } from "@unbrained/pm-cli/sdk";
import type { CommandHandlerContext } from "@unbrained/pm-cli/sdk/authoring";
import { authoritativeDigest } from "./authoritative-digest.ts";

/** Assert that non-string options refuse before any remote call or tracker edit. */
export async function assertRawOptionsRefused(
  fixture: { env: NodeJS.ProcessEnv; pmRoot: string; pm: PmClient; calls: readonly unknown[] },
  command: string,
  handler: (context: CommandHandlerContext) => Promise<object>,
  options: Record<string, unknown>,
  names: readonly string[],
  before: ReturnType<typeof authoritativeDigest>,
): Promise<void> {
  const previous = process.env, exit = process.exitCode;
  process.env = fixture.env;
  try {
    for (const name of names) {
      for (const value of [1, true]) {
        const result = await handler({ command, args: [], options: { ...options, [name]: value },
          global: {}, pm_root: fixture.pmRoot, sdk: createExtensionCommandSdk(fixture.pmRoot, fixture.pm) });
        assert.equal("code" in result && result.code, "configuration", `${name}: ${value}`);
        assert.equal("exit_code" in result && result.exit_code, 2);
        assert.equal(process.exitCode, 2);
        assert.ok("remedy" in result && typeof result.remedy === "string" && result.remedy.length > 10);
      }
    }
  } finally { process.env = previous; process.exitCode = exit; }
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(authoritativeDigest(fixture.pmRoot), before);
}
