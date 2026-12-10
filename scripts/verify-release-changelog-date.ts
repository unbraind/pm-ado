/** Run the shared changelog date verifier against this repository. */
import { resolve } from "node:path";
import { main } from "pm-ops/release-changelog-date";
import { isMainInvocation } from "./main-invocation.ts";

export * from "pm-ops/release-changelog-date";

// Node stdin has no file entry point for the shared guard to resolve.
if (process.argv[1] !== "-" && isMainInvocation(process.argv, import.meta.url)) {
  main(resolve(import.meta.dirname, ".."), new Date().toISOString().slice(0, 10));
}
