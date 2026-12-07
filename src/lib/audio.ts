export function resampleLinear(
  input: Float32Array,
  sourceRate: number,
  targetRate: number,
): Float32Array {
  if (sourceRate === targetRate) return input.slice();
  const ratio = sourceRate / targetRate;
  const length = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(input.length - 1, left + 1);
    const mix = position - left;
    output[index] = input[left] * (1 - mix) + input[right] * mix;
  }
  return output;
}

export class StreamingLinearResampler {
  private sourceOffset = 0;
  private nextPosition = 0;
  private previousSample?: number;

  constructor(
    private readonly sourceRate: number,
    private readonly targetRate: number,
  ) {
    if (!(sourceRate > 0) || !(targetRate > 0)) throw new Error("音频采样率必须大于零");
  }

  push(input: Float32Array): Float32Array {
    if (!input.length) return new Float32Array();
    if (this.sourceRate === this.targetRate) return input.slice();
    const output: number[] = [];
    const lastIndex = this.sourceOffset + input.length - 1;
    const step = this.sourceRate / this.targetRate;
    while (this.nextPosition <= lastIndex) {
      const left = Math.floor(this.nextPosition);
      const mix = this.nextPosition - left;
      const right = mix === 0 ? left : left + 1;
      if (right > lastIndex) break;
      const sampleAt = (index: number) => index === this.sourceOffset - 1
        ? this.previousSample!
        : input[index - this.sourceOffset];
      const leftSample = sampleAt(left);
      output.push(leftSample * (1 - mix) + sampleAt(right) * mix);
      this.nextPosition += step;
    }
    this.previousSample = input[input.length - 1];
    this.sourceOffset += input.length;
    return Float32Array.from(output);
  }
}

export function floatToPcm16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let index = 0; index < input.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, input[index]));
    output[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return output;
}

export function pcm16BytesToFloat32(input: Uint8Array): Float32Array {
  const sampleCount = Math.floor(input.byteLength / 2);
  const output = new Float32Array(sampleCount);
  const view = new DataView(input.buffer, input.byteOffset, sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    output[index] = view.getInt16(index * 2, true) / 0x8000;
  }
  return output;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
