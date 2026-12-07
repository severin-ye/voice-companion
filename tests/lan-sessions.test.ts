import { afterEach, expect, it, vi } from 'vitest';
import { LanCallTracker, trackVoiceSocket } from '../server/lan-sessions.js';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
afterEach(() => vi.useRealTimers());
it('records a missed cloud heartbeat against its attached session before disconnecting', async () => {
  vi.useFakeTimers();
  const tracker = new LanCallTracker({load:()=>[],save:()=>{},isEnded:()=>false,end:async()=>{}});
  const socket = Object.assign(new EventEmitter(), {ping:vi.fn(),terminate:vi.fn()});
  const timeout=vi.fn();
  trackVoiceSocket(socket as unknown as WebSocket,tracker,timeout);
  tracker.session('cloud-call',socket);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(timeout).toHaveBeenCalledExactlyOnceWith(['cloud-call']);
  expect(socket.terminate).toHaveBeenCalledOnce();
  socket.emit('close');tracker.close();
});
it('tracks standalone socket loss, cancels its deadline on reattach, and stops heartbeat on close', async () => {
  vi.useFakeTimers(); const ended = new Set<string>();
  const tracker = new LanCallTracker({load:()=>[],save:()=>{},isEnded:id=>ended.has(id),end:async id=>{ended.add(id);}});
  const socket = Object.assign(new EventEmitter(), {ping:vi.fn(),terminate:vi.fn()});
  trackVoiceSocket(socket as unknown as WebSocket,tracker);
  tracker.session('server-call',socket);
  await vi.advanceTimersByTimeAsync(20_000); expect(socket.ping).toHaveBeenCalledOnce();
  socket.emit('pong'); socket.emit('close');
  const next = Object.assign(new EventEmitter(), {ping:vi.fn(),terminate:vi.fn()});
  tracker.session('server-call',next);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(ended.size).toBe(0); expect(socket.terminate).not.toHaveBeenCalled();
  tracker.disconnected(next); await vi.advanceTimersByTimeAsync(30_000);
  expect(ended.has('server-call')).toBe(true); tracker.close();
});
it('snapshots distinguish active sockets, reconnect grace and already ended calls without persisting', async () => {
  vi.useFakeTimers();
  const ended = new Set<string>(); const save = vi.fn();
  const tracker = new LanCallTracker({ load: () => ['recovering'], save, isEnded: id => ended.has(id), end: async id => { ended.add(id); } });
  const socket = {};
  tracker.session('live', socket);
  save.mockClear();
  expect(tracker.snapshot()).toEqual([{ id: 'recovering', connected: false }, { id: 'live', connected: true }]);
  ended.add('live');
  expect(tracker.snapshot()).toEqual([{ id: 'recovering', connected: false }]);
  expect(save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tracker.snapshot()).toEqual([]);
  tracker.close();
});
it('allows short reconnects, then ends abandoned calls and releases the mode guard', async () => {
  vi.useFakeTimers();
  const ended = new Set<string>(); let persisted: string[] = [];
  const tracker = new LanCallTracker({ load: () => [], save: ids => { persisted = ids; },
    isEnded: id => ended.has(id), end: async id => { ended.add(id); } });
  const first = {}, second = {};
  tracker.session('call', first); tracker.disconnected(first);
  await vi.advanceTimersByTimeAsync(20_000);
  tracker.session('call', second);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ended.size).toBe(0); expect(tracker.count()).toBe(1);
  tracker.disconnected(second); await vi.advanceTimersByTimeAsync(30_000);
  expect(ended.has('call')).toBe(true); expect(tracker.count()).toBe(0); expect(persisted).toEqual([]);
  tracker.close();
});
it('recovers persisted sessions after PC process loss, and retries a failed end', async () => {
  vi.useFakeTimers(); let attempts = 0; const ended = new Set<string>();
  const tracker = new LanCallTracker({ load: () => ['lost'], save: () => {}, isEnded: id => ended.has(id),
    end: async id => { if (++attempts === 1) throw Error('temporary unavailable'); ended.add(id); } });
  await vi.advanceTimersByTimeAsync(30_000); expect(tracker.count()).toBe(1);
  await vi.advanceTimersByTimeAsync(30_000); expect(tracker.count()).toBe(0); expect(attempts).toBe(2);
  tracker.close();
});
