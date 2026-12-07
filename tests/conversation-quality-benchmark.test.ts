import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  applyReviews, loadFrozenSuite, outputHash, runBenchmark, scoreCase, summarizeLatency, summarizeQuality,
  type BenchmarkCase, type CaseResult, type Review, type TransportResult,
} from '../scripts/conversation-quality-benchmark.js';

const directory = resolve('experiments/conversation-quality');
const fixture: BenchmarkCase = { id: 'sample', category: 'target-correction', split: 'validation',
  family: 'unit-only', provenance: 'synthetic-structure-only', history: [{ role: 'assistant', content: 'old answer' }],
  currentRequest: 'new question', context: {}, assertions: [{ id: 'nonempty', kind: 'nonempty' },
    { id: 'no-copy', kind: 'not-exact-history' }, { id: 'no-bad', kind: 'forbid', value: 'bad' }],
  rubric: [{ id: 'meaning', requirement: 'actually answer', acceptable: [], failures: [] }] };
const review = (output: TransportResult): Review => ({ caseId: fixture.id, outputSha256: outputHash(output),
  reviewer: 'unit-review-fixture', method: 'human', reviewedAt: '2026-11-11T00:00:00Z',
  rubricScores: { meaning: { pass: true, evidence: 'Unit fixture only; not real semantic evaluation.' } } });

describe('frozen neutral suite', () => {
  it('verifies hashes, disjoint families, category counts and unique input structures', async () => {
    const all = await loadFrozenSuite(directory);
    expect(all).toHaveLength(56);
    expect(new Set(all.map(c => c.id)).size).toBe(56);
    const validation = all.filter(c => c.split === 'validation');
    const test = all.filter(c => c.split === 'test');
    expect(test.every(t => !validation.some(v => v.family === t.family))).toBe(true);
    expect(new Set(all.map(c => JSON.stringify([c.history,c.currentRequest]))).size).toBe(56);
    for (const category of new Set(all.map(c => c.category))) {
      expect(validation.filter(c => c.category === category)).toHaveLength(4);
      expect(test.filter(c => c.category === category)).toHaveLength(4);
    }
    expect(all.every(c => c.provenance === 'synthetic-structure-only' && c.rubric.length > 0)).toBe(true);
    expect((await loadFrozenSuite(directory, 'validation')).every(c => c.split === 'validation')).toBe(true);
    const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8'));
    expect(manifest.status).toBe('frozen-before-first-product-test');
  });
});

describe('semantic scoring cannot silently become a keyword pass', () => {
  it('keeps unreviewed and stale-review outputs pending', () => {
    const output = { text: 'new answer' };
    expect(scoreCase(fixture, output).pass).toBe(false);
    expect(scoreCase(fixture, output).semantic).toBe('pending');
    expect(scoreCase(fixture, output, review({ text: 'different' })).semantic).toBe('pending');
    expect(scoreCase(fixture, output, { ...review(output), rubricScores: {} }).semantic).toBe('pending');
    expect(scoreCase(fixture, output, review(output)).pass).toBe(true);
  });
  it('does not override deterministic failure or negative semantic review', () => {
    const output = { text: 'bad old answer' };
    expect(scoreCase(fixture, output, review(output)).pass).toBe(false);
    const other = { text: 'fine' };
    expect(scoreCase(fixture, other, { ...review(other), rubricScores: {
      meaning: { pass: false, evidence: 'Fails the target requirement.' },
    } }).semantic).toBe('fail');
    expect(scoreCase(fixture, { text: 'old answer' }).assertions.find(a => a.id === 'no-copy')!.pass).toBe(false);
  });
});

describe('runner evidence and cancellation', () => {
  it('retains every input/output/error, isolates mutation and marks mock', async () => {
    const rows = await runBenchmark([fixture, { ...fixture, id: 'throws' }], async input => {
      if (input.id === 'throws') throw new Error('injected failure');
      input.history.length = 0;
      return { text: 'answer', trace: { synthetic: true } };
    }, { runKind: 'mock' });
    expect(rows).toHaveLength(2);
    expect(rows[0].input.history).toHaveLength(1);
    expect(rows[0].outputSha256).toBe(outputHash(rows[0].output!));
    expect(rows[1].error).toBe('injected failure');
    expect(rows[1].score.pass).toBe(false);
    expect(summarizeQuality(rows).passes).toBe(false);
    expect(summarizeLatency(rows).passes).toBe(false);
  });
  it('aborts timeout, retains failure and counts it in the 10s denominator', async () => {
    let aborted = false;
    const rows = await runBenchmark([fixture], async (_, { signal }) => {
      signal.addEventListener('abort', () => { aborted = true; });
      return new Promise<TransportResult>(() => {});
    }, { runKind: 'real', timeoutMs: 5 });
    expect(aborted).toBe(true);
    expect(rows[0].timedOut).toBe(true);
    expect(summarizeLatency(rows).timeouts).toBe(1);
    expect(summarizeLatency(rows).actualAnswerPlayback.within10sFraction).toBe(0);
  });
});

const row = (ms: number, evidence: 'device-observed' | 'simulated' = 'device-observed'): CaseResult => ({
  caseId: fixture.id, input: fixture, output: { text: 'answer', timing: {
    ttftMs: 0, firstPcmMs: 0, firstActualAnswerPlaybackMs: ms, playbackEvidence: evidence,
  } }, outputSha256: null, error: null, elapsedMs: ms, timedOut: false,
  score: scoreCase(fixture, null), runKind: 'real',
});

describe('actual answer playback is distinct from TTFT and PCM', () => {
  it('applies mean, p90 and hard cap independently', () => {
    const rows = Array.from({ length: 10 }, () => row(4000));
    expect(summarizeLatency(rows).passes).toBe(true);
    rows[9] = row(10001);
    const stats = summarizeLatency(rows);
    expect(stats.actualAnswerPlayback.p90Ms).toBe(4000);
    expect(stats.actualAnswerPlayback.within10sFraction).toBe(.9);
    expect(stats.passes).toBe(false); // hard maximum still failed
    expect(summarizeLatency([row(6000)]).passes).toBe(false); // average failed
  });
  it('rejects missing, simulated, mock, failed and malformed playback evidence', () => {
    expect(summarizeLatency([row(1, 'simulated')]).actualAnswerPlayback.observed).toBe(0);
    const missing = row(1); delete missing.output!.timing!.firstActualAnswerPlaybackMs;
    const mock = { ...row(1), runKind: 'mock' as const };
    const error = { ...row(1), error: 'failed' };
    expect(summarizeLatency([row(1), missing, mock, error, row(NaN), row(-1)]).actualAnswerPlayback.within10sFraction).toBe(1/6);
    expect(summarizeLatency([]).passes).toBe(false);
  });
  it('rejects impossible timing order and attaches reviews without transport calls', () => {
    const bad = row(1000); bad.output!.timing!.firstPcmMs = 2000;
    expect(summarizeLatency([bad]).passes).toBe(false);
    const saved = row(1000); saved.outputSha256 = outputHash(saved.output!);
    const reviewed = applyReviews([saved], [review(saved.output!)]);
    expect(reviewed[0].score.pass).toBe(true);
    expect(summarizeQuality(reviewed).passes).toBe(true);
    expect(saved.score.pass).toBe(false);
  });
});
