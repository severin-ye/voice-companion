import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildSpawnInvocation, releaseSteps } from "../scripts/release-gate.js";

describe("release gate", () => {
  it("makes the full pre-release verification a single required command", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.scripts.release).toBe("powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-flutter.ps1");
    expect(releaseSteps.map((step) => step.name)).toEqual([
      "当前版本更新日志",
      "全量自动测试",
      "类型检查",
      "统一运行交接契约",
      "DeepSeek 官方搜索、流式与豆包首段语音延迟",
      "豆包流式 TTS 首包延迟",
      "生成 Windows 安装包",
      "安装包密钥隔离",
      "隔离数据重启与界面回归",
    ]);
  });

  it("blocks release unless CHANGELOG contains the current user-visible version", () => {
    const source = readFileSync(
      new URL("../scripts/verify-changelog.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("pkg.version");
    expect(source).toContain("CHANGELOG.md");
    expect(source).toContain("process.exit(1)");
  });

  it("checks that configured TTS returns more than one playable PCM chunk", () => {
    const source = readFileSync(
      new URL("../scripts/verify-tts-stream.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("firstAudioChunkMs");
    expect(source).toContain("chunkCount < 2");
    expect(source).toContain("synthesizeConfiguredSpeech");
  });

  it("checks only DeepSeek chat and official search with Doubao speech", () => {
    const source = readFileSync(
      new URL("../scripts/verify-provider-streams.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain('requested: "mimo"');
    expect(source).not.toContain('requested: "doubao"');
    expect(source).toContain('requested: "deepseek"');
    expect(source).toContain("firstDeltaMs");
    expect(source).toContain("firstAudioMs");
    expect(source).toContain("streamVoiceReply");
    expect(source).toContain("Python pathlib 官方文档");
    expect(source).toContain("DeepSeek 官方2026年10月17日公告");
    expect(source).not.toContain("startSearchService");
    expect(source).toContain("stream.metadata.sources");
    expect(source).toContain('const searchAnswerProvider = "deepseek"');
    expect(source).toContain("stream.provider !== searchAnswerProvider");
  });

  it("stops the release gate on the first failed step", () => {
    const source = readFileSync(new URL("../scripts/release-gate.ts", import.meta.url), "utf8");
    expect(source).toContain("process.exit(result.status ?? 1)");
  });

  it("runs Windows cmd shims through cmd.exe instead of spawning npm.cmd directly", () => {
    const invocation = buildSpawnInvocation("npm.cmd", ["run", "electron:pack"], {
      platform: "win32",
      comspec: "C:\\Windows\\System32\\cmd.exe",
    });
    expect(invocation.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(invocation.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(invocation.args[3]).toContain("npm.cmd run electron:pack");
  });


  it("verifies exact reinstall sentinels instead of accepting any non-empty database", () => {
    const source = readFileSync(
      new URL("../scripts/verify-isolated-packaged-data.ps1", import.meta.url),
      "utf8",
    );
    expect(source).toContain("SUMOER_ISOLATED_SENTINEL");
    expect(source).toContain("sentinelSessionId");
    expect(source).toContain("instanceToken");
    expect(source).toContain("sumoer-user-data-dir");
    expect(source).toContain("sumoer-port=0");
    expect(source).toContain("sumoer-enforce-formal-data-guard");
    expect(source).not.toContain("$env:APPDATA");
    expect(source).not.toContain("Stop-InstalledApp");
  });

  it("limits the isolated packaged crash-restart probe to three runs", () => {
    const source = readFileSync(
      new URL("../scripts/verify-isolated-packaged-data.ps1", import.meta.url),
      "utf8",
    );
    expect(source).toMatch(/\[int\]\$RestartCount\s*=\s*3/u);
    const restartStep = releaseSteps.find((step) => step.name === "隔离数据重启与界面回归");
    expect(restartStep?.args.slice(-2)).toEqual(["-RestartCount", "3"]);
  });

  it("verifies that closing the packaged window leaves its core service alive", () => {
    const source = readFileSync(
      new URL("../scripts/verify-isolated-packaged-data.ps1", import.meta.url),
      "utf8",
    );
    expect(source).toContain("SUMOER_E2E_APP_PID");
    expect(source).toContain("tests/e2e-tray-close.py");
  });


  it("makes installer data retention and first launch behavior explicit", () => {
    const installer = readFileSync(new URL("../scripts/flutter-installer.nsi", import.meta.url), "utf8");
    expect(installer).not.toMatch(/RMDir\s+\/r/iu);
    expect(installer).toContain('uninstall-payload.nsh');
    expect(installer).toContain('MUI_FINISHPAGE_RUN "$INSTDIR\\sumoer.exe"');
  });
});
