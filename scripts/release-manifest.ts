import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type FormalInstanceSnapshot = {
  status: "running" | "absent";
  capturedAt: string;
  pid?: number;
  instanceToken?: string;
  dataIdentity?: string;
  turnCount?: number;
  runtimeMode?: string;
  serviceUrl?: string;
  processPath?: string;
  reason?: string;
};

export type ArtifactRecord = {
  kind: "installer" | "portable";
  path: string;
  size: number;
  sha256: string;
};

const STANDARD_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function assertStandardVersion(value: unknown): string {
  const version = typeof value === "string" ? value : "";
  if (!STANDARD_VERSION_PATTERN.test(version)) {
    throw new Error(`package.json version 必须是标准三段 SemVer（例如 1.2.3），实际为“${version || "空"}”。`);
  }
  return version;
}

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function buildArtifactRecord(root: string, kind: ArtifactRecord["kind"], filePath: string): ArtifactRecord {
  if (!existsSync(filePath)) throw new Error(`发布产物不存在：${filePath}`);
  const stats = statSync(filePath);
  if (!stats.isFile() || stats.size <= 0) throw new Error(`发布产物为空：${filePath}`);
  return { kind, path: relative(root, filePath).replaceAll("\\", "/"), size: stats.size, sha256: sha256File(filePath) };
}

export function formalSnapshotsUnchanged(before: FormalInstanceSnapshot, after: FormalInstanceSnapshot): boolean {
  if (before.status !== "running") return after.status !== "running";
  return after.status === "running"
    && before.pid === after.pid
    && before.instanceToken === after.instanceToken
    && before.dataIdentity === after.dataIdentity;
}

function redactSnapshot(snapshot: FormalInstanceSnapshot): Record<string, unknown> {
  const { instanceToken, ...safeSnapshot } = snapshot;
  return {
    ...safeSnapshot,
    ...(instanceToken ? { instanceTokenSha256: createHash("sha256").update(instanceToken).digest("hex") } : {}),
  };
}

function requiredArtifactPath(root: string, artifactName: unknown, version: string): string {
  if (typeof artifactName !== "string" || !artifactName.trim()) throw new Error("package.json 缺少 Windows 发布产物名。");
  return join(root, "release", artifactName.replaceAll("${version}", version).replaceAll("${ext}", "exe"));
}

function assertChangelog(root: string, version: string): void {
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const heading = `## ${version}`;
  if (!changelog.split(/\r?\n/u).some((line) => line.trim() === heading || line.trim().startsWith(`${heading} - `))) {
    throw new Error(`发布产物核对失败：CHANGELOG.md 缺少当前版本标题“${heading}”。`);
  }
}

function readGitState(root: string): { commit: string; dirty: boolean } {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  if (!commit) throw new Error("无法读取当前 Git commit。");
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  return { commit, dirty: status.trim().length > 0 };
}

export function buildReleaseManifest(input: {
  root: string;
  packageJson: {
    version?: string;
    build?: { nsis?: { artifactName?: string }; portable?: { artifactName?: string } };
  };
  before: FormalInstanceSnapshot;
  after: FormalInstanceSnapshot;
  generatedAt?: string;
  git?: { commit: string; dirty: boolean };
}): Record<string, unknown> {
  const version = assertStandardVersion(input.packageJson.version);
  assertChangelog(input.root, version);
  const build = input.packageJson.build || {};
  const installer = requiredArtifactPath(input.root, build.nsis?.artifactName, version);
  const portable = requiredArtifactPath(input.root, build.portable?.artifactName, version);
  const unchanged = formalSnapshotsUnchanged(input.before, input.after);
  if (!unchanged) throw new Error("正式实例身份在发布前后发生变化。");
  const git = input.git || readGitState(input.root);
  return {
    schemaVersion: 1,
    version,
    generatedAt: input.generatedAt || new Date().toISOString(),
    git,
    gate: { command: "npm run release:verify", status: "passed" },
    artifacts: [
      buildArtifactRecord(input.root, "installer", installer),
      buildArtifactRecord(input.root, "portable", portable),
    ],
    formalInstance: {
      before: redactSnapshot(input.before),
      after: redactSnapshot(input.after),
      invariantChecked: input.before.status === "running",
      unchanged,
    },
    safety: {
      install: false,
      stopProcess: false,
      gitPush: false,
      gitTag: false,
      formalDatabaseAccess: "read-only-via-health",
      formalDatabaseWrite: false,
    },
  };
}

function argumentValue(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`缺少参数：${name}`);
  return value;
}

function runCli(): void {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const before = JSON.parse(readFileSync(argumentValue("--before"), "utf8")) as FormalInstanceSnapshot;
  const after = JSON.parse(readFileSync(argumentValue("--after"), "utf8")) as FormalInstanceSnapshot;
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const manifest = buildReleaseManifest({ root, packageJson, before, after });
  writeFileSync(argumentValue("--output"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`发布清单已生成：${manifest.version}`);
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  try { runCli(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
