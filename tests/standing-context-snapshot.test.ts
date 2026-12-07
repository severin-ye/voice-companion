import { expect, it, vi } from 'vitest';
import { SumoerMemory } from '../server/memory.js';
import { LEDGER_KEY, deriveRecord } from '../server/memory/evidence.js';

it('uses one current snapshot per standing context and observes later ledger changes', () => {
  const states = new Map<string, string>();
  const store = { getState: (key: string) => states.get(key), setState: vi.fn(),
    readMemoryLedgerSnapshot: vi.fn(() => ({ value: states.get(LEDGER_KEY), revision: 0 })) };
  const service = new SumoerMemory(store as any, 'unused-seed.txt', {}, { memory: undefined });
  store.readMemoryLedgerSnapshot.mockClear();
  const baseline = service.getStandingContext();
  expect(store.readMemoryLedgerSnapshot).toHaveBeenCalledOnce();
  const text = '角色的生日是2015年10月30日。';
  const record = deriveRecord('birthday', text, 'fact', { subject: 'story_character', world: 'fictional', category: 'story',
    status: 'current', evidenceStatus: 'direct', sources: [{ turnId: 91, role: 'user', quote: text, original: text, sourceVersion: 1 }] });
  states.set(LEDGER_KEY, JSON.stringify({ schemaVersion: 2, records: { birthday: record }, versions: {}, migratedIds: [] }));
  store.readMemoryLedgerSnapshot.mockClear();
  const current = service.getStandingContext();
  expect(store.readMemoryLedgerSnapshot).toHaveBeenCalledOnce();
  expect(current.relationship).toContain('非色情');
  expect(current).not.toEqual(baseline);
  states.delete(LEDGER_KEY); store.readMemoryLedgerSnapshot.mockClear();
  expect(service.getStandingContext()).toEqual(baseline);
  expect(store.readMemoryLedgerSnapshot).toHaveBeenCalledOnce();
  expect(store.setState).not.toHaveBeenCalled();
});
