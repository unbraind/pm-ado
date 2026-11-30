/** Run the existing release gate at quick model depth through the invoking package manager. */
import { spawnSync } from "node:child_process";

const manager = process.env.npm_execpath;
if (!manager) {
  console.error("Run release:check:quick through npm or Bun.");
  process.exit(1);
}

// npm's entry point is JavaScript. Bun supplies its executable directly.
const managerIsScript = /\.[cm]?js$/iu.test(manager);
const executable = managerIsScript ? process.execPath : manager;
const args = managerIsScript ? [manager] : [];
process.env.PM_TEST_DEPTH = "quick";

const result = spawnSync(executable, [...args, "run", "release:check", "--", ...process.argv.slice(2)], {
  stdio: "inherit",
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
