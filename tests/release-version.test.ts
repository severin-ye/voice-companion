import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("release version", () => {
  it("keeps dependency versions aligned with their locked npm archives", () => {
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    for (const entry of Object.values(lock.packages) as Array<{ version: string; resolved?: string }>) {
      if (entry.resolved?.startsWith("https://registry.npmjs.org/")) {
        expect(entry.resolved).toMatch(new RegExp(`-${entry.version.replaceAll(".", "\\.")}\\.tgz$`));
      }
    }
  });
  it("uses one strict three-part package version for the release", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.version).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(pkg.build).toBeUndefined();
    const flutter = readFileSync(new URL("../client/pubspec.yaml", import.meta.url), "utf8");
    expect(flutter.split(/\r?\n/).find(line=>line.startsWith("version: "))).toBe(`version: ${pkg.version}+1`);
    const display = readFileSync(new URL("../client/lib/product_version.dart", import.meta.url), "utf8");
    expect(display).toContain(`const productVersion = '${pkg.version}'`);
  });

  it("blocks a release when the current user-visible version has no changelog entry", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
    const heading = `## ${pkg.version}`;
    expect(changelog.split(/\r?\n/u).some((line) => (
      line.trim() === heading || line.trim().startsWith(`${heading} - `)
    ))).toBe(true);
  });
});
