import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

export const DEFAULT_OWNER_PROMPT = '';

const STATE_KEY = 'sumoer.owner-prompt.v1';
const NAME = '年龄与亲密设定';
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const INITIAL_TIME = '1970-01-01T00:00:00.000Z';
type State = {
  version: 1; text: string; locked: boolean; updatedAt: string; changeId: string;
  ownerHash?: string; lockedAt?: string;
};
export type OwnerPromptSnapshot = {
  name: string; text: string; revision: string; locked: boolean;
  ownerConfigured: boolean; updatedAt: string; lockedAt?: string;
};
export type OwnerPromptStateStore = {
  getState(key: string): string | undefined;
  setState(key: string, value: string): void;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fail = (code: string): never => { throw new Error(`owner_prompt_${code}`); };
const validText = (text: unknown): text is string => typeof text === 'string'
  && text.trim().length > 0 && Buffer.byteLength(text, 'utf8') <= 32 * 1024;
const validDate = (value: unknown): value is string => typeof value === 'string'
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const revision = (state: State) => hash(JSON.stringify([
  state.text, state.locked, state.updatedAt, state.changeId, state.ownerHash ?? null, state.lockedAt ?? null,
]));

/**
 * Protects writes through this synchronous API, not direct DB edits by an OS administrator.
 * The injected get/set pair must be synchronous and serialized in one process; it cannot
 * provide a cross-process atomic compare-and-swap without a transactional storage adapter.
 */
export class OwnerPromptStore {
  constructor(private readonly store: OwnerPromptStateStore) { this.load(); }

  private load(): State {
    let raw: string | undefined;
    try { raw = this.store.getState(STATE_KEY); } catch { return fail('state_unavailable'); }
    if (raw === undefined) return {
      version: 1, text: DEFAULT_OWNER_PROMPT, locked: false, updatedAt: INITIAL_TIME, changeId: 'initial',
    };
    try {
      const state = JSON.parse(raw) as State;
      if (!state || typeof state !== 'object' || Array.isArray(state)
        || Object.keys(state).some((key) => !['version', 'text', 'locked', 'updatedAt', 'changeId', 'ownerHash', 'lockedAt'].includes(key))
        || state.version !== 1 || (state.text !== '' && !validText(state.text)) || typeof state.locked !== 'boolean'
        || !validDate(state.updatedAt) || typeof state.changeId !== 'string' || !UUID.test(state.changeId)
        || (state.ownerHash !== undefined && (typeof state.ownerHash !== 'string' || !HASH.test(state.ownerHash)))
        || (state.lockedAt !== undefined && !validDate(state.lockedAt))
        || (state.locked && !state.lockedAt)
        || (!state.locked && state.lockedAt !== undefined)) return fail('state_invalid');
      return state;
    } catch { return fail('state_invalid'); }
  }

  private snapshot(state: State): OwnerPromptSnapshot {
    return {
      name: NAME, text: state.text, revision: revision(state), locked: state.locked,
      ownerConfigured: state.ownerHash !== undefined, updatedAt: state.updatedAt,
      ...(state.lockedAt === undefined ? {} : { lockedAt: state.lockedAt }),
    };
  }

  private commit(state: State): OwnerPromptSnapshot {
    const next: State = { ...state, updatedAt: new Date().toISOString(), changeId: randomUUID() };
    try { this.store.setState(STATE_KEY, JSON.stringify(next)); } catch { return fail('state_unavailable'); }
    return this.snapshot(next);
  }

  private checkRevision(state: State, expected: string): void {
    if (typeof expected !== 'string' || expected !== revision(state)) fail('revision_conflict');
  }

  private authorize(state: State, key: unknown): void {
    if (!state.ownerHash || typeof key !== 'string' || key.length < 32
      || !timingSafeEqual(Buffer.from(state.ownerHash, 'hex'), Buffer.from(hash(key), 'hex'))) fail('unauthorized');
  }

  read(): OwnerPromptSnapshot { return this.snapshot(this.load()); }

  configureOwner(key: string): OwnerPromptSnapshot {
    const state = this.load();
    if (state.ownerHash !== undefined) return fail('owner_already_configured');
    if (typeof key !== 'string' || key.length < 32 || key.trim().length === 0) return fail('owner_key_invalid');
    return this.commit({ ...state, ownerHash: hash(key) });
  }

  update(input: { text: string; expectedRevision: string; ownerKey?: string }): OwnerPromptSnapshot {
    const state = this.load();
    this.checkRevision(state, input.expectedRevision);
    if (state.locked || input.ownerKey !== undefined) this.authorize(state, input.ownerKey);
    if (!validText(input.text)) return fail('text_invalid');
    return this.commit({ ...state, text: input.text });
  }

  // These methods are for explicit settings-page actions behind normal service
  // authentication. They are not exposed as chat tools and do not unlock state.
  // manualConfirmed is an intent marker, not a separate human identity proof.
  updateManual(input: { text: string; expectedRevision: string; manualConfirmed: boolean }): OwnerPromptSnapshot {
    if (input.manualConfirmed !== true) return fail('manual_confirmation_required');
    const state = this.load();
    this.checkRevision(state, input.expectedRevision);
    if (!validText(input.text)) return fail('text_invalid');
    return this.commit({ ...state, text: input.text });
  }

  lockManual(input: { expectedRevision: string; manualConfirmed: boolean }): OwnerPromptSnapshot {
    if (input.manualConfirmed !== true) return fail('manual_confirmation_required');
    const state = this.load();
    this.checkRevision(state, input.expectedRevision);
    if (state.locked) return this.snapshot(state);
    return this.commit({ ...state, locked: true, lockedAt: new Date().toISOString() });
  }

  lock(input: { expectedRevision: string; ownerKey: string }): OwnerPromptSnapshot {
    const state = this.load();
    this.checkRevision(state, input.expectedRevision);
    this.authorize(state, input.ownerKey);
    if (state.locked) return this.snapshot(state);
    return this.commit({ ...state, locked: true, lockedAt: new Date().toISOString() });
  }
}
