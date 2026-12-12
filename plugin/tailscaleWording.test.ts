import { test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// The setting is called "Tailscale URL" wherever a user reads it: the panels, their errors and
// prompts, the CLI's output and help, and the docs. The old names must not come back.

const OLD_NAMES = /\b(HTTPS address|Tailscale address)/i;

function tracked(...patterns: string[]) {
  return execFileSync("git", ["ls-files", "-z", "--", ...patterns], { encoding: "utf8" }).split("\0").filter(Boolean);
}

/** The text a user can read in a source file: everything but comments (line, block and JSDoc). */
function readableLines(source: string) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ""))
    .split("\n")
    .map((line, index) => ({ line: line.replace(/(^|\s)\/\/.*$/, ""), number: index + 1 }));
}

function hits(file: string, lines: Array<{ line: string; number: number }>) {
  return lines.filter(({ line }) => OLD_NAMES.test(line)).map(({ line, number }) => `${file}:${number}: ${line.trim()}`);
}

test("the scan sees the old names in text and skips them in comments", () => {
  assert.equal(hits("a.ts", readableLines('const a = "Enter the HTTPS address.";')).length, 1);
  assert.equal(hits("a.tsx", readableLines("<label>Tailscale address</label>")).length, 1);
  assert.equal(hits("a.ts", readableLines("// the Tailscale address as typed\n/** The HTTPS address. */\nconst url = \"https://x\";")).length, 0);
});

test("no user-visible string in the plugin, the standalone panel, the CLI or the viewer names the setting HTTPS address or Tailscale address", () => {
  const files = tracked("plugin", "src", "bin", "public").filter((file) => /\.(c?ts|tsx|cjs|js|html)$/.test(file) && !/\.test\.tsx?$/.test(file));
  assert.ok(files.includes("plugin/components/TailscaleSettings.tsx") && files.includes("plugin/service/standalone.cts"));
  const found = files.flatMap((file) => hits(file, readableLines(readFileSync(file, "utf8"))));
  assert.deepEqual(found, []);
  // The field and the CLI help use the new name.
  assert.match(readFileSync("plugin/components/TailscaleSettings.tsx", "utf8"), />Tailscale URL<\/label>/);
  assert.match(readFileSync("plugin/service/standalone.cts", "utf8"), /--external-url <url> .*Tailscale URL/);
});

test("the docs name the setting Tailscale URL, never HTTPS address or Tailscale address", () => {
  const files = tracked("*.md", "docs");
  assert.ok(files.includes("README.md") && files.includes("docs/remote-access.md"));
  const found = files.filter((file) => file.endsWith(".md")).flatMap((file) => hits(file, readFileSync(file, "utf8").split("\n").map((line, index) => ({ line, number: index + 1 }))));
  assert.deepEqual(found, []);
});
