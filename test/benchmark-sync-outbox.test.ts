import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("paired journal benchmark reports historical GETs for the same counts with either agreement state", async () => {
  const script = fileURLToPath(new URL("../scripts/benchmark-sync-outbox.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, "--paired"]);
  const [header, ...rows] = stdout.trim().split("\n");
  assert.equal(header, "agreement,settled,unresolved,preview_ms,preview_historical_gets,first_apply_ms,first_apply_historical_gets");
  assert.equal(rows.length, 4);
  const results = rows.map((row) => {
    const [agreement, settled, unresolved, previewMs, previewGets, applyMs, applyGets] = row.split(",");
    assert.match(previewMs!, /^\d+$/u);
    assert.match(applyMs!, /^\d+$/u);
    return [agreement, settled, unresolved, previewGets, applyGets];
  });
  assert.deepEqual(results, [
    ["full", "10", "10", "0", "0"], ["partial", "10", "10", "0", "0"],
    ["full", "100", "10", "0", "0"], ["partial", "100", "10", "0", "0"],
  ]);
});
