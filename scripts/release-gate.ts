import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

type ReleaseStep = {
  name: string;
  command: string;
  args: string[];
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const powershell = process.platform === "win32" ? "pwsh.exe" : "pwsh";
// Retained legacy gate helpers are tested for historical receipt compatibility.
// The active product/release entry is now scripts/build-flutter.ps1.
const packagedExePath = join(root, "release", "win-unpacked", "语音陪伴助手.exe");

export const releaseSteps: ReleaseStep[] = [
  {
    name: "当前版本更新日志",
    command: npm,
    args: ["exec", "tsx", "--", "scripts/verify-changelog.ts"],
  },
  { name: "全量自动测试", command: npm, args: ["test"] },
  { name: "类型检查", command: npm, args: ["run", "typecheck"] },
  { name: "统一运行交接契约", command: npm, args: ["run", "runtime:verify"] },
  {
    name: "DeepSeek 官方搜索、流式与豆包首段语音延迟",
    command: npm,
    args: ["exec", "tsx", "--", "scripts/verify-provider-streams.ts"],
  },
  {
    name: "豆包流式 TTS 首包延迟",
    command: npm,
    args: ["exec", "tsx", "--", "scripts/verify-tts-stream.ts"],
  },
  { name: "生成 Windows 安装包", command: npm, args: ["run", "electron:pack"] },
  {
    name: "安装包密钥隔离",
    command: npm,
    args: ["exec", "tsx", "--", "scripts/check-package-secrets.ts"],
  },
  {
    name: "隔离数据重启与界面回归",
    command: powershell,
    args: [
      "-NoProfile",
      "-File",
      "scripts/verify-isolated-packaged-data.ps1",
      "-PackagedExePath",
      packagedExePath,
      "-RestartCount",
      "3",
    ],
  },
];

function quoteCmdArgument(value: string): string {
  if (/^[\w./:\\-]+$/u.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

export function buildSpawnInvocation(
  command: string,
  args: string[],
  runtime: { platform: NodeJS.Platform; comspec?: string } = {
    platform: process.platform,
    comspec: process.env.ComSpec,
  },
): { command: string; args: string[] } {
  if (runtime.platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
    const commandLine = [command, ...args].map(quoteCmdArgument).join(" ");
    return {
      command: runtime.comspec || "cmd.exe",
      args: ["/d", "/s", "/c", commandLine],
    };
  }
  return { command, args };
}

function runReleaseGate() {
  for (const [index, step] of releaseSteps.entries()) {
    console.log(`\n[${index + 1}/${releaseSteps.length}] ${step.name}`);
    const invocation = buildSpawnInvocation(step.command, step.args);
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: root,
      env: process.env,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) {
      console.error(`\n发布已阻止：${step.name} 未通过。`);
      process.exit(result.status ?? 1);
    }
  }
  console.log("\n发布门槛全部通过，可以生成版本标签。 ");
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  if (!pkg.build) throw new Error("Electron 发布入口已归档，请使用 npm run release 构建 Flutter 候选");
  runReleaseGate();
}
