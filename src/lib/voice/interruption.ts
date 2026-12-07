import type { VoiceMessage } from "../voice-message.js";

/** Owns response cancellation identity; acknowledgements never revive a response. */
export class VoiceInterruption {
  responseId?: string;
  private readonly cancelled = new Set<string>();
  private readonly awaitingAcknowledgement = new Set<string>();

  isCancelled(responseId: string): boolean { return this.cancelled.has(responseId); }

  cancel(): string | undefined {
    const responseId = this.responseId;
    if (responseId) {
      this.cancelled.add(responseId);
      this.awaitingAcknowledgement.add(responseId);
    }
    this.responseId = undefined;
    return responseId;
  }

  acknowledge(responseId: string): boolean {
    return this.awaitingAcknowledgement.delete(responseId);
  }

  accepts(message: VoiceMessage): boolean {
    if (!("responseId" in message) || !message.responseId) return true;
    if (message.kind === "interrupted") return true;
    if (message.kind === "transcript" && message.role === "user") return true;
    return !this.cancelled.has(message.responseId);
  }
}
