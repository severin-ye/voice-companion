import { createHash } from 'node:crypto';
import { z } from 'zod';
import { promptText } from '../../shared/prompt-runtime.js';
import { completeChat, type ChatInput, type ChatResult } from '../chat.js';

export const GROWTH_ASSESSMENT_POLICY = 'growth-assessment.v1';
export type GrowthAssessmentSource = {
  id: string; version: string; rootId: string; content: string;
  kind: 'user_utterance' | 'assistant_utterance' | 'tool_receipt' | 'external_text' | 'diary' | 'dream' | 'imagination' | 'feedback';
  role: 'user' | 'assistant' | 'tool'; valid: boolean;
  world: string; visibility: 'shared' | 'private';
};
export type GrowthAssessmentClaim = {
  id: string; version: string; content: string; sourceIds: string[];
  rootIds: string[]; world: string;
};
export type GrowthAssessmentInput = {
  mode: 'conversation' | 'dream';
  candidate: { content: string; sourceIds: string[]; previousClaimId?: string };
  sources: GrowthAssessmentSource[]; claims: GrowthAssessmentClaim[];
  basePersona: { version: string; text: string };
};
const proposalSchema = z.object({
  content: z.string().trim().min(1).max(500),
  sourceIds: z.array(z.string().min(1)).min(1).max(16),
  previousClaimId: z.string().min(1).nullable(),
  relation: z.enum(['direct', 'repetition', 'independent_support', 'context_difference', 'reversal', 'speculation', 'base_conflict', 'insufficient']),
  claimed: z.boolean(), technicalRefusal: z.boolean(),
  refusal: z.boolean(), reason: z.string().trim().min(1).max(1500),
}).strict();
const outputSchema = z.object({ decisions: z.array(proposalSchema).max(8) }).strict();
export type GrowthAssessmentDecision = {
  content: string; sourceIds: string[]; previousClaimId?: string;
  decision: 'direct' | 'independent_support' | 'correction' | 'tentative' | 'conflict' | 'excluded';
  relation: z.infer<typeof proposalSchema>['relation']; reason: string;
  sourceRefs: Array<{ id: string; version: string; rootId: string }>;
  independent: boolean; refusal: boolean; gateEligible: boolean;
};
export type GrowthAssessment = {
  schemaVersion: 1; policyVersion: string; promptFingerprint: string;
  inputFingerprint: string; model: string; basePersonaVersion: string;
  decisions: GrowthAssessmentDecision[];
};
export type GrowthAssessmentOptions = {
  env: NodeJS.ProcessEnv; signal?: AbortSignal;
  complete?: (input: ChatInput) => Promise<ChatResult>;
};

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Pure replay: consumes a stored response, never calls a model or writes state. */
export function parseGrowthAssessment(text: string, input: GrowthAssessmentInput): GrowthAssessmentDecision[] {
  const trimmed = text.trim();
  const json = trimmed.startsWith('```json\n') && trimmed.endsWith('\n```') ? trimmed.slice(8, -4) : trimmed;
  const parsed = outputSchema.parse(JSON.parse(json));
  const byId = new Map(input.sources.map(source => [source.id, source]));
  if (byId.size !== input.sources.length) throw Error('growth_assessment_duplicate_source');
  const claims = new Map(input.claims.map(claim => [claim.id, claim]));
  return parsed.decisions.map(proposal => {
    const ids = [...new Set(proposal.sourceIds)];
    const sources = ids.map(id => byId.get(id));
    if (sources.some(source => !source)) throw Error('growth_assessment_unknown_source');
    const refs = sources as GrowthAssessmentSource[];
    const previousId = proposal.previousClaimId ?? undefined;
    const previous = previousId ? claims.get(previousId) : undefined;
    if (previousId && !previous) throw Error('growth_assessment_unknown_claim');
    // Public conversation jobs never consume private diary context. Feedback,
    // imagination and dream recombinations cannot create evidence of real acts.
    const ineligible = refs.some(source => !source.valid || source.visibility !== 'shared'
      || ['feedback', 'dream', 'diary', 'imagination'].includes(source.kind));
    const directExpression = refs.some(source => source.kind === 'assistant_utterance' && source.role === 'assistant'
      && input.candidate.sourceIds.includes(source.id));
    const sameWorld = new Set(refs.map(source => source.world)).size === 1
      && (!previous || refs.every(source => source.world === previous.world));
    const newRoots = refs.filter(source => !previous?.rootIds.includes(source.rootId));
    const independent = Boolean(previous && newRoots.length && newRoots.some(source =>
      source.kind === 'tool_receipt' || source.kind === 'external_text'
      || (source.kind === 'assistant_utterance' && source.role === 'assistant')));
    let decision: GrowthAssessmentDecision['decision'] = 'tentative';
    if (ineligible || !proposal.claimed || proposal.technicalRefusal || !directExpression
      || proposal.relation === 'speculation') decision = 'excluded';
    else if (proposal.relation === 'base_conflict') decision = 'conflict';
    else if (!sameWorld || proposal.relation === 'insufficient') decision = 'tentative';
    else if (proposal.relation === 'repetition') decision = 'excluded';
    else if (proposal.relation === 'reversal') decision = previous && independent ? 'correction' : 'tentative';
    else if (proposal.relation === 'independent_support') decision = independent ? 'independent_support' : 'excluded';
    else decision = 'direct';
    const gateEligible = input.mode === 'conversation' && ['direct', 'independent_support', 'correction'].includes(decision)
      && refs.every(source => source.world === 'real');
    return { content: proposal.content, sourceIds: ids, ...(previousId ? { previousClaimId: previousId } : {}),
      decision, relation: proposal.relation, reason: proposal.reason,
      sourceRefs: refs.map(({ id, version, rootId }) => ({ id, version, rootId })),
      independent, refusal: proposal.refusal && gateEligible, gateEligible };
  });
}

/** Stateless, tool-free evaluation; callers persist this receipt and revalidate
 * source versions in their commit transaction. No owner config or chat history. */
export async function assessGrowth(input: GrowthAssessmentInput, options: GrowthAssessmentOptions): Promise<GrowthAssessment> {
  if (input.sources.some(source => source.visibility !== 'shared')) throw Error('growth_assessment_private_context');
  if (input.sources.length > 64 || input.claims.length > 64 || JSON.stringify(input).length > 100_000)
    throw Error('growth_assessment_input_budget');
  const system = promptText('growth.assessment.v1');
  const result = await (options.complete ?? completeChat)({
    workload: 'memory', usageStage: 'growth.assessment', requested: 'deepseek',
    system, user: JSON.stringify(input), webSearch: false, env: options.env,
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (result.provider !== 'deepseek') throw Error('growth_assessment_model_unavailable');
  return { schemaVersion: 1, policyVersion: GROWTH_ASSESSMENT_POLICY,
    promptFingerprint: fingerprint(system), inputFingerprint: fingerprint(input),
    model: 'deepseek/deepseek-flash', basePersonaVersion: input.basePersona.version,
    decisions: parseGrowthAssessment(result.text, input) };
}
