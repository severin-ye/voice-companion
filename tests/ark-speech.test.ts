import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  buildAsrAudioFrame,
  buildAsrInitialFrame,
  buildTtsRequest,
  collectTtsAudio,
  describeSpeechError,
  parseAsrResponse,
  splitConcatenatedJsonObjects,
  streamTtsAudio,
} from "../server/ark-speech.js";
import * as arkSpeech from "../server/ark-speech.js";

describe("Doubao speech protocol", () => {
  it("places voice context outside the text that will be spoken", () => {
    const request = buildTtsRequest({
      apiKey: "speech-key",
      text: "用户，我在呢。",
      voiceContext: "用更轻柔、带一点害羞的语气说",
      speaker: "speaker",
    });
    const payload = JSON.parse(request.body);

    expect(payload.req_params.text).toBe("用户，我在呢。");
    expect(payload.req_params.context_texts).toEqual(["用更轻柔、带一点害羞的语气说"]);
  });
  it("keeps every ASR phrase when later updates are incremental instead of cumulative", () => {
    const merge = (arkSpeech as any).mergeAsrTranscript;
    expect(merge).toBeTypeOf("function");
    if (!merge) return;

    expect(["第一句。", "第二句。", "第三句。"].reduce(merge, ""))
      .toBe("第一句。第二句。第三句。");
    expect(["第一句。", "第一句。第二句。", "第一句。第二句。第三句。"].reduce(merge, ""))
      .toBe("第一句。第二句。第三句。");
    expect(["我要你记", "记住这件事。"].reduce(merge, ""))
      .toBe("我要你记住这件事。");
    expect(["AB", "BC", "C"].reduce(merge, ""))
      .toBe("ABC");
  });

  it("does not replace earlier A/B events when ASR updates share a prefix", () => {
    const merge = (arkSpeech as any).mergeAsrTranscript;
    expect(merge).toBeTypeOf("function");
    if (!merge) return;

    expect(["请帮我记录A", "请帮我记录B", "请帮我记录C"].reduce(merge, ""))
      .toBe("请帮我记录A请帮我记录B请帮我记录C");
  });
  it("uses the current API-key TTS endpoint and resource headers", () => {
    const request = buildTtsRequest({
      apiKey: "speech-key",
      text: "晚安",
      speaker: "zh_female_vv_uranus_bigtts",
    });

    expect(request.url).toBe(
      "https://openspeech.bytedance.com/api/v3/tts/unidirectional",
    );
    expect(request.headers).toMatchObject({
      "X-Api-Key": "speech-key",
      "X-Api-Resource-Id": "seed-tts-2.0",
    });
    expect(JSON.parse(request.body).req_params.audio_params.format).toBe("pcm");
  });

  it("splits concatenated JSON safely and combines audio chunks", () => {
    const stream =
      '{"code":0,"data":"AQI=","message":"brace } in text"}' +
      '{"code":0,"data":"AwQ="}{"code":20000000,"message":"done"}';

    expect(splitConcatenatedJsonObjects(stream)).toHaveLength(3);
    expect([...collectTtsAudio(stream)]).toEqual([1, 2, 3, 4]);
  });

  it("emits each PCM audio chunk before the complete HTTP body arrives", async () => {
    const encoder = new TextEncoder();
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode('{"code":0,"data":"AQI="}'));
        await secondReady;
        controller.enqueue(encoder.encode('{"code":0,"data":"AwQ="}{"code":20000000}'));
        controller.close();
      },
    });
    const chunks: number[][] = [];
    const pending = (async () => {
      for await (const chunk of streamTtsAudio(body)) chunks.push([...chunk]);
    })();

    await vi.waitFor(() => expect(chunks).toEqual([[1, 2]]));
    releaseSecond();
    await pending;
    expect(chunks).toEqual([[1, 2], [3, 4]]);
  });

  it("builds gzip ASR frames and parses the final server response", () => {
    const initial = buildAsrInitialFrame(1);
    expect(initial[0]).toBe(0x11);
    expect(initial[1]).toBe(0x11);
    expect(initial.readInt32BE(4)).toBe(1);
    const initialPayload = gunzipSync(initial.subarray(12));
    expect(JSON.parse(initialPayload.toString()).audio.rate).toBe(16000);

    const lastAudio = buildAsrAudioFrame(2, Buffer.from([1, 2]), true);
    expect(lastAudio[1]).toBe(0x23);
    expect(lastAudio.readInt32BE(4)).toBe(-2);

    const payload = gzipSync(
      Buffer.from(JSON.stringify({ result: { text: "用户晚安" } }), "utf8"),
    );
    const response = Buffer.alloc(12 + payload.length);
    response.set([0x11, 0x93, 0x11, 0x00], 0);
    response.writeInt32BE(-3, 4);
    response.writeUInt32BE(payload.length, 8);
    payload.copy(response, 12);

    expect(parseAsrResponse(response)).toMatchObject({
      last: true,
      text: "用户晚安",
    });
  });

  it("prefers the complete utterance list over a trailing sentence text", () => {
    const payload = gzipSync(Buffer.from(JSON.stringify({
      result: {
        text: "第三句。",
        utterances: [
          { text: "第一句。" },
          { text: "第二句。" },
          { text: "第三句。" },
        ],
      },
    }), "utf8"));
    const response = Buffer.alloc(12 + payload.length);
    response.set([0x11, 0x93, 0x11, 0x00], 0);
    response.writeInt32BE(-3, 4);
    response.writeUInt32BE(payload.length, 8);
    payload.copy(response, 12);

    expect(parseAsrResponse(response).text).toBe("第一句。第二句。第三句。");
  });

  it("turns speech-key authorization failures into an actionable message", () => {
    expect(describeSpeechError(new Error("Unexpected server response: 401"))).toContain(
      "豆包语音新版控制台",
    );
  });

  it("explains when the speech key lacks access to the requested resource", () => {
    expect(
      describeSpeechError(
        new Error("Unexpected server response: 403 requested resource not granted"),
      ),
    ).toContain("同一项目");
  });
});
