import { createRequire } from "node:module";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

describe("Electron native module packaging", () => {
  it("restores the Node native binary without mutating a hard-linked packaged copy", () => {
    const { replaceFileBreakingHardlink } = require("../scripts/package-electron.cjs") as {
      replaceFileBreakingHardlink: (path: string, content: Buffer) => void;
    };
    const root = mkdtempSync(join(tmpdir(), "sumoer-native-package-"));
    const source = join(root, "source.node");
    const packaged = join(root, "packaged.node");
    try {
      writeFileSync(source, "electron-abi");
      linkSync(source, packaged);

      replaceFileBreakingHardlink(source, Buffer.from("node-abi"));

      expect(readFileSync(source, "utf8")).toBe("node-abi");
      expect(readFileSync(packaged, "utf8")).toBe("electron-abi");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
