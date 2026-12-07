const { app, BrowserWindow, clipboard, dialog, Menu, nativeImage, session, shell, Tray } = require("electron");
const { appendFileSync, mkdirSync, readFileSync } = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { loadRuntimeEnvFile, pinCanonicalDataPaths } = require("./runtime-env.cjs");
const { reserveLoopbackPort } = require("./service-instance.cjs");
const { acquireWriterLease } = require("./backend-writer-lease.cjs");
let legacyWriterLease;
process.once('exit', () => legacyWriterLease?.release());
const { createVersionedDataBackup, assertDataIntegrity } = require("./data-backup.cjs");
const { resolveFormalUserDataDir, waitForFormalDataReady } = require("./formal-data-guard.cjs");
const { wireTrayLifecycle } = require("./tray-lifecycle.cjs");
const {
  removeOwnedRuntimeRecord,
  writeRuntimeRecord,
} = require("./runtime-record.cjs");

function argumentValue(name) {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const userDataOverride = argumentValue("sumoer-user-data-dir");
const backgroundOnly = process.argv.includes("--background");
if (userDataOverride) {
  if (!path.isAbsolute(userDataOverride)) throw new Error("隔离数据目录必须是绝对路径");
  mkdirSync(userDataOverride, { recursive: true });
  app.setPath("userData", path.resolve(userDataOverride));
} else {
  app.setPath("userData", resolveFormalUserDataDir(app.getPath("appData")));
}

let serviceUrl;
let instanceToken;
let accessToken;
let runtimePath;
let mainWindow;
let runtimeHeartbeat;
let runtimeRecord;
let tray;
let trayController;
let diagnostics;
const diagnosticPrefix = "[SumoerDiagnostic] ";

function recordDiagnostic(event, fields = {}) {
  try { diagnostics?.diagnostic(event, fields); } catch {}
}

process.on("uncaughtExceptionMonitor", (error) => {
  recordDiagnostic("app.error", { stage: "main-process", error: error?.name });
  diagnostics?.flushDiagnostics();
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

function createDataIdentity(dataDir) {
  return createHash("sha256")
    .update(path.resolve(dataDir).replaceAll("\\", "/").toLocaleLowerCase("en-US"))
    .digest("hex")
    .slice(0, 16);
}

function clearOwnedRuntimeRecord() {
  if (runtimeHeartbeat) clearInterval(runtimeHeartbeat);
  runtimeHeartbeat = undefined;
  if (!runtimePath || !instanceToken) return;
  removeOwnedRuntimeRecord(runtimePath, instanceToken);
}

function publishRuntimeRecord(state) {
  if (!runtimePath || !runtimeRecord) return;
  runtimeRecord = { ...runtimeRecord, state, heartbeatAt: new Date().toISOString() };
  writeRuntimeRecord(runtimePath, runtimeRecord);
}

function writeStartupLog(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    appendFileSync(path.join(app.getPath("userData"), "electron-startup.log"), line, "utf8");
  } catch {}
}

function createTray(window) {
  tray?.destroy();
  const iconPath = path.join(app.getAppPath(), "build", "icon.png");
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip("语音陪伴助手仍在后台陪伴");
  trayController = window ? wireTrayLifecycle({ app, window, tray }) : {
    showWindow: () => void createWindow(false),
    quitApplication: () => app.quit(),
  };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开语音陪伴助手", click: trayController.showWindow },
    { label: "复制浏览器配对链接", enabled: Boolean(serviceUrl && accessToken), click: () => {
      clipboard.writeText(`${serviceUrl}/?instance=${encodeURIComponent(instanceToken)}#access=${encodeURIComponent(accessToken)}`);
    } },
    { type: "separator" },
    { label: "打开诊断日志文件夹", click: () => {
      const directory = path.join(app.getPath("userData"), "diagnostics");
      try { mkdirSync(directory, { recursive: true }); void shell.openPath(directory).catch(() => {}); } catch {}
    } },
    { label: "退出语音陪伴助手", click: trayController.quitApplication },
  ]));
}

async function waitFor(url, expected, attempts = 80) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await fetch(url, { headers: { "X-Sumoer-Access": expected.accessToken } });
      if (response.ok) {
        const health = await response.json();
        if (health.instanceToken !== expected.instanceToken
          || health.instance?.dataIdentity !== expected.dataIdentity) {
          throw new Error("本地端口上的服务不属于当前语音陪伴助手实例");
        }
        return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`服务未能启动：${url}`);
}

async function createWindow(background = backgroundOnly) {
  const isDev = process.argv.includes("--dev");
  if (!isDev && !serviceUrl) {
    const serverEntry = path.join(app.getAppPath(), "dist-server", "server", "index.js");
    const userDataDir = app.getPath("userData");
    const envPath = path.join(userDataDir, ".env.local");
    process.env.SUMOER_APP_ROOT = app.getAppPath();
    const canonicalDataDir = path.join(userDataDir, "data");
    process.env.SUMOER_DATA_DIR = canonicalDataDir;
    process.env.SUMOER_ENV_PATH = envPath;
    pinCanonicalDataPaths(process.env, canonicalDataDir);
    process.env.SUMOER_RUNTIME_MODE = userDataOverride ? "isolated-test" : "desktop";
    const enforceFormalDataGuard = !userDataOverride
      || argumentValue("sumoer-enforce-formal-data-guard") === "1";
    if (enforceFormalDataGuard) {
      writeStartupLog(`formalStorePreflight=${userDataDir}; cwd=${process.cwd()}; argv=${process.argv.slice(1).join(" ")}`);
      await waitForFormalDataReady({
        userDataDir,
        dataDir: process.env.SUMOER_DATA_DIR,
        envPath,
      });
    }
    assertDataIntegrity(canonicalDataDir);
    legacyWriterLease ??= acquireWriterLease({userData:userDataDir,instanceToken:randomUUID()});
    writeStartupLog("database integrity check passed");
    writeStartupLog(`appRoot=${app.getAppPath()}`);
    const loadedKeys = loadRuntimeEnvFile(envPath, process.env);
    process.env.SUMOER_DIAGNOSTICS_DIR = path.join(userDataDir, "diagnostics");
    process.env.SUMOER_APP_VERSION = app.getVersion();
    try {
      diagnostics = await import(pathToFileURL(path.join(app.getAppPath(), "dist-server", "server", "diagnostics.js")).href);
      recordDiagnostic("app.started", { version: app.getVersion(), platform: process.platform, pid: process.pid, mode: process.env.SUMOER_RUNTIME_MODE });
      diagnostics.flushDiagnostics();
    } catch { writeStartupLog("diagnostics initialization failed"); }
    writeStartupLog("webSearch=DeepSeek official Search/Fetch; no local search process");
    const pinnedDataPaths = pinCanonicalDataPaths(process.env, canonicalDataDir);
    writeStartupLog(`privateEnv=${envPath}; loadedKeys=${loadedKeys.join(",") || "NONE"}`);
    writeStartupLog(`canonicalDataPaths=${JSON.stringify(pinnedDataPaths)}`);
    const requestedPort = Number(argumentValue("sumoer-port") ?? "8787");
    const port = await reserveLoopbackPort(requestedPort, false);
    instanceToken = randomUUID();
    accessToken = randomUUID();
    process.env.SUMOER_PORT = String(port);
    process.env.SUMOER_INSTANCE_TOKEN = instanceToken;
    process.env.SUMOER_ACCESS_TOKEN = accessToken;
    serviceUrl = `http://127.0.0.1:${port}`;
    runtimePath = path.join(userDataDir, "runtime.json");
    runtimeRecord = {
      schemaVersion: 2,
      serviceUrl,
      instanceToken,
      accessToken,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      state: "starting",
      runtimeMode: process.env.SUMOER_RUNTIME_MODE,
      dataIdentity: createDataIdentity(process.env.SUMOER_DATA_DIR),
    };
    publishRuntimeRecord("starting");
    const backup = createVersionedDataBackup(
      process.env.SUMOER_DATA_DIR,
      path.join(userDataDir, "backups"),
      app.getVersion(),
    );
    writeStartupLog(`dataBackup=${backup.created ? backup.destination : "not-needed"}; files=${backup.files.length}`);
    writeStartupLog(`serviceUrl=${serviceUrl}; dataDir=${process.env.SUMOER_DATA_DIR}`);
    writeStartupLog(`loading=${serverEntry}`);
    await import(pathToFileURL(serverEntry).href);
    writeStartupLog("core module loaded");
    await waitFor(`${serviceUrl}/api/health`, runtimeRecord);
    publishRuntimeRecord("ready");
    runtimeHeartbeat = setInterval(() => publishRuntimeRecord("ready"), 2_000);
    runtimeHeartbeat.unref();
    writeStartupLog("core health check passed");
    await session.defaultSession.clearStorageData({
      storages: ["serviceworkers", "cachestorage"],
    });
    writeStartupLog("stale web caches cleared");
  }

  if (background) {
    createTray();
    writeStartupLog("background service ready; no desktop window created");
    return;
  }
  const window = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 380,
    minHeight: 680,
    backgroundColor: "#0d1515",
    titleBarStyle: "hiddenInset",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  mainWindow = window;
  // Capture only our validated structured channel, never arbitrary console text.
  window.webContents.on("console-message", (event, _level, legacyMessage) => {
    const message = event.message ?? legacyMessage;
    if (typeof message !== "string" || message.length > 4096 || !message.startsWith(diagnosticPrefix)) return;
    try {
      const record = JSON.parse(message.slice(diagnosticPrefix.length));
      recordDiagnostic(record.event, record.fields);
    } catch {}
  });
  window.webContents.on("did-finish-load", () => recordDiagnostic("app.window", { stage: "loaded", muted: window.webContents.isAudioMuted() }));
  window.webContents.on("did-fail-load", (_event, code) => recordDiagnostic("app.error", { stage: "page-load", exitCode: code }));
  window.webContents.on("render-process-gone", (_event, details) => {
    recordDiagnostic("app.error", { stage: "renderer-gone", reason: details.reason, exitCode: details.exitCode });
    diagnostics?.flushDiagnostics();
  });
  window.on("unresponsive", () => recordDiagnostic("app.window", { stage: "unresponsive" }));
  createTray(window);
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });
  if (isDev) {
    const development = JSON.parse(readFileSync(path.join(app.getAppPath(), ".runtime", "development-access.json"), "utf8"));
    accessToken = development.accessToken;
  }
  const target = isDev
    ? `http://127.0.0.1:5173/#access=${encodeURIComponent(accessToken)}`
    : `${serviceUrl}/?instance=${encodeURIComponent(instanceToken)}#access=${encodeURIComponent(accessToken)}`;
  await window.loadURL(target);
}

if (hasSingleInstanceLock) app.whenReady().then(() =>
  createWindow().catch((error) => {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    writeStartupLog(`fatal=${message}`);
    dialog.showErrorBox("语音陪伴助手启动失败", `${message}\n\n日志：${path.join(app.getPath("userData"), "electron-startup.log")}`);
    app.quit();
  }),
);
app.on("second-instance", (_event, argv) => {
  if (argv.includes("--background")) return;
  if (!mainWindow) { void createWindow(false); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});
app.on("will-quit", () => {
  recordDiagnostic("app.stopped");
  diagnostics?.flushDiagnostics();
  clearOwnedRuntimeRecord();
  tray?.destroy();
  tray = undefined;
});
app.on("activate", () => {
  if (mainWindow) trayController?.showWindow();
  else if (!backgroundOnly) void createWindow(false);
});
