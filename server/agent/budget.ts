export type BudgetPhase = "retrieval" | "answer";

/** Stop waiting even when a dependency ignores cancellation. */
export async function raceAbort<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const work = Promise.resolve().then(() => { signal.throwIfAborted(); return operation(signal); });
    const result = await Promise.race([work, cancelled]);
    signal.throwIfAborted();
    return result;
  } finally { signal.removeEventListener("abort", abort); }
}

export class AgentBudget {
  readonly signal: AbortSignal;
  readonly retrievalSignal: AbortSignal;
  private readonly deadline: number;
  private readonly retrievalDeadline: number;
  private readonly timers: ReturnType<typeof setTimeout>[];
  private readonly attempts = new Map<string, number>();
  private noInformation = 0;
  private stopped = false;
  private readonly controller = new AbortController();

  constructor(signal?: AbortSignal, options: { totalMs?: number; retrievalMs?: number } = {}) {
    const totalMs = Math.max(0, Math.min(60_000, Number.isFinite(options.totalMs) ? options.totalMs! : 60_000));
    const retrievalMs = Math.max(0, Math.min(30_000, totalMs * 2 / 3, Number.isFinite(options.retrievalMs) ? options.retrievalMs! : 30_000));
    const total = this.controller;
    const retrieval = new AbortController();
    this.signal = signal ? AbortSignal.any([signal, total.signal]) : total.signal;
    this.retrievalSignal = AbortSignal.any([this.signal, retrieval.signal]);
    this.deadline = Date.now() + totalMs;
    this.retrievalDeadline = Date.now() + retrievalMs;
    this.timers = [
      setTimeout(() => total.abort(new DOMException("Agent 总期限已到", "TimeoutError")), totalMs),
      setTimeout(() => retrieval.abort(new DOMException("Agent 取证期限已到", "TimeoutError")), retrievalMs),
    ];
    for (const timer of this.timers) timer.unref?.();
  }
  remainingMs(phase: BudgetPhase = "answer") { return Math.max(0, (phase === "retrieval" ? this.retrievalDeadline : this.deadline) - Date.now()); }
  get retrievalOpen() { return !this.stopped && !this.retrievalSignal.aborted && this.remainingMs("retrieval") > 0; }
  canCall(name: string) {
    const limit = name === "search_web" ? 3 : name === "read_page" ? 4 : Infinity;
    return this.retrievalOpen && (this.attempts.get(name) ?? 0) < limit;
  }
  // Synchronous reservation makes concurrent callers share the same hard limits.
  takeTool(name: string) {
    if (!this.canCall(name)) return false;
    this.attempts.set(name, (this.attempts.get(name) ?? 0) + 1);
    return true;
  }
  reportEvidence(progress: { addedInformation: boolean; sufficient?: boolean }) {
    if (!this.retrievalOpen) return;
    this.noInformation = progress.addedInformation ? 0 : this.noInformation + 1;
    this.stopped ||= Boolean(progress.sufficient) || this.noInformation >= 2;
  }
  run<T>(operation: (signal: AbortSignal) => Promise<T>, phase: BudgetPhase = "answer"): Promise<T> {
    if (this.remainingMs(phase) <= 0) return Promise.reject(new DOMException("Agent 期限已到", "TimeoutError"));
    return raceAbort(operation, phase === "retrieval" ? this.retrievalSignal : this.signal);
  }
  dispose() { this.controller.abort(new DOMException("Agent 请求已结束", "AbortError")); for (const timer of this.timers) clearTimeout(timer); }
}

