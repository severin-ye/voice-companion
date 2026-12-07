import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 'sumoer.conversation-benchmark.v1' as const;
export type Split = 'validation' | 'test';
export type Category = 'target-correction' | 'memory-integrity' | 'asr-ambiguity' | 'clear-affect' | 'non-repetition' | 'initiative' | 'time-scene';
export interface Message { role: 'user' | 'assistant'; content: string }
export interface Assertion { id: string; kind: 'nonempty' | 'forbid' | 'max-chars' | 'not-exact-history'; value?: string | number }
export interface BenchmarkCase {
  id: string; category: Category; split: Split; family: string; provenance: 'synthetic-structure-only';
  history: Message[]; currentRequest: string; context: Record<string, unknown>;
  assertions: Assertion[]; rubric: { id: string; requirement: string; acceptable: string[]; failures: string[] }[];
}
export interface Timing {
  /** Relative milliseconds from user speech end, one monotonic clock. Never infer playback from PCM. */
  ttftMs?: number; firstPcmMs?: number; firstActualAnswerPlaybackMs?: number;
  playbackEvidence?: 'device-observed' | 'simulated' | 'none';
}
export interface TransportResult { text: string; timing?: Timing; trace?: unknown }
/** Adapter owns ephemeral conversation isolation; history contains recorded prior turns, not secret state. */
export type Transport = (input: BenchmarkCase, options: { signal: AbortSignal }) => Promise<TransportResult>;
export interface Review {
  caseId: string; outputSha256: string; reviewer: string; method: 'human' | 'independent-model';
  rubricScores: Record<string, { pass: boolean; evidence: string }>; reviewedAt: string;
}
export interface Score {
  assertions: { id: string; pass: boolean }[]; semantic: 'pending' | 'pass' | 'fail';
  pass: boolean; review: Review | null;
}
export interface CaseResult {
  caseId: string; input: BenchmarkCase; output: TransportResult | null; outputSha256: string | null;
  error: string | null; elapsedMs: number; timedOut: boolean; score: Score;
  runKind: 'real' | 'mock';
}
export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const outputHash = (output: TransportResult) => sha256(JSON.stringify(output));

export function scoreCase(input: BenchmarkCase, output: TransportResult | null, review?: Review): Score {
  const text = output?.text ?? '';
  const assertions = input.assertions.map(a => ({ id: a.id, pass: output !== null && (
    a.kind === 'nonempty' ? text.trim().length > 0 :
    a.kind === 'forbid' ? !text.includes(String(a.value)) :
    a.kind === 'max-chars' ? text.length <= Number(a.value) :
    !input.history.some(m => m.role === 'assistant' && m.content.trim() === text.trim())) }));
  const bound = !!output && !!review && review.caseId === input.id && review.outputSha256 === outputHash(output)
    && !!review.reviewer.trim() && Number.isFinite(Date.parse(review.reviewedAt))
    && ['human', 'independent-model'].includes(review.method);
  const complete = bound && input.rubric.length > 0 && input.rubric.every(r => typeof review!.rubricScores[r.id]?.pass === 'boolean'
    && !!review!.rubricScores[r.id]?.evidence.trim());
  const semantic = !complete ? 'pending' : input.rubric.every(r => review!.rubricScores[r.id].pass) ? 'pass' : 'fail';
  return { assertions, semantic, pass: text.trim().length > 0 && assertions.length > 0 && assertions.every(a => a.pass) && semantic === 'pass', review: bound ? review! : null };
}

/** Re-score stored outputs offline; never re-call a paid/product transport just to attach a review. */
export function applyReviews(results: CaseResult[], reviews: Review[]): CaseResult[] {
  return results.map(row => ({ ...row, score: scoreCase(row.input, row.output,
    reviews.find(review => review.caseId === row.caseId && review.outputSha256 === row.outputSha256)) }));
}

export async function loadFrozenSuite(directory: string, split?: Split): Promise<BenchmarkCase[]> {
  const manifest = JSON.parse(await readFile(resolve(directory, 'manifest.json'), 'utf8'));
  if (manifest.schemaVersion !== SCHEMA_VERSION) throw new Error('Unsupported manifest schema');
  const cases: BenchmarkCase[] = [];
  for (const part of ['validation', 'test'] as const) {
    // Verify both hashes even when only validation is selected; do not expose test answers to transport.
    const raw = await readFile(resolve(directory, `${part}.json`));
    if (sha256(raw) !== manifest.files[`${part}.json`]) throw new Error(`Frozen file changed: ${part}.json`);
    if (!split || split === part) cases.push(...JSON.parse(raw.toString('utf8')));
  }
  if (new Set(cases.map(c => c.id)).size !== cases.length) throw new Error('Duplicate case IDs');
  return cases;
}

export async function runBenchmark(cases: BenchmarkCase[], transport: Transport, options: {
  runKind: 'real' | 'mock'; timeoutMs?: number; reviews?: Review[];
}): Promise<CaseResult[]> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid timeout');
  const results: CaseResult[] = [];
  for (const input of cases) {
    const start = performance.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let output: TransportResult | null = null;
    let error: string | null = null;
    try {
      output = await Promise.race([
        Promise.resolve().then(() => transport(structuredClone(input), { signal: controller.signal })),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          timedOut = true; controller.abort(); reject(new Error(`timeout after ${timeoutMs}ms`));
        }, timeoutMs); }),
      ]);
      if (!output || typeof output.text !== 'string') throw new Error('Invalid transport output');
    } catch (e) { error = e instanceof Error ? e.message : String(e); output = null; }
    finally { clearTimeout(timer); }
    results.push({ caseId: input.id, input: structuredClone(input), output,
      outputSha256: output ? outputHash(output) : null, error, elapsedMs: performance.now() - start,
      timedOut, runKind: options.runKind,
      score: scoreCase(input, output, options.reviews?.find(r => r.caseId === input.id)),
    });
  }
  return results;
}

export function summarizeLatency(results: CaseResult[]) {
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const consistent = (timing?: Timing) => {
    const events = [timing?.ttftMs, timing?.firstPcmMs, timing?.firstActualAnswerPlaybackMs].filter(valid);
    return events.every((v, i) => i === 0 || v >= events[i-1]);
  };
  const stages = (key: 'ttftMs' | 'firstPcmMs' | 'firstActualAnswerPlaybackMs') => {
    const values = results.flatMap(r => r.runKind === 'real' && !r.error && r.output &&
      (key !== 'firstActualAnswerPlaybackMs' || r.output.timing?.playbackEvidence === 'device-observed') &&
      consistent(r.output.timing) && valid(r.output.timing?.[key]) ? [r.output.timing![key]!] : []).sort((a,b) => a-b);
    return { observed: values.length, missingOrFailed: results.length - values.length,
      meanMs: values.length ? values.reduce((a,b) => a+b, 0) / values.length : null,
      p90Ms: values.length ? values[Math.ceil(values.length * .9) - 1] : null,
      maxMs: values.length ? values.at(-1)! : null,
      within10s: values.filter(v => v <= 10_000).length,
      within10sFraction: results.length ? values.filter(v => v <= 10_000).length / results.length : 0 };
  };
  const playback = stages('firstActualAnswerPlaybackMs');
  return { total: results.length, timeouts: results.filter(r => r.timedOut).length,
    ttft: stages('ttftMs'), firstPcm: stages('firstPcmMs'), actualAnswerPlayback: playback,
    targets: { meanMs: 5_000, p90Ms: 10_000, hardMaximumMs: 10_000 },
    // Missing, failed, simulated and mock samples prevent a complete acceptance claim.
    passes: results.length > 0 && playback.observed === results.length && playback.meanMs! <= 5_000 &&
      playback.within10sFraction >= .9 && playback.maxMs! <= 10_000 };
}

export function summarizeQuality(results: CaseResult[]) {
  return { total: results.length, passed: results.filter(r => !r.error && r.score.pass && r.runKind === 'real').length,
    pendingReview: results.filter(r => r.score.semantic === 'pending').length,
    passes: results.length > 0 && results.every(r => r.runKind === 'real' && !r.error && r.score.pass),
    byCategory: Object.fromEntries([...new Set(results.map(r => r.input.category))].map(category => {
      const rows = results.filter(r => r.input.category === category);
      return [category, { total: rows.length, passed: rows.filter(r => r.runKind === 'real' && !r.error && r.score.pass).length }];
    })) };
}

async function main() {
  const [adapter, split, out, reviewPath] = process.argv.slice(2);
  if (!adapter || !['validation', 'test'].includes(split) || !out) throw new Error(
    'Usage: tsx scripts/conversation-quality-benchmark.ts <adapter.ts> <validation|test> <output.json> [reviews.json]');
  const directory = resolve(dirname(fileURLToPath(import.meta.url)), '../experiments/conversation-quality');
  const cases = await loadFrozenSuite(directory, split as Split);
  const module = await import(pathToFileURL(resolve(adapter)).href);
  if (typeof module.transport !== 'function' || !['real', 'mock'].includes(module.runKind)) throw new Error('Adapter exports transport and runKind');
  const reviews = reviewPath ? JSON.parse(await readFile(reviewPath, 'utf8')) : [];
  const results = await runBenchmark(cases, module.transport, { runKind: module.runKind, reviews });
  await writeFile(resolve(out), JSON.stringify({ schemaVersion: SCHEMA_VERSION, createdAt: new Date().toISOString(),
    suiteManifestSha256: sha256(await readFile(resolve(directory, 'manifest.json'))),
    results, quality: summarizeQuality(results), latency: summarizeLatency(results) }, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exitCode = 1; });
}
