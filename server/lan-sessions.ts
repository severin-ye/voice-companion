import type { WebSocket } from 'ws';

/** Socket liveness is shared by LAN and standalone-server voice endpoints. */
export function trackVoiceSocket(socket: WebSocket, tracker: LanCallTracker, onTimeout?: (sessionIds:string[])=>void): void {
  let alive = true;
  socket.on('pong', () => { alive = true; });
  const heartbeat = setInterval(() => {
    if (!alive) {
      clearInterval(heartbeat);
      try { onTimeout?.(tracker.sessionsFor(socket)); } catch { /* Diagnostics cannot retain a dead socket. */ }
      socket.terminate();
    }
    else { alive = false; socket.ping(); }
  }, 20_000);
  heartbeat.unref();
  socket.once('close', () => { clearInterval(heartbeat); tracker.disconnected(socket); });
}

/** Voice process-loss recovery. A brief reconnect keeps the same session alive;
 * an abandoned call is ended through the existing idempotent dream coordinator.
 * Persisted IDs contain no transcript, audio, credential or certificate. */
export class LanCallTracker {
  private entries = new Map<string, { sockets: Set<object>; timer?: ReturnType<typeof setTimeout> }>();
  constructor(private readonly options: {
    load: () => string[]; save: (ids: string[]) => void;
    isEnded: (id: string) => boolean; end: (id: string) => Promise<void>;
    graceMs?: number | (()=>number);
  }) {
    for (const id of options.load()) {
      if (!options.isEnded(id)) this.entries.set(id, { sockets: new Set() });
    }
    for (const id of this.entries.keys()) this.schedule(id);
  }
  session(id: string, socket: object): void {
    this.prune();
    let entry = this.entries.get(id);
    if (!entry) { entry = { sockets: new Set() }; this.entries.set(id, entry); }
    clearTimeout(entry.timer); entry.timer = undefined;
    entry.sockets.add(socket);
    this.persist();
  }
  disconnected(socket: object): void {
    this.prune();
    for (const [id, entry] of this.entries) {
      if (entry.sockets.delete(socket) && !entry.sockets.size) this.schedule(id);
    }
  }
  count(): number { this.prune(); return this.entries.size; }
  sessionsFor(socket:object):string[] {
    return [...this.entries].filter(([id,entry])=>entry.sockets.has(socket)&&!this.options.isEnded(id)).map(([id])=>id);
  }
  /** A status read must not persist or mistake an ended session awaiting cleanup for a call. */
  snapshot(): { id: string; connected: boolean }[] {
    return [...this.entries].filter(([id]) => !this.options.isEnded(id))
      .map(([id, entry]) => ({ id, connected: entry.sockets.size > 0 }));
  }
  close(): void { for (const entry of this.entries.values()) clearTimeout(entry.timer); }
  private schedule(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.timer || entry.sockets.size) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (entry.sockets.size || this.options.isEnded(id)) { this.prune(); return; }
      void this.options.end(id).then(() => this.prune(), () => this.schedule(id));
    }, typeof this.options.graceMs==='function'?this.options.graceMs():this.options.graceMs ?? 30_000);
    entry.timer.unref?.();
  }
  private prune(): void {
    let changed = false;
    for (const [id, entry] of this.entries) if (this.options.isEnded(id)) {
      clearTimeout(entry.timer); this.entries.delete(id); changed = true;
    }
    if (changed) this.persist();
  }
  private persist(): void { this.options.save([...this.entries.keys()]); }
}
