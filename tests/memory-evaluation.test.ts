import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hashDataset, validateDatasets, evaluateDataset, type Dataset, type Manifest } from '../scripts/memory-evaluation.js';

// Entirely synthetic fixtures. Historical/private examples are supplied outside Git.
const dataset = (split: Dataset['split'] = 'development'): Dataset => ({schemaVersion: 1, split, cases: [
  {id: `${split}-admit`, groupId: `${split}-preference`, task: 'admission', input: {memory: '用户喜欢红茶。', evidence: ['我喜欢红茶。']}, expected: {allow: true, retention: 'durable'}},
  {id: `${split}-question`, groupId: `${split}-question`, task: 'admission', input: {memory: '用户询问什么是红茶。', evidence: ['什么是红茶？']}, expected: {allow: false}},
  {id: `${split}-equal`, groupId: `${split}-school`, task: 'equivalence', input: {a: {memory: '用户在海岸大学就读。'}, b: {memory: '用户的大学是海岸大学。'}}, expected: {same: true}},
  {id: `${split}-different`, groupId: `${split}-school`, task: 'equivalence', input: {a: {memory: '用户在海岸大学就读。'}, b: {memory: '用户不在海岸大学就读。'}}, expected: {same: false}},
  {id: `${split}-compile`, groupId: `${split}-compile`, task: 'compilation', input: {raw: JSON.stringify({claims: [{memory: '用户在海岸大学学习。', kind: 'fact', evidence: ['我在海岸大学学习。'], semantics: {subject: 'user', world: 'real', category: 'stable_fact', priority: 'P2', lifecycle: 'durable'}}], dispositions: [], questions: []}), turns: [{id: 1, role: 'user', content: '我在海岸大学学习。'}]}, expected: {valid: true}},
  {id: `${split}-reject`, groupId: `${split}-compile`, task: 'compilation', input: {raw: '{invalid', turns: []}, expected: {valid: false}},
]});
const bundle = () => {
  const inputs = (['development', 'validation', 'test'] as const).map(split => {
    const d = dataset(split);
    return {dataset: d, sha256: hashDataset(JSON.stringify(d))};
  });
  const manifest: Manifest = {schemaVersion: 1, datasets: inputs.map(({dataset: d, sha256}) => ({split: d.split, sha256, count: d.cases.length, groupIds: [...new Set(d.cases.map(c => c.groupId))]}))};
  return {inputs, manifest};
};

describe('frozen memory evaluation inputs', () => {
  it('hashes exact bytes, including whitespace, rather than parsed objects', () => {
    expect(hashDataset('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashDataset(Buffer.from('abc'))).toBe(hashDataset('abc'));
    expect(hashDataset('{"a":1}')).not.toBe(hashDataset('{ "a": 1 }'));
  });
  it('accepts disjoint splits and repeated groups within a split', () => {
    const {inputs, manifest} = bundle();
    expect(() => validateDatasets(inputs, manifest)).not.toThrow();
  });
  it.each(['hash', 'count', 'duplicate-id', 'overlap', 'groups', 'empty', 'missing-split', 'unknown-task', 'bad-expected', 'duplicate-split'])('rejects invalid frozen bundle: %s', fault => {
    const {inputs, manifest} = bundle();
    if (fault === 'hash') inputs[0].sha256 = '0'.repeat(64);
    if (fault === 'count') manifest.datasets[0].count++;
    if (fault === 'duplicate-id') inputs[1].dataset.cases[0].id = inputs[0].dataset.cases[0].id;
    if (fault === 'overlap') inputs[1].dataset.cases[0].groupId = inputs[0].dataset.cases[0].groupId;
    if (fault === 'groups') manifest.datasets[0].groupIds.push('nonexistent');
    if (fault === 'empty') inputs[0].dataset.cases = [];
    if (fault === 'missing-split') inputs.pop();
    if (fault === 'unknown-task') (inputs[0].dataset.cases[0] as any).task = 'unknown';
    if (fault === 'bad-expected') inputs[0].dataset.cases[0].expected = {};
    if (fault === 'duplicate-split') inputs[1].dataset.split = 'development';
    expect(() => validateDatasets(inputs, manifest)).toThrow();
  });
});

describe('actual offline memory checks', () => {
  it('runs all three production paths and retains expected parser rejection evidence', () => {
    const report = evaluateDataset(dataset());
    expect(report).toMatchObject({scope: 'deterministic_memory_filters', passed: true, total: 6, matched: 6, mismatched: 0, errors: 0});
    expect(report.tasks).toEqual({admission: {total: 2, matched: 2, mismatched: 0, errors: 0}, equivalence: {total: 2, matched: 2, mismatched: 0, errors: 0}, compilation: {total: 2, matched: 2, mismatched: 0, errors: 0}});
    expect(report.results[5].actual).toMatchObject({valid: false, rejection: expect.any(String)});
  });
  it('a deliberately always-positive evaluator fails the negative controls', () => {
    const report = evaluateDataset(dataset(), {evaluator: c => c.task === 'admission' ? {allow: true, retention: 'durable'} : c.task === 'equivalence' ? {same: true} : {valid: true}});
    expect(report).toMatchObject({passed: false, total: 6, matched: 3, mismatched: 3, errors: 0});
  });
  it('exceptions are errors, never silently converted into correct negative answers', () => {
    const report = evaluateDataset(dataset(), {evaluator: () => {throw new Error('controlled evaluator failure');}});
    expect(report).toMatchObject({passed: false, matched: 0, mismatched: 0, errors: 6});
    expect(report.results.every(r => r.error?.includes('controlled evaluator failure'))).toBe(true);
  });
  it('missing evaluator fields cannot satisfy a negative expected label', () => {
    const report = evaluateDataset(dataset(), {evaluator: () => ({})});
    expect(report).toMatchObject({passed: false, matched: 0, mismatched: 6});
  });
});

const tempPaths: string[] = [];
afterEach(() => tempPaths.splice(0).forEach(path => rmSync(path, {recursive: true, force: true})));
it('CLI validates unselected splits before writing, and never overwrites an input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sumoer-evaluation-')); tempPaths.push(dir);
  const {inputs, manifest} = bundle();
  const paths = inputs.map(({dataset: d}) => {const path = join(dir, `${d.split}.json`); writeFileSync(path, JSON.stringify(d)); return path;});
  const manifestPath = join(dir, 'manifest.json'); writeFileSync(manifestPath, JSON.stringify(manifest));
  const output = join(dir, 'report.json');
  const run = (out: string) => spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/memory-evaluation.ts'), '--manifest', manifestPath, '--split', 'validation', '--output', out, ...paths], {encoding: 'utf8', timeout: 30_000});
  const passed = run(output);
  expect(passed.stderr).toBe(''); expect(passed.status).toBe(0);
  expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({split: 'validation', passed: true, total: 6});
  const original = readFileSync(paths[0], 'utf8');
  expect(run(paths[0]).status).not.toBe(0);
  expect(readFileSync(paths[0], 'utf8')).toBe(original);
  writeFileSync(paths[2], `${readFileSync(paths[2], 'utf8')} `);
  const rejected = run(join(dir, 'must-not-exist.json'));
  expect(rejected.status).not.toBe(0); expect(rejected.stderr).toMatch(/hash/i);
});
