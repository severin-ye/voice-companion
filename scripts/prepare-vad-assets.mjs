import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
const require = createRequire(import.meta.url);
const target = new URL("../public/voice-vad/", import.meta.url);
await mkdir(target, { recursive: true });
const vad = dirname(require.resolve("@ricky0123/vad-web"));
const ort = dirname(require.resolve("onnxruntime-web/wasm"));
for (const [source, name] of [
  [resolve(vad, "silero_vad_v6.onnx"), "silero_vad_v6.onnx"],
  [resolve(ort, "ort-wasm-simd-threaded.wasm"), "ort-wasm-simd-threaded.wasm"],
  [resolve(ort, "ort.wasm.min.mjs"), "ort.wasm.min.mjs"],
  [resolve(ort, "ort-wasm-simd-threaded.mjs"), "ort-wasm-simd-threaded.mjs"],
]) await copyFile(source, new URL(name, target));
console.log("Prepared local Silero v6 and single-thread ONNX Runtime WASM assets");
