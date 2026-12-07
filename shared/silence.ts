export class SilenceDeadline {
  private lastActivityAt: number;

  constructor(
    private readonly timeoutMs = 600_000,
    startedAt = Date.now(),
  ) {
    this.lastActivityAt = startedAt;
  }

  recordActivity(at = Date.now()): void {
    this.lastActivityAt = at;
  }

  hasExpired(at = Date.now()): boolean {
    return at - this.lastActivityAt >= this.timeoutMs;
  }

  remainingMs(at = Date.now()): number {
    return Math.max(0, this.timeoutMs - (at - this.lastActivityAt));
  }
}
