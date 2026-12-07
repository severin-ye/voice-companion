import { createHash } from 'node:crypto';
import type { GrowthRecord } from './store.js';
import type { GrowthAssessmentDecision } from './assessment.js';

// Time curve and consolidation thresholds adapted from dsh-fish 0.8.6,
// commit 7e9d433461f7d12119801185955e0582297faa5c (MIT, ssamurias).
// Evidence grouping is stricter: repeated roots and contextual changes cannot
// manufacture independent experiences. No model, clock read, or writes here.
const DAY = 86_400_000;
export const GROWTH_PROJECTION_POLICY = 'growth-projection.v1';
export type GrowthProjectionOptions = {
  now: string; startedAt: string; growthDays?: number; budget?: number;
  basePersonaVersion?: string; allowed?: (text: string) => boolean;
};
export type ProjectedJudgment = {
  id: string; text: string; members: string[]; roots: string[];
  mentions: number; verified: number; solid: boolean; faded: boolean; lastTouchedAt: string;
};
export type ProjectedStance = ProjectedJudgment & { kind: 'like' | 'never' };
const decision = (r: GrowthRecord) => r.assessment.decision as GrowthAssessmentDecision | undefined;
const receiptVersion = (r: GrowthRecord) => (r.assessment.receipt as {basePersonaVersion?:string}|undefined)?.basePersonaVersion;
const accepted = (r: GrowthRecord) => ['direct', 'independent_support', 'correction'].includes(decision(r)?.decision ?? '');
const time = (value: string) => Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
const ordered = (a: GrowthRecord, b: GrowthRecord) => a.sequence - b.sequence || a.id.localeCompare(b.id);
function bounded(value: number | undefined, low: number, high: number, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(low, Math.min(high, Math.floor(value)));
}
export function growthStageBounds(growthDays = 30): number[] {
  const days = bounded(growthDays, 7, 180, 30);
  const bounds = [.27, .54, .87, 1].map(weight => Math.round(weight * days));
  for (let i = 0; i < bounds.length; i++) bounds[i] = Math.max(i ? bounds[i-1] + 1 : 1, bounds[i]);
  return bounds;
}
function kindOf(text: string): 'like' | 'never' | undefined {
  if (/绝不|永远不会|不会再|不会去|不会做|不想再|不愿意再|不做|不答应|不配合|拒绝|不(?:喜欢|爱|想|愿意)/.test(text)) return 'never';
  if (/喜欢|爱看|爱听|宁愿|更愿意|偏爱|更想/.test(text)) return 'like';
}
const normalized = (text: string) => text.replace(/[\s，。！？、,.!?；;：:'"「」（）()]/g, '');
// Connected overlap groups: one experience repeated with extra citations still
// counts once. We never treat a model-supplied numeric count as evidence.
function independentCount(records: GrowthRecord[]): number {
  const groups: Set<string>[] = [];
  for (const record of records) {
    const roots = new Set(record.roots);
    if (!roots.size) continue;
    for (let i = groups.length - 1; i >= 0; i--) {
      if ([...groups[i]].some(root => roots.has(root))) {
        for (const root of groups.splice(i, 1)[0]) roots.add(root);
      }
    }
    groups.push(roots);
  }
  return groups.length;
}

export function projectGrowth(input: GrowthRecord[], options: GrowthProjectionOptions) {
  const now = time(options.now), started = time(options.startedAt);
  if (!Number.isFinite(now) || !Number.isFinite(started)) throw Error('growth_projection_invalid_time');
  const growthDays = bounded(options.growthDays, 7, 180, 30);
  const day = Math.max(1, Math.floor((now - started) / DAY) + 1);
  const timeStage = Math.min(4, growthStageBounds(growthDays).findIndex(bound => day <= bound) + 1 || 4);
  const all = [...input].sort(ordered);
  const byId = new Map(all.map(record => [record.id, record]));
  const valid = (r: GrowthRecord) => {
    // Store must explicitly audit historical sources. Old records lacking the
    // marker can be used only when still active (store already validated them).
    const sourcesValid = (r as GrowthRecord & {sourcesValid?:boolean}).sourcesValid;
    return (sourcesValid === true || (sourcesValid === undefined && r.active))
      && accepted(r) && r.sources.length > 0 && r.roots.length > 0
      && r.sources.some(source => source.role === 'assistant' && source.delivery !== 'unknown')
      && Number.isFinite(time(r.createdAt)) && time(r.createdAt) <= now
      && (!options.basePersonaVersion || receiptVersion(r) === options.basePersonaVersion);
  };
  const historical = all.filter(valid);
  const validIds = new Set(historical.map(r => r.id));
  const supersededIds = new Set(all.map(r => r.supersedes).filter(Boolean));
  const live = historical.filter(r => r.active && !supersededIds.has(r.id));
  const gateEvidence = historical.filter(r => decision(r)?.gateEligible === true);
  // A real chain A -> B -> C contains two changes, even though B is no longer
  // current. Each link needs its own new experience and an audited predecessor.
  const corrections = gateEvidence.filter(r => {
    const d = decision(r)!;
    const previous = d.previousClaimId ? byId.get(d.previousClaimId) : undefined;
    return d.decision === 'correction' && d.independent === true && d.relation === 'reversal'
      && previous && validIds.has(previous.id) && previous.sequence < r.sequence
      && r.supersedes === previous.id && normalized(previous.content) !== normalized(r.content)
      && r.roots.some(root => !previous.roots.includes(root));
  });
  const counts = {
    claimed: independentCount(gateEvidence),
    refusals: independentCount(gateEvidence.filter(r => decision(r)?.refusal === true)),
    corrections: independentCount(corrections),
  };
  const gates = { claimed: counts.claimed >= 1, refusals: counts.refusals >= 2, corrections: counts.corrections >= 2 };
  const gateKeys = ['claimed', 'refusals', 'corrections'] as const;
  const passed: string[] = [], forced: string[] = [];
  let gateStage = 1;
  for (const gate of gateKeys) {
    if (gates[gate]) { passed.push(gate); gateStage++; }
    else if (day > growthDays) { forced.push(gate); gateStage++; }
    else break;
  }
  const stage = { stage: Math.min(timeStage, gateStage), timeStage, day, growthDays,
    name: ['信任', '自主', '主动', '整合'][Math.min(timeStage, gateStage)-1],
    forced, passed, gates, counts };

  const groups: GrowthRecord[][] = [];
  const memberOf = new Map<string, GrowthRecord[]>();
  for (const r of live) {
    const d = decision(r)!;
    const previousGroup = d.decision === 'independent_support' && d.previousClaimId ? memberOf.get(d.previousClaimId) : undefined;
    // Exact same proposition or an assessed support edge, never bare lexical
    // similarity. A context_difference remains independently addressable.
    const group = d.relation === 'context_difference' ? undefined : previousGroup ?? groups.find(items =>
      items.every(item => decision(item)?.relation !== 'context_difference') && normalized(items[0].content) === normalized(r.content));
    if (group) { group.push(r); memberOf.set(r.id, group); }
    else { const fresh = [r]; groups.push(fresh); memberOf.set(r.id, fresh); }
  }
  const judgments: ProjectedJudgment[] = groups.map(group => {
    const latest = group[group.length-1];
    const mentions = independentCount(group);
    const verified = independentCount(group.filter(r => decision(r)?.decision === 'independent_support' && decision(r)?.independent));
    const lastTouched = Math.max(...group.map(r => time(r.createdAt)));
    const eligible = mentions >= 3 || verified >= 2;
    const faded = eligible && lastTouched < now - 90 * DAY;
    return {id:latest.id, text:latest.content, members:group.map(r => r.id), roots:[...new Set(group.flatMap(r => r.roots))].sort(),
      mentions, verified, solid:eligible && !faded, faded, lastTouchedAt:new Date(lastTouched).toISOString()};
  }).sort((a,b) => Number(b.solid)-Number(a.solid) || b.mentions+b.verified-a.mentions-a.verified
    || time(b.lastTouchedAt)-time(a.lastTouchedAt) || a.id.localeCompare(b.id));
  const stanceCandidates: ProjectedStance[] = Object.values(gates).every(Boolean) ? judgments.flatMap(judgment => {
    const kind = kindOf(judgment.text);
    return kind && (judgment.mentions >= 2 || judgment.verified >= 2) ? [{...judgment, kind}] : [];
  }) : [];
  // Exact object comparison keeps qualifiers such as tonight/permanently in
  // the key. Opposing statements without an explicit correction remain in
  // judgments/history; only a newer evidenced stance wins this derived list.
  const topic = (text: string) => normalized(text).replace(/我|绝不|永远不会|不会再|不会去|不会做|不想再|不愿意再|不喜欢|不愿意|不做|不答应|不配合|拒绝|喜欢|爱看|爱听|偏爱|更想|宁愿|更愿意/g, '');
  const stances = stanceCandidates.filter(candidate => !stanceCandidates.some(other =>
    other.kind !== candidate.kind && topic(other.text) && topic(other.text) === topic(candidate.text)
    && time(other.lastTouchedAt) >= time(candidate.lastTouchedAt))).slice(0,12);
  const budget = bounded(options.budget, 0, 1800, 1800);
  const lines: string[] = [], projectedIds: string[] = [], stanceIds: string[] = [];
  let used = 0;
  const append = (judgment: ProjectedJudgment, stance: boolean) => {
    if (options.allowed && !options.allowed(judgment.text)) return false;
    const line = '- ' + judgment.text;
    const cost = line.length + (lines.length ? 1 : 0);
    if (used + cost > budget) return false;
    used += cost; lines.push(line);
    projectedIds.push(...judgment.members);
    if (stance) stanceIds.push(...judgment.members);
    return true;
  };
  // At most three current judgments and eight stances share one hard budget.
  const stanceMembers = new Set(stanceCandidates.flatMap(s => s.members));
  let shown = 0;
  for (const judgment of judgments) {
    if (stanceMembers.has(judgment.id)) continue;
    if (append(judgment, false) && ++shown >= 3) break;
  }
  let shownStances = 0;
  for (const stance of stances) if (append(stance, true) && ++shownStances >= 8) break;
  const result = { policyVersion:GROWTH_PROJECTION_POLICY, stage, judgments, stances,
    prompt:lines.join('\n'), projectedIds:[...new Set(projectedIds)], stanceIds:[...new Set(stanceIds)] };
  return {...result, fingerprint:createHash('sha256').update(JSON.stringify(result)).digest('hex')};
}
