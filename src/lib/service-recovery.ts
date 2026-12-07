type TimerHandle = ReturnType<typeof setTimeout>;

type RecoveryOptions<T> = {
  load: () => Promise<T>;
  onConnected: (value: T) => void;
  onDisconnected: (error: unknown) => void;
  retryMs?: number;
  pollMs?: number;
};

export function recoverService<T>({
  load,
  onConnected,
  onDisconnected,
  retryMs = 2_000,
  pollMs = 10_000,
}: RecoveryOptions<T>): () => void {
  let cancelled = false;
  let timer: TimerHandle | undefined;

  const attempt = async () => {
    try {
      const value = await load();
      if (!cancelled) {
        onConnected(value);
        timer = setTimeout(() => void attempt(), pollMs);
      }
    } catch (error) {
      if (cancelled) return;
      onDisconnected(error);
      timer = setTimeout(() => void attempt(), retryMs);
    }
  };

  void attempt();
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
