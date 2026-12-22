// amo-metadata.json: what every release sends to addons.mozilla.org. AMO refuses a new add-on
// without a licence, summary and categories, and only says so after the tag is pushed.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { SITES } from "../src/sites";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
interface Metadata {
  slug: string;
  categories: string[];
  summary: Record<string, string>;
  description: Record<string, string>;
  version: { license: string; approval_notes: string };
}
const metadata = JSON.parse(read("amo-metadata.json")) as Metadata;
const pkg = JSON.parse(read("package.json")) as { license: string; packageManager: string };

test("the listing has every field AMO needs, within its limits", () => {
  expect(metadata.slug).toMatch(/^[\w~-]{1,30}$/);
  expect(metadata.categories.length).toBeGreaterThan(0);
  expect(metadata.categories.length).toBeLessThanOrEqual(3);
  expect(metadata.summary["en-US"].length).toBeGreaterThan(0);
  expect(metadata.summary["en-US"].length).toBeLessThanOrEqual(250);
  expect(metadata.version.license).toBe(pkg.license);
});

test("the listing agrees with the extension", () => {
  const { description } = JSON.parse(read("manifest.json")) as { description: string };
  expect(metadata.summary["en-US"]).toBe(description);
  for (const { name } of SITES)
    for (const word of name.split(/\W+/)) expect(metadata.description["en-US"]).toContain(word);
  expect(metadata.version.approval_notes).toContain(pkg.packageManager.replace("@", " "));
});

test("the release workflow hands the listing to the Firefox job", () => {
  const release = read(".github/workflows/release.yml");
  expect(release).toContain("cp amo-metadata.json dist/");
  expect(release).toMatch(/^ +dist\/amo-metadata\.json$/m);
  expect(release).toContain("--amo-metadata amo-metadata.json");
});
