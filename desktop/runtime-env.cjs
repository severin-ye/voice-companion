const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");

function loadRuntimeEnvFile(envPath, target = process.env) {
  if (!existsSync(envPath)) return [];
  const parsed = dotenv.parse(readFileSync(envPath));
  const loaded = [];
  for (const [key, value] of Object.entries(parsed)) {
    target[key] = value;
    loaded.push(key);
  }
  return loaded;
}

function pinCanonicalDataPaths(target, dataDir) {
  const canonicalDataDir = path.resolve(dataDir);
  target.SUMOER_DATA_DIR = canonicalDataDir;
  target.SUMOER_MEM0_HISTORY = path.join(canonicalDataDir, "mem0-history.db");
  target.SUMOER_MEM0_VECTORS = path.join(canonicalDataDir, "mem0-vectors.db");
  return {
    dataDir: target.SUMOER_DATA_DIR,
    historyDbPath: target.SUMOER_MEM0_HISTORY,
    vectorsDbPath: target.SUMOER_MEM0_VECTORS,
  };
}

module.exports = { loadRuntimeEnvFile, pinCanonicalDataPaths };
