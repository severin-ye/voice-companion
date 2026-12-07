import { describe, expect, it, vi } from "vitest";
import { runChatTurn } from "../server/chat-turn.js";
import { sanitizeAssistantText, filterRiskyTail } from "../shared/risk-output-filter.js";
import { streamVoiceReply } from "../server/voice.js";
import { ConversationStore } from "../server/store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const signature = "The request was rejected because it was considered high risk";

async function collect(source: AsyncIterable<string>): Promise<string[]> {
  const output: string[] = [];
  for await (const delta of source) output.push(delta);
  return output;
}

describe("upstream risk output isolation", () => {
  it.each([
    signature,
    signature.toUpperCase() + ".",
    "The  request\nwas rejected because it was considered high risk!!!",
    "the\trequest was rejected because it was considered high risk。",
  ])("replaces a risk-only reply: %s", (reply) => {
    expect(sanitizeAssistantText(reply)).toBe("用户……别为难我了，我们说点别的好不好？");
  });

  it("removes only a confirmed risk sentence at the tail and keeps quoted body text", () => {
    expect(sanitizeAssistantText(`先说结论。${signature}`)).toBe("先说结论。");
    expect(sanitizeAssistantText(`引用原话：“${signature}”，然后继续说明。`)).toBe(
      `引用原话：“${signature}”，然后继续说明。`,
    );
  });

  it("holds an arbitrarily split candidate until stream completion", async () => {
    const chunks = ["用户，", "The request was ", "rejected because it was considered ", "high", " risk."];
    const output = await collect(filterRiskyTail((async function* () {
      for (const chunk of chunks) yield chunk;
    })()));

    expect(output.join("")).toBe("用户，");
    expect(output.join("")).not.toContain(signature);
  });

  it("filters the signature at every possible single split boundary", async () => {
    const reply = `用户，我听见了。${signature}.`;
    for (let split = 0; split <= reply.length; split += 1) {
      const output = await collect(filterRiskyTail((async function* () {
        yield reply.slice(0, split);
        yield reply.slice(split);
      })()));
      expect(output.join(""), `split=${split}`).toBe("用户，我听见了。");
    }
  });

  it("reports a risk-only stream as a system error without saving or speaking an assistant reply", async () => {
    const dependencies = {
      recall: vi.fn(async () => ({ facts: [], preferences: [] })),
      buildSystem: vi.fn(() => "system"),
      listHistory: vi.fn(() => []),
      appendTurn: vi.fn(),
      saveLatency: vi.fn(),
      queueExplicitMemory: vi.fn(),
      openStream: vi.fn(async () => ({
        provider: "mimo" as const,
        metadata: { sources: [] },
        deltas: (async function* () {
          yield "The request was rejected because it was considered ";
          yield "high risk";
        })(),
      })),
    };
    const events: any[] = [];
    await runChatTurn({
      sessionId: "s-risk",
      responseId: "r-risk",
      text: "继续",
      provider: "mimo",
      sleepMode: false,
      contextRounds: 50,
    }, dependencies, (event) => events.push(event));
    const emittedText = events.filter((event) => event.type === "delta").map((event) => event.text).join(" ");
    expect(JSON.stringify(events)).not.toContain(signature);
    expect(events).toContainEqual(expect.objectContaining({
      type: "error",
      message: "请求被上游安全策略拒绝",
    }));
    expect(dependencies.appendTurn).toHaveBeenCalledWith("s-risk", "user", "继续", undefined, "r-risk");
    expect(dependencies.appendTurn).not.toHaveBeenCalledWith(
      "s-risk",
      "assistant",
      expect.anything(),
      expect.anything(),
    );
    expect(emittedText).not.toContain(signature);

    const spoken: string[] = [];
    await expect(streamVoiceReply({
      deltas: (async function* () {
        yield "The request was rejected because it was considered high ";
        yield "risk.";
      })(),
      synthesize: async (text: string) => {
        spoken.push(text);
        return Buffer.from(text);
      },
      onAudio: () => undefined,
    })).rejects.toThrow("请求被上游安全策略拒绝");
    expect(spoken).toEqual([]);
    expect(spoken.join("")).not.toContain(signature);
  });

  it("sanitizes assistant reads but leaves user originals unchanged", () => {
    const directory = mkdtempSync(join(tmpdir(), "sumoer-risk-store-"));
    const store = new ConversationStore(join(directory, "conversations.db"));
    try {
      const db = (store as any).db;
      db.prepare("INSERT INTO turns(session_id, role, content) VALUES (?, ?, ?)")
        .run("s1", "user", signature);
      db.prepare("INSERT INTO turns(session_id, role, content) VALUES (?, ?, ?)")
        .run("s1", "assistant", `正文。${signature}`);
      expect(store.listSessionTurns("s1").map((turn) => turn.content)).toEqual([
        signature,
        "正文。",
      ]);
    } finally {
      (store as any).db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
