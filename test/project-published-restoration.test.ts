import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const releases = [
  ["2026.11.29", "v2026.11.29"],
] as const;

/** Extract a release block through the next release heading, including spacing. */
function section(markdown: Buffer, version: string): Buffer {
  const headings = [...markdown.toString("latin1").matchAll(/^## (\d+\.\d+\.\d+(?:-\d+)?)(?= - |\r?$)/gmu)];
  const index = headings.findIndex((heading) => heading[1] === version);
  const heading = headings[index];
  assert.ok(heading, `missing release ${version}`);
  return markdown.subarray(heading.index, headings[index + 1]?.index);
}

for (const [version, tag] of releases) {
  test(`${version} matches its release tag byte for byte`, () => {
    const published = execFileSync("git", ["cat-file", "--filters", `refs/tags/${tag}:CHANGELOG.md`], { cwd: root });
    const current = readFileSync(resolve(root, "CHANGELOG.md"));
    assert.equal(section(current, version).compare(section(published, version)), 0, `release section differs from ${tag}`);
  });
}
