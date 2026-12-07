import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_OWNER_PROMPT, OwnerPromptStore } from '../server/owner-prompt.js';

const KEY = 'anonymous-test-owner-key-'.repeat(2);
const OTHER_KEY = 'anonymous-wrong-owner-key-'.repeat(2);
function fixture() {
  const values = new Map<string, string>();
  const adapter = {
    getState: (key: string) => values.get(key),
    setState: vi.fn((key: string, value: string) => { values.set(key, value); }),
  };
  return { values, adapter, store: new OwnerPromptStore(adapter), reopen: () => new OwnerPromptStore(adapter) };
}
const saved = (f: ReturnType<typeof fixture>) => f.values.get('sumoer.owner-prompt.v1');

describe('OwnerPromptStore', () => {
  it('reads defaults without writes and persists text, owner binding and lock across reopen', () => {
    const f = fixture();
    expect(f.store.read()).toMatchObject({ name: '年龄与亲密设定', text: DEFAULT_OWNER_PROMPT, locked: false, ownerConfigured: false });
    expect(f.reopen().read()).toEqual(f.store.read());
    expect(f.adapter.setState).not.toHaveBeenCalled();
    f.store.configureOwner(KEY);
    const edited = f.store.update({ text: '用户自己的资料', expectedRevision: f.store.read().revision });
    const locked = f.store.lock({ expectedRevision: edited.revision, ownerKey: KEY });
    expect(f.reopen().read()).toEqual(locked);
    expect(saved(f)).not.toContain(KEY);
    expect(f.adapter.setState.mock.calls.every(([key]) => key === 'sumoer.owner-prompt.v1')).toBe(true);
  });

  it('checks CAS across store instances and rejects stale revisions including ABA content', () => {
    const f = fixture(); const peer = f.reopen();
    const initial = f.store.update({ text: 'Synthetic A', expectedRevision: f.store.read().revision });
    const b = f.store.update({ text: 'B', expectedRevision: initial.revision });
    expect(() => peer.update({ text: 'stale', expectedRevision: initial.revision })).toThrow('owner_prompt_revision_conflict');
    const a = peer.update({ text: initial.text, expectedRevision: b.revision });
    expect(a.revision).not.toBe(initial.revision);
    expect(() => f.store.update({ text: 'stale again', expectedRevision: initial.revision })).toThrow('owner_prompt_revision_conflict');
    f.store.configureOwner(KEY);
    expect(() => f.store.lock({ ownerKey: KEY, expectedRevision: a.revision })).toThrow('owner_prompt_revision_conflict');
  });

  it('requires first-time owner binding and correct authorization for locking', () => {
    const f = fixture();
    expect(() => f.store.lock({ expectedRevision: f.store.read().revision, ownerKey: KEY })).toThrow('owner_prompt_unauthorized');
    for (const key of ['', 'short', ' '.repeat(32)]) expect(() => f.store.configureOwner(key)).toThrow('owner_prompt_owner_key_invalid');
    expect(saved(f)).toBeUndefined();
    f.store.configureOwner(KEY); const before = saved(f);
    expect(() => f.store.configureOwner(OTHER_KEY)).toThrow('owner_prompt_owner_already_configured');
    expect(() => f.store.lock({ expectedRevision: f.store.read().revision, ownerKey: OTHER_KEY })).toThrow('owner_prompt_unauthorized');
    expect(saved(f)).toBe(before);
  });

  it('rejects ordinary writes after lock, retains the lock on owner edits, and locks idempotently', () => {
    const f = fixture(); f.store.configureOwner(KEY);
    const locked = f.store.lock({ expectedRevision: f.store.read().revision, ownerKey: KEY });
    const before = saved(f);
    for (const ownerKey of [undefined, OTHER_KEY]) {
      expect(() => f.store.update({ text: '自动覆盖', expectedRevision: locked.revision, ownerKey })).toThrow('owner_prompt_unauthorized');
      expect(saved(f)).toBe(before);
    }
    expect(f.store.lock({ expectedRevision: locked.revision, ownerKey: KEY })).toEqual(locked);
    expect(saved(f)).toBe(before);
    const edited = f.reopen().update({ text: '用户手改', expectedRevision: locked.revision, ownerKey: KEY });
    expect(edited).toMatchObject({ text: '用户手改', locked: true, lockedAt: locked.lockedAt });
    expect(() => f.store.lock({ expectedRevision: locked.revision, ownerKey: KEY })).toThrow('owner_prompt_revision_conflict');
  });

  it('validates nonempty text and the UTF-8 byte limit without losing prior content', () => {
    const f = fixture();
    f.store.update({ text: '原文', expectedRevision: f.store.read().revision });
    for (const text of ['', ' \n', '汉'.repeat(10923), 'x'.repeat(32769)]) {
      const before = saved(f);
      expect(() => f.store.update({ text, expectedRevision: f.store.read().revision })).toThrow('owner_prompt_text_invalid');
      expect(saved(f)).toBe(before);
    }
    expect(f.store.update({ text: 'x'.repeat(32768), expectedRevision: f.store.read().revision }).text).toHaveLength(32768);
  });

  it('fails closed on corrupt JSON or metadata, including corruption after construction', () => {
    const f = fixture(); f.store.configureOwner(KEY);
    const good = JSON.parse(saved(f)!);
    const bad = ['broken', '{}', 'null', JSON.stringify({ ...good, ownerHash: 'damaged' }),
      JSON.stringify({ ...good, ownerHash: null }), JSON.stringify({ ...good, locked: true }),
      JSON.stringify({ ...good, updatedAt: 'yesterday' }), JSON.stringify({ ...good, changeId: '' }),
      JSON.stringify({ ...good, lockedAt: new Date().toISOString() }), JSON.stringify({ ...good, version: 2 })];
    for (const raw of bad) {
      f.values.set('sumoer.owner-prompt.v1', raw); f.adapter.setState.mockClear();
      expect(() => f.reopen()).toThrow('owner_prompt_state_invalid');
      expect(() => f.store.read()).toThrow('owner_prompt_state_invalid');
      expect(() => f.store.configureOwner(KEY)).toThrow('owner_prompt_state_invalid');
      expect(() => f.store.update({ text: '覆盖', expectedRevision: 'x' })).toThrow('owner_prompt_state_invalid');
      expect(saved(f)).toBe(raw); expect(f.adapter.setState).not.toHaveBeenCalled();
    }
  });

  it('does not expose owner secrets in snapshots or errors, including adapter failures', () => {
    const f = fixture(); f.store.configureOwner(KEY);
    const serialized = JSON.stringify(f.store.read());
    expect(serialized).not.toContain(KEY); expect(serialized).not.toContain('ownerHash');
    expect(serialized).not.toContain(JSON.parse(saved(f)!).ownerHash);
    expect(() => f.store.lock({ expectedRevision: f.store.read().revision, ownerKey: OTHER_KEY })).toThrow(/^owner_prompt_unauthorized$/);
    const before = saved(f);
    f.adapter.setState.mockImplementationOnce(() => { throw new Error(KEY); });
    expect(() => f.store.update({ text: '新文', expectedRevision: f.store.read().revision })).toThrow(/^owner_prompt_state_unavailable$/);
    expect(saved(f)).toBe(before);
    expect(() => new OwnerPromptStore({ getState() { throw new Error(KEY); }, setState() {} })).toThrow(/^owner_prompt_state_unavailable$/);
  });
});


describe('manual settings actions without a second password',()=>{
 it('locks without owner setup and preserves that lock across manual edits and reopen',()=>{
  const f=fixture();const initial=f.store.read();
  const locked=f.store.lockManual({expectedRevision:initial.revision,manualConfirmed:true});
  expect(locked.locked).toBe(true);expect(locked.ownerConfigured).toBe(false);
  expect(()=>f.store.update({text:'automatic',expectedRevision:locked.revision})).toThrow('owner_prompt_unauthorized');
  const edited=f.store.updateManual({text:'用户手动编辑',expectedRevision:locked.revision,manualConfirmed:true});
  expect(edited).toMatchObject({text:'用户手动编辑',locked:true,lockedAt:locked.lockedAt});
  expect(f.reopen().read()).toEqual(edited);
 });
 it('keeps prior owner hash, text and lock metadata; rejects stale or unconfirmed actions',()=>{
  const f=fixture();f.store.configureOwner(KEY);const initial=f.store.read();const hashBefore=JSON.parse(saved(f)!).ownerHash;
  expect(()=>f.store.lockManual({expectedRevision:initial.revision,manualConfirmed:false})).toThrow('owner_prompt_manual_confirmation_required');
  const locked=f.store.lockManual({expectedRevision:initial.revision,manualConfirmed:true});
  expect(locked.text).toBe(initial.text);expect(JSON.parse(saved(f)!).ownerHash).toBe(hashBefore);
  const before=saved(f);
  expect(()=>f.store.updateManual({text:'stale',expectedRevision:initial.revision,manualConfirmed:true})).toThrow('owner_prompt_revision_conflict');
  expect(()=>f.store.updateManual({text:' ',expectedRevision:locked.revision,manualConfirmed:true})).toThrow('owner_prompt_text_invalid');
  expect(()=>f.store.updateManual({text:'automatic',expectedRevision:locked.revision,manualConfirmed:false})).toThrow('owner_prompt_manual_confirmation_required');
  expect(saved(f)).toBe(before);
  expect(f.store.lockManual({expectedRevision:locked.revision,manualConfirmed:true})).toEqual(locked);
 });
});
