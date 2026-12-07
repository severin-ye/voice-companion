import { promptText } from "../../shared/prompt-runtime.js";
import type { VoicePlaybackState } from "../store.js";

export type DreamTurn = { operationId?: string; id?: number | string; sessionId?: string; createdAt?: string; sourceVersion?: number; role: "user" | "assistant"; content: string; recognition?: {id:string;status:'clear'|'pending';revision?:number}; playback?: VoicePlaybackState };

export function buildDreamTranscript(turns: DreamTurn[]): string {
  return turns.map((turn) => {
    if (turn.role === "user" && turn.recognition?.status === 'pending') return promptText("memory.transcript.pending", {value1: turn.id ?? "unknown", value2: turn.content.trim()});
    if (turn.role === "user") return promptText("memory.transcript.user", {value1: turn.id ?? "snapshot", value2: turn.createdAt ?? "未知", value3: turn.sourceVersion || 1, value4: turn.content.trim()});
    if (!turn.playback) return promptText("memory.transcript.assistant-text", {value1: turn.content.trim()});
    const spoken = turn.playback.spokenPrefix.trim();
    const remainder = turn.content.startsWith(turn.playback.spokenPrefix)
      ? turn.content.slice(turn.playback.spokenPrefix.length).trim() : turn.content.trim();
    return promptText("memory.transcript.assistant-voice", {value1: spoken || "（无）", value2: remainder || "（无）"});
  }).join("\n");
}
