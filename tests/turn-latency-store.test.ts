import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationStore } from "../server/store.js";

describe("turn latency diagnostics", () => {
  const roots: string[] = [];
  const stores: ConversationStore[] = [];

  afterEach(() => {
    while (stores.length) stores.pop()!.close();
    while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("persists every server stage and later accepts client render/playback timing", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-latency-"));
    roots.push(root);
    const store = new ConversationStore(join(root, "conversations.db"));
    stores.push(store);

    store.saveTurnLatency({
      responseId: "reply-1",
      sessionId: "session-1",
      channel: "text",
      provider: "mimo",
      memoryRecallMs: 120,
      modelOpenMs: 300,
      modelFirstTokenMs: 480,
      firstTextSentMs: 482,
      totalMs: 900,
      webSearchUsed: true,
      search: {
        requested: true,
        started: true,
        toolUsage: 1,
        pageUsage: 2,
        sources: [{ title: "来源", url: "https://example.test/news" }],
        failure: "no_sources",
      },
    });
    store.saveTurnLatency({
      responseId: "reply-1",
      sessionId: "session-1",
      channel: "text",
      firstPlaybackMs: 520,
      webSearchUsed: true,
    });
    store.updateTurnLatencyClient("reply-1", { firstTextRenderedMs: 500 });

    expect(store.listTurnLatencies(10)).toEqual([
      expect.objectContaining({
        responseId: "reply-1",
        channel: "text",
        provider: "mimo",
        memoryRecallMs: 120,
        firstTextRenderedMs: 500,
        firstPlaybackMs: 520,
        webSearchUsed: true,
        search: {
          requested: true,
          started: true,
          toolUsage: 1,
          pageUsage: 2,
          sources: [{ title: "来源", url: "https://example.test/news" }],
          failure: "no_sources",
        },
      }),
    ]);
  });

  it('keeps same-device speech-end timing separate from the legacy cross-clock value',()=>{
    const root=mkdtempSync(join(tmpdir(),'sumoer-device-latency-'));roots.push(root);
    const store=new ConversationStore(join(root,'conversations.db'));stores.push(store);
    store.saveTurnLatency({responseId:'device-1',sessionId:'session-1',channel:'voice',firstPlaybackMs:64000,webSearchUsed:false});
    store.updateTurnLatencyClient('device-1',{
      clientSpeechEndToPlaybackMs:4321,clientPlaybackEvidence:'device-playback-head',
    });
    expect(store.listTurnLatencies()[0]).toMatchObject({firstPlaybackMs:64000,
      clientSpeechEndToPlaybackMs:4321,clientPlaybackEvidence:'device-playback-head'});
    store.saveTurnLatency({responseId:'device-1',sessionId:'session-1',channel:'voice',totalMs:8000,webSearchUsed:false});
    expect(store.listTurnLatencies()[0].clientSpeechEndToPlaybackMs).toBe(4321);
  });

  it("adds search diagnostics to an existing latency table", () => {
    const root = mkdtempSync(join(tmpdir(), "sumoer-latency-migration-"));
    roots.push(root);
    const path = join(root, "conversations.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE turn_latency_logs (
        response_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel TEXT NOT NULL CHECK(channel IN ('text', 'voice')),
        provider TEXT,
        asr_ms INTEGER,
        memory_recall_ms INTEGER,
        model_open_ms INTEGER,
        model_first_token_ms INTEGER,
        first_text_sent_ms INTEGER,
        first_text_rendered_ms INTEGER,
        tts_first_audio_ms INTEGER,
        first_playback_ms INTEGER,
        total_ms INTEGER,
        web_search_used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    legacy.close();

    const store = new ConversationStore(path);
    stores.push(store);
    store.saveTurnLatency({
      responseId: "reply-migrated",
      sessionId: "session-1",
      channel: "voice",
      webSearchUsed: false,
      search: {
        requested: true,
        started: true,
        toolUsage: 0,
        pageUsage: 0,
        sources: [],
        failure: "timeout",
      },
    });

    expect(store.listTurnLatencies(1)[0].search?.failure).toBe("timeout");
  });
});
