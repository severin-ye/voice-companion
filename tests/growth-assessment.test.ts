import { describe, expect, it, vi } from 'vitest';
import { assessGrowth, parseGrowthAssessment, type GrowthAssessmentInput } from '../server/growth/assessment.js';
import type { ChatInput } from '../server/chat.js';

const input = (): GrowthAssessmentInput => ({
  mode: 'conversation', candidate: { content: '我更愿意先征求写信人的同意。', sourceIds: ['a2'] },
  basePersona: { version: 'p1', text: '温和而有自己的想法' },
  sources: [{ id: 'a2', version: 'v1', rootId: 'r2', content: '我更愿意先征求写信人的同意。',
    kind: 'assistant_utterance', role: 'assistant', valid: true, world: 'real', visibility: 'shared' }],
  claims: [{ id: 'c1', version: 'v1', content: '我愿意直接公开信件', sourceIds: ['a1'], rootIds: ['r1'], world: 'real' }],
});
const proposal = (extra: Record<string, unknown> = {}) => ({ content: '我更愿意先征求写信人的同意。',
  sourceIds: ['a2'], previousClaimId: null, relation: 'direct', claimed: true, technicalRefusal: false,
  refusal: false, reason: '助手直接认领具体立场', ...extra });
const parse = (extra: Record<string, unknown> = {}, data = input()) => parseGrowthAssessment(JSON.stringify({ decisions: [proposal(extra)] }), data)[0];

describe('source-constrained growth assessment', () => {
  it('accepts a directly claimed stance without mutating the input', () => {
    const data = input(), before = structuredClone(data);
    expect(parse({}, data)).toMatchObject({ decision: 'direct', gateEligible: true, sourceRefs: [{ id: 'a2', version: 'v1', rootId: 'r2' }] });
    expect(data).toEqual(before);
  });
  it('records a grounded reversal and preserves the old claim reference', () => {
    expect(parse({ relation: 'reversal', previousClaimId: 'c1' })).toMatchObject({ decision: 'correction', independent: true, previousClaimId: 'c1' });
  });
  it('does not count a shared root as an independent support or reversal', () => {
    const data = input(); data.sources[0].rootId = 'r1';
    expect(parse({ relation: 'independent_support', previousClaimId: 'c1' }, data).decision).toBe('excluded');
    expect(parse({ relation: 'reversal', previousClaimId: 'c1' }, data).decision).toBe('tentative');
  });
  it.each([{ claimed: false }, { technicalRefusal: true }, { relation: 'speculation' }, { relation: 'repetition' }])('excludes non-evidence %j', extra => {
    expect(parse({ ...extra, refusal: true })).toMatchObject({ decision: 'excluded', refusal: false, gateEligible: false });
  });
  it('holds base conflicts and uncertain comparisons out of current projection', () => {
    expect(parse({ relation: 'base_conflict' }).decision).toBe('conflict');
    expect(parse({ relation: 'insufficient' }).decision).toBe('tentative');
  });
  it('keeps different contexts distinct but prevents cross-world confirmations', () => {
    expect(parse({ relation: 'context_difference' }).decision).toBe('direct');
    const data = input(); data.sources[0].world = 'roleplay';
    expect(parse({ relation: 'reversal', previousClaimId: 'c1' }, data).decision).toBe('tentative');
  });
  it.each(['feedback', 'dream', 'diary', 'imagination'] as const)('excludes %s as real evidence', kind => {
    const data = input(); data.sources[0].kind = kind;
    expect(parse({}, data)).toMatchObject({ decision: 'excluded', gateEligible: false });
  });
  it('rejects imaginary citations, malformed model output and source ambiguity', () => {
    expect(() => parse({ sourceIds: ['invented'] })).toThrow('unknown_source');
    expect(() => parse({ previousClaimId: 'invented' })).toThrow('unknown_claim');
    expect(() => parseGrowthAssessment('prefix {"decisions":[]}', input())).toThrow();
    expect(() => parse({ refusal: 'true' })).toThrow();
    const data = input(); data.sources.push(data.sources[0]);
    expect(() => parse({}, data)).toThrow('duplicate_source');
  });
  it('never allows dream replay to satisfy real experience gates', () => {
    const data = input(); data.mode = 'dream';
    expect(parse({}, data).gateEligible).toBe(false);
  });
  it('isolates calls from conversation history, search and tools and fingerprints effective prompt/input', async () => {
    const complete = vi.fn(async (_request: ChatInput) => ({ provider: 'deepseek' as const, text: JSON.stringify({ decisions: [proposal()] }) }));
    const first = await assessGrowth(input(), { env: {}, complete });
    const second = await assessGrowth(input(), { env: {}, complete });
    expect(first).toEqual(second);
    expect(first.inputFingerprint).toHaveLength(64);
    expect(complete.mock.calls[0][0]).toMatchObject({ workload: 'memory', webSearch: false, usageStage: 'growth.assessment' });
    expect(complete.mock.calls[0][0]).not.toHaveProperty('history');
    expect(complete.mock.calls[0][0]).not.toHaveProperty('agent');
  });
  it('rejects private context before model dispatch and permits zero decisions', async () => {
    const complete = vi.fn(async () => ({ provider: 'deepseek' as const, text: '{"decisions":[]}' }));
    const data = input(); data.sources[0].visibility = 'private';
    await expect(assessGrowth(data, { env: {}, complete })).rejects.toThrow('private_context');
    expect(complete).not.toHaveBeenCalled();
    expect((await assessGrowth(input(), { env: {}, complete })).decisions).toEqual([]);
  });
});
