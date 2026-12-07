const { existsSync, readFileSync, unlinkSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const nativeBinary = path.join(
  projectRoot,
  "node_modules",
  "better-sqlite3",
  "build",
  "Release",
  "better_sqlite3.node",
);

function replaceFileBreakingHardlink(filePath, content) {
  if (existsSync(filePath)) unlinkSync(filePath);
  writeFileSync(filePath, content);
}

function runNodeScript(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`打包步骤失败，退出码 ${result.status ?? 1}`);
}

function packageElectron(outputDirectory) {
  // A verified unpacked distribution avoids transient Windows rename locks
  // in electron-builder's archive staging. Normal builds keep the default.
  const electronDist = process.env.SUMOER_ELECTRON_DIST;
  if (electronDist && readFileSync(path.join(electronDist, "version"), "utf8").trim() !== "44.0.0") {
    throw new Error("本地 Electron 分发版本必须为 44.0.0");
  }
  const originalNodeBinary = readFileSync(nativeBinary);
  try {
    runNodeScript(path.join(projectRoot, "node_modules", "@electron", "rebuild", "lib", "cli.js"), [
      "-f",
      "-w",
      "better-sqlite3",
      "-v",
      "44.0.0",
    ]);
    runNodeScript(
      path.join(projectRoot, "node_modules", "electron-builder", "out", "cli", "cli.js"),
      ["--win", "nsis", "portable", "--config.npmRebuild=false", ...(electronDist ? [`--config.electronDist=${path.resolve(electronDist)}`] : []), ...(outputDirectory ? [`--config.directories.output=${outputDirectory}`] : [])],
    );
  } finally {
    replaceFileBreakingHardlink(nativeBinary, originalNodeBinary);
  }
}

if (require.main === module) {
  try { packageElectron(process.argv[2]); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { packageElectron, replaceFileBreakingHardlink };
