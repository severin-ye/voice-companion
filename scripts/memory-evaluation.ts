/**
 * Offline deterministic-filter evaluation; never invokes an LLM or opens a store.
 * CLI: tsx scripts/memory-evaluation.ts --manifest private/manifest.json
 *      --split validation --output private/report.json dev.json validation.json test.json
 * All three splits are checked before evaluating the selected split. Outputs are
 * created exclusively; existing files (including input aliases) cannot be replaced.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessMemoryAdmission } from '../server/memory/admission.js';
import { sameMemoryProposition } from '../server/memory/proposition.js';
import { parseSourceCompilation } from '../server/memory/source-compiler.js';

export type EvaluationTask = 'admission' | 'equivalence' | 'compilation';
export type EvaluationSplit = 'development' | 'validation' | 'test';
export type EvaluationCase = {id: string; groupId: string; task: EvaluationTask; input: any; expected: any};
export type Dataset = {schemaVersion: 1; split: EvaluationSplit; cases: EvaluationCase[]};
export type Manifest = {schemaVersion: 1; datasets: Array<{split: EvaluationSplit; sha256: string; count: number; groupIds: string[]}>};
/** sha256 must be computed from the exact bytes parsed into dataset, not reserialized JSON. */
export type DatasetInput = {dataset: Dataset; sha256: string};
export type EvaluationCounts = {total: number; matched: number; mismatched: number; errors: number};
export type EvaluationResult = {id: string; groupId: string; task: EvaluationTask; expected: unknown; actual?: unknown; passed: boolean; error?: string};
export type EvaluationReport = EvaluationCounts & {
  schemaVersion: 1; split: EvaluationSplit; scope: 'deterministic_memory_filters';
  limitation: string; passed: boolean; tasks: Record<EvaluationTask, EvaluationCounts>; results: EvaluationResult[];
};
export type EvaluationOptions = {evaluator?: (testCase: EvaluationCase) => unknown};
const splits: EvaluationSplit[] = ['development', 'validation', 'test'];
const tasks: EvaluationTask[] = ['admission', 'equivalence', 'compilation'];
const record = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** SHA-256 of exact UTF-8 text or bytes; JSON whitespace and line endings matter. */
export function hashDataset(raw: string | Uint8Array): string {
  return createHash('sha256').update(raw).digest('hex');
}

function validateDataset(dataset: Dataset): void {
  requireCondition(record(dataset) && dataset.schemaVersion === 1 && splits.includes(dataset.split), 'Invalid dataset schemaVersion or split');
  requireCondition(Array.isArray(dataset.cases) && dataset.cases.length > 0, 'Dataset cases must not be empty');
  const ids = new Set<string>();
  for (const c of dataset.cases) {
    requireCondition(record(c) && nonempty(c.id) && nonempty(c.groupId) && tasks.includes(c.task), 'Invalid case identity, group or task');
    requireCondition(!ids.has(c.id), `Duplicate case ID: ${c.id}`); ids.add(c.id);
    requireCondition(record(c.input) && record(c.expected), `Invalid input/expected: ${c.id}`);
    const expectedKeys = Object.keys(c.expected);
    if (c.task === 'admission') {
      requireCondition(typeof c.input.memory === 'string' && Array.isArray(c.input.evidence) && c.input.evidence.every((q: unknown) => typeof q === 'string'), `Invalid admission input: ${c.id}`);
      requireCondition(c.input.contextTurns === undefined || Array.isArray(c.input.contextTurns), `Invalid admission contextTurns: ${c.id}`);
      requireCondition(typeof c.expected.allow === 'boolean' && expectedKeys.every(k => ['allow', 'retention'].includes(k)), `Invalid admission expected: ${c.id}`);
      requireCondition(c.expected.retention === undefined || ['none', 'session', 'active', 'durable'].includes(c.expected.retention), `Invalid expected retention: ${c.id}`);
    } else if (c.task === 'equivalence') {
      requireCondition(record(c.input.a) && record(c.input.b) && typeof c.input.a.memory === 'string' && typeof c.input.b.memory === 'string', `Invalid equivalence input: ${c.id}`);
      requireCondition(typeof c.expected.same === 'boolean' && expectedKeys.length === 1, `Invalid equivalence expected: ${c.id}`);
    } else {
      requireCondition(typeof c.input.raw === 'string' && Array.isArray(c.input.turns) && (c.input.focus === undefined || typeof c.input.focus === 'string'), `Invalid compilation input: ${c.id}`);
      requireCondition(c.input.turns.every((t: unknown) => record(t) && ['user', 'assistant'].includes(t.role) && typeof t.content === 'string'), `Invalid compilation turns: ${c.id}`);
      requireCondition(typeof c.expected.valid === 'boolean' && expectedKeys.length === 1, `Invalid compilation expected: ${c.id}`);
    }
  }
}

/**
 * Validate a complete frozen three-split bundle. Callers must parse each dataset
 * and compute its sha256 from the same original bytes (the CLI does this).
 * Group IDs may repeat within a split, but never across splits. IDs are global.
 */
export function validateDatasets(inputs: DatasetInput[], manifest: Manifest): void {
  requireCondition(Array.isArray(inputs) && inputs.length === 3, 'All three nonempty dataset splits are required');
  requireCondition(record(manifest) && manifest.schemaVersion === 1 && Array.isArray(manifest.datasets) && manifest.datasets.length === 3, 'Invalid three-split manifest');
  const manifestSplits = new Set<string>();
  for (const entry of manifest.datasets) {
    requireCondition(record(entry) && splits.includes(entry.split) && !manifestSplits.has(entry.split), 'Invalid or duplicate manifest split');
    manifestSplits.add(entry.split);
    requireCondition(typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(entry.sha256), 'Invalid manifest sha256');
    requireCondition(Number.isSafeInteger(entry.count) && entry.count > 0 && Array.isArray(entry.groupIds) && entry.groupIds.every(nonempty) && new Set(entry.groupIds).size === entry.groupIds.length, 'Invalid manifest count or groups');
  }
  const seenSplits = new Set<string>(), ids = new Set<string>(), groupOwners = new Map<string, EvaluationSplit>();
  for (const input of inputs) {
    requireCondition(record(input), 'Invalid dataset bundle entry');
    const d = input.dataset;
    validateDataset(d);
    requireCondition(!seenSplits.has(d.split), `Duplicate dataset split: ${d.split}`); seenSplits.add(d.split);
    const entry = manifest.datasets.find(e => e.split === d.split);
    requireCondition(entry, `Missing manifest split: ${d.split}`);
    requireCondition(typeof input.sha256 === 'string' && input.sha256.toLowerCase() === entry.sha256.toLowerCase(), `Dataset hash mismatch: ${d.split}`);
    requireCondition(d.cases.length === entry.count, `Dataset count mismatch: ${d.split}`);
    const groups = new Set(d.cases.map(c => c.groupId));
    requireCondition(groups.size === entry.groupIds.length && entry.groupIds.every(g => groups.has(g)), `Dataset groups mismatch: ${d.split}`);
    for (const c of d.cases) {
      requireCondition(!ids.has(c.id), `Duplicate case ID across splits: ${c.id}`); ids.add(c.id);
      const owner = groupOwners.get(c.groupId);
      requireCondition(owner === undefined || owner === d.split, `Group overlap across splits: ${c.groupId}`);
      groupOwners.set(c.groupId, d.split);
    }
  }
}

const errorText = (error: unknown): string => error instanceof Error ? `${error.name}: ${error.message}` : String(error);
function evaluateActual(c: EvaluationCase): unknown {
  if (c.task === 'admission') return assessMemoryAdmission(c.input, c.input.contextTurns);
  if (c.task === 'equivalence') return {same: sameMemoryProposition(c.input.a, c.input.b)};
  // Parser rejection is this task's explicit negative result. Keep its reason
  // visible, while exceptions from an injected evaluator remain execution errors.
  try {
    parseSourceCompilation(c.input.raw, c.input.turns, [], c.input.focus);
    return {valid: true};
  } catch (error) {
    return {valid: false, rejection: errorText(error)};
  }
}

/** Pure in-memory evaluation. Injection supports measured negative controls. */
export function evaluateDataset(dataset: Dataset, options: EvaluationOptions = {}): EvaluationReport {
  validateDataset(dataset);
  const counts = (): EvaluationCounts => ({total: 0, matched: 0, mismatched: 0, errors: 0});
  const report: EvaluationReport = {
    schemaVersion: 1, split: dataset.split, scope: 'deterministic_memory_filters',
    limitation: 'Checks deterministic admission, bounded proposition equivalence and compilation validation only; does not measure LLM extraction, recall or real-world memory quality.',
    passed: false, ...counts(), tasks: {admission: counts(), equivalence: counts(), compilation: counts()}, results: [],
  };
  const evaluator = options.evaluator ?? evaluateActual;
  for (const c of dataset.cases) {
    const result: EvaluationResult = {id: c.id, groupId: c.groupId, task: c.task, expected: c.expected, passed: false};
    const task = report.tasks[c.task]; report.total++; task.total++;
    try {
      result.actual = evaluator(c);
      result.passed = record(result.actual) && Object.entries(c.expected).every(([key, value]) => result.actual && (result.actual as Record<string, unknown>)[key] === value);
      if (result.passed) {report.matched++; task.matched++;}
      else {report.mismatched++; task.mismatched++;}
    } catch (error) {
      result.error = errorText(error); report.errors++; task.errors++;
    }
    report.results.push(result);
  }
  report.passed = report.matched === report.total && report.errors === 0;
  return report;
}

function runCli(args: string[]): number {
  const values = new Map<string, string>(), paths: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.startsWith('--')) {
      requireCondition(['--manifest', '--split', '--output'].includes(arg) && !values.has(arg) && nonempty(args[index + 1]) && !args[index + 1].startsWith('--'), `Invalid CLI option: ${arg}`);
      values.set(arg, args[++index]);
    } else paths.push(arg);
  }
  const manifestPath = values.get('--manifest'), split = values.get('--split'), output = values.get('--output');
  requireCondition(manifestPath && split && splits.includes(split as EvaluationSplit) && output && paths.length === 3, 'Required: --manifest PATH --split development|validation|test --output PATH and all three dataset paths');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  const inputs = paths.map(path => {
    const raw = readFileSync(path);
    return {dataset: JSON.parse(raw.toString('utf8')) as Dataset, sha256: hashDataset(raw)};
  });
  validateDatasets(inputs, manifest);
  const report = evaluateDataset(inputs.find(i => i.dataset.split === split)!.dataset);
  // Exclusive creation also protects symlinks/hard links to inputs or other files.
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, {encoding: 'utf8', flag: 'wx', mode: 0o600});
  return report.passed ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {process.exitCode = runCli(process.argv.slice(2));}
  catch (error) {console.error(errorText(error)); process.exitCode = 2;}
}
