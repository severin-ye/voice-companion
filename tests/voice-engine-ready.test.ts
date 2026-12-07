import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ agents: vi.fn(), rtc: vi.fn(), logger: vi.fn(), failure: false }));
vi.mock('@livekit/agents', () => {
  state.agents();
  return { loggerOptions: () => { if (state.failure) throw new Error('SDK unavailable'); return undefined; }, initializeLogger: state.logger };
});
vi.mock('@livekit/rtc-node', () => { state.rtc(); return {}; });
beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); state.failure = false; });

it('legacy readiness does not load either SDK or make provider requests', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    const { prepareVoiceEngine } = await import('../server/voice/engine.js');
    await prepareVoiceEngine('legacy');
    expect(state.agents).not.toHaveBeenCalled(); expect(state.rtc).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it('coalesces concurrent preparation and initializes the logger once without provider calls', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    const { prepareVoiceEngine } = await import('../server/voice/engine.js');
    await Promise.all([prepareVoiceEngine('livekit'), prepareVoiceEngine('livekit')]);
    await prepareVoiceEngine('livekit');
    expect(state.agents).toHaveBeenCalledOnce(); expect(state.rtc).toHaveBeenCalledOnce();
    expect(state.logger).toHaveBeenCalledExactlyOnceWith({ pretty: false, level: 'silent' });
    expect(fetch).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it('retains preparation failure and never silently falls back or retries', async () => {
  state.failure = true;
  const { prepareVoiceEngine } = await import('../server/voice/engine.js');
  await expect(prepareVoiceEngine('livekit')).rejects.toThrow('SDK unavailable');
  await expect(prepareVoiceEngine('livekit')).rejects.toThrow('SDK unavailable');
  expect(state.logger).not.toHaveBeenCalled();
});
