// Offline evaluator only: no credentials, network, provider calls, or production writes.
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type VoiceLatencySample = {
  id: string;
  cell: string;
  status: 'ok' | 'error' | 'timeout' | 'cancelled';
  evidence: 'acoustic' | 'device' | 'server-pcm' | 'silent-sink';
  answerKind: 'answer' | 'filler' | 'error';
  lastSpeechAtMs: number;
  firstAnswerAudioAtMs?: number;
  clockId: string;
  firstAudioClockId?: string;
  stages?: Record<string, number>;
};
export type VoiceLatencyTargets = { meanTargetMs: number; p90TargetMs: number; maxTargetMs: number };
export const DEFAULT_VOICE_LATENCY_TARGETS: VoiceLatencyTargets = {
  meanTargetMs: 5_000, p90TargetMs: 10_000, maxTargetMs: 10_000,
};

/** Every attempted turn remains in the report; absent audio is never a zero. */
export function evaluateVoiceLatency(samples: VoiceLatencySample[], targets = DEFAULT_VOICE_LATENCY_TARGETS, requiredCells: string[] = []) {
  for (const value of Object.values(targets)) if (!Number.isFinite(value) || value <= 0) throw Error('Invalid target');
  const ids = new Set<string>();
  const rows = samples.map(s => {
    if (!s.id || ids.has(s.id)) throw Error('Missing or duplicate sample id');
    ids.add(s.id);
    if (!s.cell || !['ok', 'error', 'timeout', 'cancelled'].includes(s.status)
      || !['acoustic', 'device', 'server-pcm', 'silent-sink'].includes(s.evidence)
      || !['answer', 'filler', 'error'].includes(s.answerKind)) throw Error('Invalid sample category: ' + s.id);
    const problems: string[] = [];
    if (s.status !== 'ok') problems.push(s.status);
    if (s.answerKind !== 'answer') problems.push('no-substantive-answer');
    if (!s.clockId || s.clockId !== s.firstAudioClockId) problems.push('clock-mismatch-or-missing');
    if (!Number.isFinite(s.lastSpeechAtMs) || !Number.isFinite(s.firstAnswerAudioAtMs)) problems.push('missing-or-invalid-audio-time');
    const delta = s.firstAnswerAudioAtMs! - s.lastSpeechAtMs;
    if (Number.isFinite(delta) && delta < 0) problems.push('audio-before-speech-end');
    return { id: s.id, cell: s.cell, evidence: s.evidence, problems,
      latencyMs: problems.length ? null : delta, stages: s.stages };
  });
  // Evidence levels are never pooled: a synthetic sink cannot improve physical E2E.
  const groups = [...new Set(rows.map(r => `${r.cell}\0${r.evidence}`))].map(key => {
    const members = rows.filter(r => `${r.cell}\0${r.evidence}` === key);
    const times = members.flatMap(r => r.latencyMs === null ? [] : [r.latencyMs]).sort((a, b) => a - b);
    const meanMs = times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
    const p90Ms = times.length ? times[Math.ceil(times.length * .9) - 1]! : null;
    const maxMs = times.length ? times.at(-1)! : null;
    const failures = members.length - times.length;
    const overMax = times.filter(t => t > targets.maxTargetMs).length;
    const physicalEvidence = ['acoustic', 'device'].includes(members[0]!.evidence);
    const measuredTargetsMet = !!times.length && !failures && meanMs! <= targets.meanTargetMs
      && p90Ms! <= targets.p90TargetMs && maxMs! <= targets.maxTargetMs;
    return { cell: members[0]!.cell, evidence: members[0]!.evidence, attempts: members.length,
      measured: times.length, failures, overMax, within10sFractionOfAttempts: times.filter(t => t <= 10_000).length / members.length,
      meanMs, p90Ms, maxMs, physicalEvidence, measuredTargetsMet,
      observedPhysicalTargetsMet: physicalEvidence && measuredTargetsMet };
  });
  const missingCells = requiredCells.filter(cell => !rows.some(r => r.cell === cell));
  // The user's mean is across replies, not an additional <=5s requirement for
  // every individual business cell. Keep cell statistics visible regardless.
  const times=rows.flatMap(r=>r.latencyMs===null?[]:[r.latencyMs]).sort((a,b)=>a-b);
  const overall={attempts:rows.length,measured:times.length,failures:rows.length-times.length,
    meanMs:times.length?times.reduce((a,b)=>a+b,0)/times.length:null,
    p90Ms:times.length?times[Math.ceil(times.length*.9)-1]:null,maxMs:times.at(-1)??null,
    within10sFractionOfAttempts:rows.length?times.filter(t=>t<=10000).length/rows.length:0};
  const onePhysicalClockClass=new Set(rows.map(r=>r.evidence)).size===1&&rows.every(r=>['device','acoustic'].includes(r.evidence));
  return { schemaVersion: 2, targets, requiredCells, missingCells, attempts: rows.length, rows, groups,overall,
    observedPhysicalTargetsMet: !!rows.length&&!missingCells.length&&onePhysicalClockClass&&!overall.failures
      &&overall.meanMs!<=targets.meanTargetMs&&overall.p90Ms!<=targets.p90TargetMs&&overall.maxMs!<=targets.maxTargetMs
      &&overall.within10sFractionOfAttempts>=.9,
    limitation: 'Observed samples only; no guarantee for unobserved calls. Server PCM and silent sink cannot certify device playback. Means and percentiles describe measured answers; failures remain in attempts and fail the gate.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw Error('Usage: tsx scripts/voice-latency-benchmark.ts manifest.json report.json');
  const manifest = JSON.parse(fs.readFileSync(input, 'utf8')) as { samples: VoiceLatencySample[]; requiredCells: string[] };
  if (!Array.isArray(manifest.samples)) throw Error('Expected samples array');
  if (!Array.isArray(manifest.requiredCells) || !manifest.requiredCells.length
    || manifest.requiredCells.some(c => typeof c !== 'string' || !c)) throw Error('Expected preregistered requiredCells');
  const report = evaluateVoiceLatency(manifest.samples, DEFAULT_VOICE_LATENCY_TARGETS, manifest.requiredCells);
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ attempts: report.attempts, groups: report.groups,
    observedPhysicalTargetsMet: report.observedPhysicalTargetsMet }));
  if (!report.observedPhysicalTargetsMet) process.exitCode = 1;
}
