import type { ConversationStage } from "../../shared/chat-events.js";
import type { AssistantSegment } from "../../shared/assistant-content.js";

export type VoiceMessage =
  | {
      kind: "audio";
      audio: string;
      format: "mp3" | "pcm_s16le";
      sampleRate: number;
      responseId?: string;
      sequence?: number;
    }
  | {
      kind: "transcript";
      role: "user" | "assistant";
      text: string;
      final: boolean;
      responseId?: string;
      segments?: AssistantSegment[];
    }
  | {
      kind: "status";
      state: "listening" | "thinking" | "speaking";
      responseId?: string;
      stage?: ConversationStage;
      searchOperationId?: string;
    }
  | { kind: "response_end"; responseId: string }
  | { kind: "interrupted"; responseId: string; spokenPrefix?: string }
  | { kind: "interruption_result"; responseId: string; utteranceId: string; confirmed: boolean; reason: "speech" | "no_speech" | "recognition_failed" }
  | { kind: "error"; message: string; code?: "no_speech" | "speech_error"; responseId?: string }
  | { kind: "metrics"; asrMs: number; modelFirstTokenMs?: number; firstAudioMs: number; endToFirstAudioMs?: number }
  | { kind: "unknown" };

export function parseVoiceMessage(raw: string): VoiceMessage {
  try {
    const payload = JSON.parse(raw) as Record<string, any>;
    if (payload.type === "interruption_result" && typeof payload.responseId === "string" &&
      typeof payload.utteranceId === "string" && typeof payload.confirmed === "boolean" &&
      ["speech", "no_speech", "recognition_failed"].includes(payload.reason) &&
      payload.confirmed === (payload.reason === "speech")) {
      return { kind: "interruption_result", responseId: payload.responseId, utteranceId: payload.utteranceId, confirmed: payload.confirmed, reason: payload.reason };
    }
    if (payload.type === "audio" && typeof payload.audio === "string") {
      return {
        kind: "audio",
        audio: payload.audio,
        format: payload.format === "pcm_s16le" ? "pcm_s16le" : "mp3",
        sampleRate: Number(payload.sampleRate || 24_000),
        responseId: typeof payload.responseId === "string" ? payload.responseId : undefined,
        sequence: Number.isFinite(payload.sequence) ? Number(payload.sequence) : undefined,
      };
    }
    if (
      payload.type === "transcript" &&
      typeof payload.text === "string" &&
      (payload.role === "user" || payload.role === "assistant")
    ) {
      return {
        kind: "transcript",
        role: payload.role,
        text: payload.text,
        final: Boolean(payload.final),
        responseId: typeof payload.responseId === "string" ? payload.responseId : undefined,
        segments: Array.isArray(payload.segments) ? payload.segments : undefined,
      };
    }
    if (
      payload.type === "status" &&
      ["listening", "thinking", "speaking"].includes(payload.state)
    ) {
      const stages = ["memory", "deciding_search", "search", "search_plan", "search_quick", "search_read", "search_deep", "search_complete", "generate", "tts", "playback"];
      return {
        kind: "status",
        state: payload.state,
        responseId: typeof payload.responseId === "string" ? payload.responseId : undefined,
        searchOperationId: typeof payload.searchOperationId === "string" ? payload.searchOperationId : undefined,
        stage: stages.includes(payload.stage) ? payload.stage as ConversationStage : undefined,
      } as VoiceMessage;
    }
    if (
      (payload.type === "response_end" || payload.type === "interrupted") &&
      typeof payload.responseId === "string"
    ) {
      return {
        kind: payload.type,
        responseId: payload.responseId,
        ...(payload.type === "interrupted" && typeof payload.spokenPrefix === "string"
          ? { spokenPrefix: payload.spokenPrefix }
          : {}),
      };
    }
    if (payload.type === "error") {
      return {
        kind: "error",
        message: String(payload.message || "豆包语音服务错误"),
        code: payload.code === "no_speech" ? "no_speech" : "speech_error",
        responseId: typeof payload.responseId === "string" ? payload.responseId : undefined,
      };
    }
    if (payload.type === "metrics" && Number.isFinite(payload.asrMs) && Number.isFinite(payload.firstAudioMs)) {
      return {
        kind: "metrics",
        asrMs: Number(payload.asrMs),
        modelFirstTokenMs: Number.isFinite(payload.modelFirstTokenMs) ? Number(payload.modelFirstTokenMs) : undefined,
        firstAudioMs: Number(payload.firstAudioMs),
        endToFirstAudioMs: Number.isFinite(payload.endToFirstAudioMs) ? Number(payload.endToFirstAudioMs) : undefined,
      };
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}
