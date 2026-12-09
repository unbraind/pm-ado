/** Run the canonical fleet ESLint policy. */
import { runLintGate } from "pm-ops/eslint";

process.exitCode = await runLintGate();
