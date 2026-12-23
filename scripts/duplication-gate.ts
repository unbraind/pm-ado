/** Run the canonical fleet duplication policy. */
import { DEFAULT_DUPLICATION_GLOBS, runDuplicationGate } from "pm-ops/duplication";

// The legacy consumer is frozen by the hash in published-provenance.json and names every type twice on purpose.
await runDuplicationGate({ globs: [...DEFAULT_DUPLICATION_GLOBS, "!test/fixtures/public-api/consumer.mts"] });
