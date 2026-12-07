import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("formal runtime workflow", () => {
  it("opens the Web UI only after the desktop runtime identity is verified", () => {
    const source = readFileSync(
      new URL("../scripts/use-formal-runtime.ps1", import.meta.url),
      "utf8",
    );
    expect(source).toContain("runtime.state");
    expect(source).toContain("runtimeMode -ne 'desktop'");
    expect(source).toContain("heartbeatAt");
    expect(source).toContain("health.instanceToken");
    expect(source).toContain("health.instance.pid");
    expect(source).toContain("health.instance.dataIdentity");
    expect(source).toContain("语音陪伴助手.exe");
    expect(source).toContain("electron.exe");
    expect(source).toContain("health.instance.mode");
    expect(source).toContain("?instance=");
    expect(source.indexOf("Invoke-RestMethod")).toBeLessThan(source.indexOf("Start-Process -FilePath $edge"));
    expect(source).toContain("'--background'");
    expect(source).toContain("'--new-window'");
  });

  it("never starts a fallback service or chooses another data repository", () => {
    const source = readFileSync(
      new URL("../scripts/start-formal-web-fallback.ps1", import.meta.url),
      "utf8",
    );
    expect(source).toContain("use-formal-runtime.ps1");
    expect(source).not.toContain("dist-server");
    expect(source).not.toContain("SUMOER_DATA_DIR");
    expect(source).not.toContain("SUMOER_PORT");
    expect(source).not.toContain("node.exe");
  });

  it("makes the local formal launcher reuse the same verified Web attachment", () => {
    const source = readFileSync(
      new URL("../scripts/start-local.ps1", import.meta.url),
      "utf8",
    );
    expect(source).toContain("use-formal-runtime.ps1");
    expect(source).toContain("-StartIfNeeded");
    expect(source).not.toContain("Remove-Item -LiteralPath $runtimePath");
    expect(source).not.toContain("Start-Process $runtime.serviceUrl");
    expect(source).not.toContain("$env:APPDATA");
    expect(source).not.toContain("ApplicationData");
    expect(source).not.toContain("8787");
  });

  it("exposes named operator commands for diagnosis and formal Web attachment", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.scripts["runtime:doctor"]).toContain("use-formal-runtime.ps1");
    expect(pkg.scripts["web:formal"]).toContain("-OpenBrowser");
    expect(pkg.scripts["runtime:verify"]).toContain("formal-runtime-workflow.test.ts");
  });
});
