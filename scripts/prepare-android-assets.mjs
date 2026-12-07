import { copyFile, mkdir, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import "./prepare-vad-assets.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
for (const [directory, pattern] of [["voice-vad", /\.(onnx|txt)$/], ["voice-cues", /\.wav$/]]) {
  const source = resolve(root, "public", directory);
  const target = resolve(root, "android", "app", "src", "main", "assets", directory);
  await mkdir(target, { recursive: true });
  for (const name of await readdir(source)) if (pattern.test(name)) await copyFile(resolve(source, name), resolve(target, name));
}
console.log("Prepared Android local VAD, licenses and cue assets");
