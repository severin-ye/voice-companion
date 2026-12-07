import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildArtifactRecord, buildReleaseManifest, formalSnapshotsUnchanged, sha256File } from "../scripts/release-manifest.js";

const releaseSource = readFileSync(new URL("../scripts/release.ps1", import.meta.url), "utf8");

describe("Flutter release entry and retained legacy manifest guards", () => {
  it("exposes exactly one default release command", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.scripts.release).toBe("powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-flutter.ps1");
    expect(pkg.scripts["electron:pack"]).toBeUndefined();
    expect(pkg.devDependencies.electron).toBeUndefined();
    expect(pkg.devDependencies["electron-builder"]).toBeUndefined();
  });

  it("forwards the legacy entry to the one current Flutter release path", () => {
    expect(releaseSource).toContain("build-flutter.ps1");
    expect(releaseSource).toContain("@PSBoundParameters");
    expect(releaseSource).not.toContain("release:verify");
    expect(releaseSource).not.toContain("Stop-Process");
    expect(releaseSource).not.toContain("git push");
  });

  it("requires gstack freshness and preserves native provenance and actual renderer gates", () => {
    const native = readFileSync(new URL("../scripts/build-flutter.ps1", import.meta.url), "utf8");
    const evidence = readFileSync(new URL("../scripts/gstack-check.ps1", import.meta.url), "utf8");
    for (const label of ["sumoer-typecheck", "sumoer-flutter-analysis", "sumoer-flutter-tests", "sumoer-android-jvm-lint"]) {
      expect(native).toContain(`-Label '${label}'`);
    }
    expect(evidence).toContain("'run','--reuse','--label',$Label,'--',$exactCommand");
    expect(evidence).toContain("'check','--label',$Label,'--max-age','24','--expect-cmd',$exactCommand");
    expect(evidence).toContain("StandardError.BaseStream.CopyToAsync(Console.OpenStandardError())");
    expect(evidence).toContain("return process.ExitCode");
    expect(evidence).toContain('(Join-Path $env:SystemRoot "System32")+[IO.Path]::PathSeparator+$env:Path');
    expect(evidence).toContain('-OutputFormat Text -EncodedCommand');
    expect(native).toContain("windows-build-provenance.mjs");
    expect(native).toContain("Native Windows memory render gate");
    expect(native).toContain("Release JNI contract");
    expect(native).toContain("Signed Android release");
  });

  it("records real artifact hashes and formal snapshots", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-release-test-"));
    try {
      mkdirSync(join(root, "release"));
      const artifact = join(root, "release", "artifact.exe");
      writeFileSync(artifact, "release artifact", "utf8");
      writeFileSync(join(root, "CHANGELOG.md"), "## 1.2.3\n\n- verified\n", "utf8");
      const record = buildArtifactRecord(root, "portable", artifact);
      expect(record.path).toBe("release/artifact.exe");
      expect(record.size).toBe(16);
      expect(record.sha256).toBe(sha256File(artifact));
      const before = { status: "running", capturedAt: "a", pid: 10, instanceToken: "secret-token", dataIdentity: "d", turnCount: 1 } as const;
      const after = { ...before, capturedAt: "b", turnCount: 2 };
      expect(formalSnapshotsUnchanged(before, after)).toBe(true);
      expect(formalSnapshotsUnchanged(before, { ...after, pid: 11 })).toBe(false);
      expect(formalSnapshotsUnchanged({ status: "absent", capturedAt: "a" }, after)).toBe(false);
      const manifest = buildReleaseManifest({
        root,
        packageJson: { version: "1.2.3", build: { nsis: { artifactName: "artifact.exe" }, portable: { artifactName: "artifact.exe" } } },
        before,
        after,
        git: { commit: "abc", dirty: true },
      });
      expect(manifest).not.toHaveProperty("apiKey");
      expect(manifest).toMatchObject({
        version: "1.2.3",
        gate: { status: "passed" },
        safety: {
          install: false,
          stopProcess: false,
          formalDatabaseAccess: "read-only-via-health",
          formalDatabaseWrite: false,
        },
      });
      expect(JSON.stringify(manifest)).not.toContain("secret-token");
      expect((manifest.formalInstance as { before: { instanceTokenSha256: string } }).before.instanceTokenSha256).toMatch(/^[a-f0-9]{64}$/);
      expect((manifest.artifacts as Array<{ sha256: string }>)[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects non-standard three-part versions", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-release-version-test-"));
    try {
      mkdirSync(join(root, "release"));
      writeFileSync(join(root, "CHANGELOG.md"), "## 1.2.3.4\n", "utf8");
      expect(() => buildReleaseManifest({
        root,
        packageJson: { version: "1.2.3.4", build: { nsis: { artifactName: "artifact.exe" }, portable: { artifactName: "artifact.exe" } } },
        before: { status: "absent", capturedAt: "a" },
        after: { status: "absent", capturedAt: "b" },
        git: { commit: "abc", dirty: false },
      })).toThrow(/三段 SemVer/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("expands the package version in both Windows artifact names", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-release-artifact-test-"));
    try {
      mkdirSync(join(root, "release"));
      const installer = join(root, "release", "语音陪伴助手 Setup 1.2.3.exe");
      const portable = join(root, "release", "语音陪伴助手 1.2.3.exe");
      writeFileSync(installer, "installer", "utf8");
      writeFileSync(portable, "portable", "utf8");
      writeFileSync(join(root, "CHANGELOG.md"), "## 1.2.3\n", "utf8");
      const manifest = buildReleaseManifest({
        root,
        packageJson: {
          version: "1.2.3",
          build: {
            nsis: { artifactName: "语音陪伴助手 Setup ${version}.${ext}" },
            portable: { artifactName: "语音陪伴助手 ${version}.${ext}" },
          },
        },
        before: { status: "absent", capturedAt: "a" },
        after: { status: "absent", capturedAt: "b" },
        git: { commit: "abc", dirty: false },
      });
      expect((manifest.artifacts as Array<{ path: string }>).map((artifact) => artifact.path)).toEqual([
        "release/语音陪伴助手 Setup 1.2.3.exe",
        "release/语音陪伴助手 1.2.3.exe",
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
