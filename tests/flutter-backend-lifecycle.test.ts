import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
const require = createRequire(import.meta.url);
const fs = require('node:fs');
describe('Flutter backend single writer', () => {
  it('retries a transient claim publication failure before checking a live legacy runtime', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-legacy-retry-'));
    const runtime = JSON.stringify({pid:88, startedAt:new Date(10000).toISOString()});
    const rename = fs.renameSync;
    let attempts = 0;
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (++attempts === 1) throw Object.assign(new Error('injected rename denial'), {code:'EPERM'});
      return rename(from, to);
    });
    try {
      writeFileSync(join(directory, 'runtime.json'), runtime);
      expect(() => acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>9000})).toThrow(expect.objectContaining({code:'WRITER_BUSY'}));
      expect(attempts).toBe(2);
      expect(readdirSync(directory)).toEqual(['runtime.json']);
      expect(readFileSync(join(directory, 'runtime.json'), 'utf8')).toBe(runtime);
    } finally { fault.mockRestore(); rmSync(directory, {recursive:true,force:true}); }
  });
  it.each(['EPERM', 'EBUSY', 'EACCES'])('publishes a complete claim after transient %s with no owner', (code) => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-retry-'));
    const rename = fs.renameSync;
    let attempts = 0;
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      expect(readdirSync(String(from))).toEqual(['123-new.json']);
      expect(JSON.parse(readFileSync(join(String(from), '123-new.json'), 'utf8')).instanceToken).toBe('new');
      if (++attempts === 1) throw Object.assign(new Error('injected transient'), {code});
      return rename(from, to);
    });
    try {
      const lease = acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>null});
      expect(attempts).toBe(2);
      expect(JSON.parse(readFileSync(join(directory, 'flutter-backend.lock'), 'utf8')).instanceToken).toBe('new');
      lease.release();
      expect(readdirSync(directory)).toEqual([]);
    } finally { fault.mockRestore(); rmSync(directory, {recursive:true,force:true}); }
  });
  it('keeps a competing claim intact when it appears during publication failure', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-competing-'));
    const claim = join(directory, 'flutter-backend.lock.claim');
    const other = JSON.stringify({pid:456, instanceToken:'other'});
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      mkdirSync(claim);
      writeFileSync(join(claim, '456-other.json'), other);
      throw Object.assign(new Error('injected competing publication'), {code:'EPERM'});
    });
    try {
      expect(() => acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>undefined})).toThrow(expect.objectContaining({code:'WRITER_BUSY'}));
      expect(fault).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(claim, '456-other.json'), 'utf8')).toBe(other);
      expect(readdirSync(directory)).toEqual(['flutter-backend.lock.claim']);
    } finally { fault.mockRestore(); rmSync(directory, {recursive:true,force:true}); }
  });
  it('bounds persistent publication failures and preserves their original error', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-persistent-'));
    const error = Object.assign(new Error('persistent rename denial'), {code:'EPERM'});
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw error; });
    try {
      writeFileSync(join(directory, 'untouched.txt'), 'keep');
      const started = performance.now();
      let caught;
      try { acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>null}); } catch (failure) { caught = failure; }
      expect(caught).toBe(error);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(fault.mock.calls.length).toBeGreaterThan(1);
      expect(fault.mock.calls.length).toBeLessThanOrEqual(5);
      expect(existsSync(join(directory, 'flutter-backend.lock'))).toBe(false);
      expect(readdirSync(directory)).toEqual(['untouched.txt']);
      expect(readFileSync(join(directory, 'untouched.txt'), 'utf8')).toBe('keep');
    } finally { fault.mockRestore(); rmSync(directory, {recursive:true,force:true}); }
  });
  it.each([false, true])('uses the same bounded publication after dead-owner recovery (persistent=%s)', (persistent) => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-dead-retry-'));
    const claim = join(directory, 'flutter-backend.lock.claim');
    mkdirSync(claim);
    writeFileSync(join(claim, '9-dead.json'), JSON.stringify({pid:9, instanceToken:'dead'}));
    const oldLock = JSON.stringify({pid:9, instanceToken:'dead'});
    writeFileSync(join(directory, 'flutter-backend.lock'), oldLock);
    const rename = fs.renameSync;
    const error = Object.assign(new Error('post-recovery rename denial'), {code:'EACCES'});
    let absentAttempts = 0;
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!existsSync(claim) && (++absentAttempts === 1 || persistent)) throw error;
      return rename(from, to);
    });
    try {
      if (persistent) {
        let caught;
        try { acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>null}); } catch (failure) { caught = failure; }
        expect(caught).toBe(error);
        expect(absentAttempts).toBeGreaterThan(1);
        expect(absentAttempts).toBeLessThanOrEqual(5);
        expect(readdirSync(directory)).toEqual(['flutter-backend.lock']);
        expect(readFileSync(join(directory, 'flutter-backend.lock'), 'utf8')).toBe(oldLock);
      } else {
        const lease = acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>null});
        expect(absentAttempts).toBe(2);
        lease.release();
        expect(readdirSync(directory)).toEqual([]);
      }
    } finally { fault.mockRestore(); rmSync(directory, {recursive:true,force:true}); }
  });
  it('does not retry a nontransient publication error', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-nontransient-'));
    const error = Object.assign(new Error('invalid rename'), {code:'EINVAL'});
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw error; });
    try {
      expect(() => acquireWriterLease({userData:directory, pid:123, instanceToken:'new', processStart:()=>null})).toThrow(error);
      expect(fault).toHaveBeenCalledTimes(1);
      expect(readdirSync(directory)).toEqual([]);
    } finally { fault.mockRestore(); rmSync(directory, {recursive:true,force:true}); }
  });
  it('recovers an empty claim left by an interrupted older startup', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-empty-lease-'));
    try {
      mkdirSync(join(directory, 'flutter-backend.lock.claim'));
      const lease = acquireWriterLease({userData:directory, instanceToken:'new', processStart:()=>null});
      expect(JSON.parse(readFileSync(join(directory, 'flutter-backend.lock'), 'utf8')).instanceToken).toBe('new');
      lease.release();
    } finally { rmSync(directory, {recursive:true,force:true}); }
  });
  it('binds directly to port zero and uses only lightweight connection readiness', () => {
    const source = readFileSync(new URL('../scripts/flutter-backend.cjs', import.meta.url), 'utf8');
    expect(source).not.toContain('reserveLoopbackPort');
    expect(source).toContain('await backendListening');
    expect(source).toContain('/api/connection');
    expect(source).not.toContain('/api/health');
  });
  it('keeps ownership exclusive, recovers dead owners, and never removes another owner', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-lease-'));
    const options = { userData: directory, pid: 123, instanceToken: 'first', processStartedAt: 100, processStart: () => 100 };
    try {
      const first = acquireWriterLease(options);
      expect(() => acquireWriterLease({ ...options, instanceToken: 'second' })).toThrow(/使用/);
      first.release();
      mkdirSync(join(directory, 'flutter-backend.lock.claim'));
      writeFileSync(join(directory, 'flutter-backend.lock.claim', '9-dead.json'), JSON.stringify({pid: 9, instanceToken: 'dead'}));
      writeFileSync(join(directory, 'flutter-backend.lock'), JSON.stringify({ pid: 9, instanceToken: 'dead' }));
      const recovered = acquireWriterLease({ ...options, processStart: () => null });
      expect(JSON.parse(readFileSync(join(directory, 'flutter-backend.lock'), 'utf8')).instanceToken).toBe('first');
      writeFileSync(join(directory, 'flutter-backend.lock'), JSON.stringify({ pid: 456, instanceToken: 'other' }));
      recovered.release();
      expect(JSON.parse(readFileSync(join(directory, 'flutter-backend.lock'), 'utf8')).instanceToken).toBe('other');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('protects legacy runtime owners even when there is no Flutter lock', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-legacy-'));
    try {
      writeFileSync(join(directory, 'runtime.json'), JSON.stringify({pid: 88, startedAt: new Date(10000).toISOString()}));
      expect(() => acquireWriterLease({userData: directory, pid: 123, instanceToken: 'new', processStart: () => 9000})).toThrow(/使用/);
      const recovered = acquireWriterLease({userData: directory, pid: 123, instanceToken: 'new', processStart: () => 20000});
      recovered.release();
    } finally { rmSync(directory, {recursive: true, force: true}); }
  });
  it('does not guess that a malformed runtime belongs to a stopped process', () => {
    const { acquireWriterLease } = require('../desktop/backend-writer-lease.cjs');
    const directory = mkdtempSync(join(tmpdir(), 'sumoer-unknown-'));
    try {
      writeFileSync(join(directory, 'runtime.json'), '{broken');
      expect(() => acquireWriterLease({userData: directory, pid: 123, instanceToken: 'new', processStart: () => null})).toThrow(/使用/);
    } finally { rmSync(directory, {recursive: true, force: true}); }
  });
  it('protects live old runtimes and distinguishes reused PIDs using process start identity', () => {
    const { ownerIsLive } = require('../desktop/backend-writer-lease.cjs');
    expect(ownerIsLive({ pid: 9, startedAt: new Date(10000).toISOString() }, () => 9000)).toBe(true);
    expect(ownerIsLive({ pid: 9, startedAt: new Date(10000).toISOString() }, () => 20000)).toBe(false);
    expect(ownerIsLive({ pid: 9, processStartedAt: 9000 }, () => 20000)).toBe(false);
    expect(ownerIsLive({ pid: 9 }, () => undefined)).toBe(true);
  });
});
