const fs = require("node:fs");
const path = require("node:path");

const { FORMAL_STORE_DIRECTORY, resolveFormalUserDataDir } = require("./formal-data-root.cjs");

const REQUIRED_FORMAL_FILES = [
  "conversations.db",
  "mem0-history.db",
  "mem0-vectors.db",
  "mem0-vectors_entities.db",
  "persona.md",
];

function normalized(value) {
  return path.resolve(value).replaceAll("\\", "/").toLocaleLowerCase("en-US");
}

function formalFileError(label, filePath, reason, cause) {
  const detail = cause && typeof cause === "object"
    ? [cause.code, cause.syscall].filter(Boolean).join("/")
    : "";
  const error = new Error(`${label}${reason}${detail ? `（${detail}）` : ""}，拒绝创建空壳实例：${filePath}`);
  error.name = "FormalDataGuardError";
  error.cause = cause;
  error.retryable = true;
  return error;
}

function assertReadableNonEmptyFile(filePath, label, fileSystem = fs) {
  let descriptor;
  try {
    descriptor = fileSystem.openSync(filePath, fileSystem.constants.O_RDONLY);
    const stat = fileSystem.fstatSync(descriptor);
    if (!stat.isFile()) throw formalFileError(label, filePath, "不是普通文件");
    if (stat.size <= 0) throw formalFileError(label, filePath, "为空");
  } catch (error) {
    if (error?.name === "FormalDataGuardError") throw error;
    if (error?.code === "ENOENT") throw formalFileError(label, filePath, "不存在", error);
    throw formalFileError(label, filePath, "无法读取", error);
  } finally {
    if (descriptor !== undefined) {
      try {
        fileSystem.closeSync(descriptor);
      } catch {}
    }
  }
}

function assertFormalDataReady(input) {
  const expectedDataDir = path.join(input.userDataDir, "data");
  const expectedEnvPath = path.join(input.userDataDir, ".env.local");
  if (normalized(input.dataDir) !== normalized(expectedDataDir)
      || normalized(input.envPath) !== normalized(expectedEnvPath)) {
    const error = new Error(`安装版只允许读取唯一正式数据仓库：${expectedDataDir}`);
    error.name = "FormalDataGuardError";
    error.retryable = false;
    throw error;
  }
  assertReadableNonEmptyFile(expectedEnvPath, "正式配置", input.fileSystem);
  for (const name of REQUIRED_FORMAL_FILES) {
    const filePath = path.join(expectedDataDir, name);
    assertReadableNonEmptyFile(filePath, "正式数据文件", input.fileSystem);
  }
  const markerPath = path.join(expectedDataDir, ".store-identity.json");
  assertReadableNonEmptyFile(markerPath, "正式迁移标识", input.fileSystem);
  let marker;
  try {
    marker = JSON.parse((input.fileSystem ?? fs).readFileSync(markerPath, "utf8"));
    if (!/^[0-9a-f]{16}$/i.test(marker.dataIdentity) || marker.schemaVersion !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(marker.storeId)) throw new Error("invalid marker");
  } catch (error) {
    throw formalFileError("正式迁移标识", markerPath, "无效", error);
  }
  return { storeId: marker.storeId, dataIdentity: marker.dataIdentity, userDataDir: path.resolve(input.userDataDir), dataDir: expectedDataDir, envPath: expectedEnvPath };
}

async function waitForFormalDataReady(input, options = {}) {
  const attempts = Math.max(1, options.attempts ?? 12);
  const delayMs = Math.max(0, options.delayMs ?? 250);
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      assertFormalDataReady(input);
      return;
    } catch (error) {
      lastError = error;
      if (error?.retryable === false) throw error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}

module.exports = {
  assertFormalDataReady,
  assertReadableNonEmptyFile,
  resolveFormalUserDataDir,
  waitForFormalDataReady,
  FORMAL_STORE_DIRECTORY,
  REQUIRED_FORMAL_FILES,
};
