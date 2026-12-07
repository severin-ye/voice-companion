import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

describe("formal data guard", () => {
  it("briefly retries when the canonical formal configuration is temporarily unavailable", async () => {
    const { waitForFormalDataReady } = require("../desktop/formal-data-guard.cjs") as {
      waitForFormalDataReady: (
        input: { userDataDir: string; dataDir: string; envPath: string },
        options: { attempts: number; delayMs: number },
      ) => Promise<void>;
    };
    const root = mkdtempSync(join(tmpdir(), "sumoer-formal-retry-"));
    const dataDir = join(root, "data");
    const envPath = join(root, ".env.local");
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, ".store-identity.json"), JSON.stringify({schemaVersion:1,storeId:"c7e20772-bdae-42dd-967e-f917d72f8720",dataIdentity:"0123456789abcdef"}));
    for (const name of [
      "conversations.db",
      "mem0-history.db",
      "mem0-vectors.db",
      "mem0-vectors_entities.db",
      "persona.md",
    ]) writeFileSync(join(dataDir, name), `${name}-sentinel`);
    try {
      expect(typeof waitForFormalDataReady).toBe("function");
      setTimeout(() => writeFileSync(envPath, "SUMOER_TEST_CONFIG=present"), 15);
      await expect(waitForFormalDataReady(
        { userDataDir: root, dataDir, envPath },
        { attempts: 5, delayMs: 10 },
      )).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts only a complete canonical formal store", () => {
    const { assertFormalDataReady } = require("../desktop/formal-data-guard.cjs") as {
      assertFormalDataReady: (input: { userDataDir: string; dataDir: string; envPath: string }) => void;
    };
    const root = mkdtempSync(join(tmpdir(), "sumoer-formal-guard-"));
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, ".store-identity.json"), JSON.stringify({schemaVersion:1,storeId:"c7e20772-bdae-42dd-967e-f917d72f8720",dataIdentity:"0123456789abcdef"}));
    writeFileSync(join(root, ".env.local"), "ARK_API_KEY=test");
    for (const name of [
      "conversations.db",
      "mem0-history.db",
      "mem0-vectors.db",
      "mem0-vectors_entities.db",
      "persona.md",
    ]) writeFileSync(join(dataDir, name), `${name}-sentinel`);
    try {
      expect(() => assertFormalDataReady({ userDataDir: root, dataDir, envPath: join(root, ".env.local") })).not.toThrow();
      expect(() => assertFormalDataReady({ userDataDir: root, dataDir: join(root, "other"), envPath: join(root, ".env.local") }))
        .toThrow(/唯一正式数据仓库/);
      writeFileSync(join(dataDir, "mem0-history.db"), "");
      expect(() => assertFormalDataReady({ userDataDir: root, dataDir, envPath: join(root, ".env.local") }))
        .toThrow(/mem0-history\.db/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves the real filesystem error instead of misreporting access failure as an empty file", () => {
    const { assertReadableNonEmptyFile } = require("../desktop/formal-data-guard.cjs") as {
      assertReadableNonEmptyFile: (filePath: string, label: string, fileSystem: unknown) => void;
    };
    const accessDenied = Object.assign(new Error("access denied"), {
      code: "EACCES",
      syscall: "open",
    });
    const inaccessibleFileSystem = {
      constants: { O_RDONLY: 0 },
      openSync: () => { throw accessDenied; },
      fstatSync: () => { throw new Error("must not stat an unopened file"); },
      closeSync: () => { throw new Error("must not close an unopened file"); },
    };

    try {
      assertReadableNonEmptyFile("C:\\formal\\.env.local", "正式配置", inaccessibleFileSystem);
      throw new Error("expected the guard to reject an inaccessible file");
    } catch (error) {
      expect(error).toMatchObject({
        name: "FormalDataGuardError",
        cause: accessDenied,
      });
      expect((error as Error).message).toMatch(/正式配置无法读取（EACCES\/open）/);
      expect((error as Error).message).not.toMatch(/为空/);
    }
  });

  it("pins default launches outside virtualized AppData and rejects missing profiles", () => {
    const { resolveFormalUserDataDir, resolveBackendUserDataDir } = require("../desktop/formal-data-root.cjs");
    const environment = {USERPROFILE:"C:\\Users\\tester", APPDATA:"C:\\virtualized"};
    expect(resolveFormalUserDataDir(environment.APPDATA, environment)).toBe("C:\\Users\\tester\\.sumoer-companion");
    expect(resolveBackendUserDataDir(undefined, environment)).toBe(resolveFormalUserDataDir(undefined, environment));
    expect(resolveBackendUserDataDir("C:\\controlled", {})).toBe("C:\\controlled");
    for (const profile of [undefined, "", "relative", "C:relative", "\\relative"]) {
      expect(() => resolveFormalUserDataDir(undefined, {USERPROFILE:profile, APPDATA:"C:\\old"})).toThrow(/USERPROFILE/);
    }
    expect(() => resolveBackendUserDataDir("relative", environment)).toThrow(/绝对路径/);
  });

  it("fails closed for an unmarked or malformed migration without creating files", () => {
    const { assertFormalDataReady } = require("../desktop/formal-data-guard.cjs");
    const root = mkdtempSync(join(tmpdir(), "sumoer-marker-"));
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    writeFileSync(join(root, ".env.local"), "TEST=1");
    for (const name of ["conversations.db", "mem0-history.db", "mem0-vectors.db", "mem0-vectors_entities.db", "persona.md"]) writeFileSync(join(dataDir,name), "fixture");
    const input = {userDataDir:root,dataDir,envPath:join(root,".env.local")};
    try {
      expect(() => assertFormalDataReady(input)).toThrow(/正式迁移标识不存在/);
      writeFileSync(join(dataDir,".store-identity.json"), JSON.stringify({schemaVersion:1,storeId:"invalid",dataIdentity:"0123456789abcdef"}));
      expect(() => assertFormalDataReady(input)).toThrow(/正式迁移标识无效/);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it("runs the guard before opening or backing up formal SQLite", () => {
    const source = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
    const loadEnv = source.indexOf("loadRuntimeEnvFile(envPath");
    const guard = source.indexOf("await waitForFormalDataReady({");
    const backup = source.indexOf("createVersionedDataBackup(");
    const server = source.indexOf("await import(pathToFileURL(serverEntry).href)");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(loadEnv);
    expect(guard).toBeLessThan(backup);
    expect(guard).toBeLessThan(server);
    expect(source).toContain('argumentValue("sumoer-enforce-formal-data-guard")');
    expect(source).not.toContain('argumentValue("enforce-formal-data-guard")');
    expect(source.indexOf('app.setPath("userData", resolveFormalUserDataDir(app.getPath("appData")))'))
      .toBeLessThan(source.indexOf("app.requestSingleInstanceLock()"));
    expect(source.indexOf("loadRuntimeEnvFile(envPath, process.env)"))
      .toBeLessThan(source.lastIndexOf("pinCanonicalDataPaths(process.env, canonicalDataDir)"));
  });

  it("keeps the packaged guard switch aligned and launches guarded restarts through a Windows shortcut", () => {
    const mainSource = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
    const verificationSource = readFileSync(
      new URL("../scripts/verify-isolated-packaged-data.ps1", import.meta.url),
      "utf8",
    );
    const guardSwitch = "sumoer-enforce-formal-data-guard";
    expect(mainSource).toContain(guardSwitch);
    expect(verificationSource).toContain(guardSwitch);
    expect(verificationSource).toContain("WScript.Shell");
    expect(verificationSource).toContain("Start-Process -FilePath $shortcutPath");
  });
});
