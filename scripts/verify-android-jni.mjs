// Check compiled release names used by native/JNI string lookups. Java/Kotlin
// direct-call tests cannot detect these failures when R8 removes or renames them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mapping = fs.readFileSync(path.join(root, 'client/build/app/outputs/mapping/release/mapping.txt'), 'utf8');
const classes = new Map([...mapping.matchAll(/^([^\s#].*?) -> (.*?):$/gm)].map(match => [match[1], match[2]]));
const required = [
  'ai.onnxruntime.TensorInfo', 'ai.onnxruntime.OnnxJavaType',
  'ai.onnxruntime.TensorInfo$OnnxTensorType', 'ai.onnxruntime.OnnxTensor',
  'ai.onnxruntime.OrtSession', 'kotlin.Result', 'kotlin.Result$Failure',
  'kotlin.Unit', 'kotlin.coroutines.Continuation',
  'kotlin.coroutines.intrinsics.CoroutineSingletons',
  'kotlin.coroutines.intrinsics.IntrinsicsKt',
  'io.flutter.plugins.sharedpreferences.SharedPreferencesApiRegistrar',
];
const changed = required.filter(name => classes.get(name) !== name);
if (changed.length) throw Error('Release JNI classes removed/renamed: ' + changed.join(', '));
console.log(`Release JNI class-name contract passed: ${required.length} types.`);
