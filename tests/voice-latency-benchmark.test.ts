import { describe, expect, it } from 'vitest';
import { evaluateVoiceLatency, type VoiceLatencySample } from '../scripts/voice-latency-benchmark.js';
const sample = (id: number, latencyMs = 4_000, patch: Partial<VoiceLatencySample> = {}): VoiceLatencySample => ({
  id: String(id), cell: 'warm-old-history-chat', status: 'ok', evidence: 'acoustic', answerKind: 'answer',
  lastSpeechAtMs: 1_000, firstAnswerAudioAtMs: 1_000 + latencyMs, clockId: 'capture-1', firstAudioClockId: 'capture-1', ...patch,
});
describe('voice latency benchmark evidence and failure accounting', () => {
  it('measures speech end to substantive audio using nearest-rank p90', () => {
    const r = evaluateVoiceLatency(Array.from({length:10}, (_, i) => sample(i, i === 9 ? 10_000 : 4_000)));
    expect(r.groups[0]).toMatchObject({attempts:10, meanMs:4_600, p90Ms:4_000, maxMs:10_000, observedPhysicalTargetsMet:true});
  });
  it('retains a slow outlier even when p90 and mean pass', () => {
    const r = evaluateVoiceLatency(Array.from({length:20}, (_, i) => sample(i, i === 19 ? 11_000 : 1_000)));
    expect(r.groups[0]).toMatchObject({p90Ms:1_000, maxMs:11_000, overMax:1, observedPhysicalTargetsMet:false});
  });
  it('keeps failures, missing audio, fillers and cancellations in the denominator', () => {
    const r = evaluateVoiceLatency([sample(0), sample(1, 0, {status:'timeout',firstAnswerAudioAtMs:undefined}),
      sample(2, 200, {answerKind:'filler'}), sample(3, 100, {status:'cancelled'})]);
    expect(r.groups[0]).toMatchObject({attempts:4, measured:1, failures:3, within10sFractionOfAttempts:.25, observedPhysicalTargetsMet:false});
  });
  it('rejects cross-clock and backwards measurements instead of clamping', () => {
    const r = evaluateVoiceLatency([sample(0, 1, {firstAudioClockId:'server'}), sample(1, -1)]);
    expect(r.groups[0]).toMatchObject({measured:0, failures:2, meanMs:null});
  });
  it('does not certify server PCM or virtual playback as physical playback', () => {
    const r = evaluateVoiceLatency([sample(0), sample(1, 10, {evidence:'server-pcm'}), sample(2, 10, {evidence:'silent-sink'})]);
    expect(r.groups).toHaveLength(3);
    expect(r.groups[1]).toMatchObject({measuredTargetsMet:true, observedPhysicalTargetsMet:false});
    expect(r.observedPhysicalTargetsMet).toBe(false);
  });
  it('keeps difficult-cell statistics while applying the requested mean across all replies', () => {
    const r = evaluateVoiceLatency([sample(0), sample(1, 6_000, {cell:'cold-new-history-memory'})]);
    expect(r.groups).toHaveLength(2);expect(r.groups[1].meanMs).toBe(6000);
    expect(r.observedPhysicalTargetsMet).toBe(true);
    expect(r.overall).toMatchObject({attempts:2,meanMs:5000,maxMs:6000});
    expect(evaluateVoiceLatency([]).observedPhysicalTargetsMet).toBe(false);
  });
  it('rejects duplicate trial identities', () => {
    expect(() => evaluateVoiceLatency([sample(0), sample(0)])).toThrow('duplicate');
  });
  it('fails when a preregistered difficult cell is missing', () => {
    const r = evaluateVoiceLatency([sample(0)], undefined, ['warm-old-history-chat','cold-old-history-memory']);
    expect(r.missingCells).toEqual(['cold-old-history-memory']);
    expect(r.observedPhysicalTargetsMet).toBe(false);
  });
});
