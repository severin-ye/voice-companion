import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { streamVoiceReply } from "../server/voice.js";
import { ConversationStore } from "../server/store.js";

describe("TTS segment diagnostics", () => {
  const roots: string[] = [];
  const stores: ConversationStore[] = [];

  afterEach(() => {
    while (stores.length) stores.pop()!.close();
    while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("appends a stable per-segment lifecycle when the first succeeds and second fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-tts-log-"));
    roots.push(root);
    const store = new ConversationStore(join(root, "conversations.db"));
    stores.push(store);
    const responseId = "reply-tts-1";

    await expect(streamVoiceReply({
      deltas: (async function* () {
        yield "第一段完成。";
        yield "第二段失败。";
      })(),
      synthesize: async (text: string) => {
        if (text.startsWith("第二段")) throw new Error("upstream timeout");
        return Buffer.from("pcm");
      },
      onAudio: () => undefined,
      onSegmentEvent: (event) => {
        store.appendTtsSegmentLog({ responseId, ...event });
      },
    })).rejects.toThrow("upstream timeout");

    const logs = store.listTtsSegmentLogs(100, responseId).reverse();
    expect(logs.map(({ sequence, event }) => [sequence, event])).toEqual([
      [0, "tts_started"],
      [0, "first_audio"],
      [0, "last_audio"],
      [0, "sent"],
      [0, "complete"],
      [1, "tts_started"],
      [1, "failed"],
    ]);
    expect(logs.find((log) => log.event === "failed")).toMatchObject({
      responseId,
      sequence: 1,
      error: "upstream timeout",
    });
    expect(logs.every((log) => !Object.prototype.hasOwnProperty.call(log, "text"))).toBe(true);
    expect(store.listTtsSegmentLogs(100, responseId).map((log) => log.id)).toEqual(
      [...logs].reverse().map((log) => log.id),
    );
  });
});
