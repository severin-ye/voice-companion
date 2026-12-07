import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { ConversationStore } from '../server/store.js';

it('processes a recent ended conversation before an older backlog without reopening completed or failed work', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sumoer-dream-priority-'));
  const path = join(directory, 'conversations.db');
  const store = new ConversationStore(path);
  try {
    for (const id of ['old', 'recent', 'failed', 'complete']) {
      store.appendTurn(id, 'user', `测试原话 ${id}`);
      store.endSession(id, 'manual');
    }
    const db = new DatabaseSync(path);
    db.prepare("UPDATE conversation_sessions SET ended_at = '2026-09-01T00:00:00Z' WHERE session_id = 'old'").run();
    db.prepare("UPDATE conversation_sessions SET ended_at = '2026-10-31T00:00:00Z' WHERE session_id = 'recent'").run();
    db.prepare("UPDATE conversation_sessions SET dream_status = 'failed', ended_at = '2026-11-01T00:00:00Z' WHERE session_id = 'failed'").run();
    db.prepare("UPDATE conversation_sessions SET dream_status = 'completed', ended_at = '2026-11-02T00:00:00Z' WHERE session_id = 'complete'").run();
    db.close();
    expect(store.nextPendingDreamSession()?.sessionId).toBe('recent');
    expect(store.claimDream('recent')).toBe(true);
    store.completeDream('recent', 0);
    expect(store.nextPendingDreamSession()?.sessionId).toBe('old');
    expect(store.getSession('failed')?.dreamStatus).toBe('failed');
    expect(store.getSession('complete')?.dreamStatus).toBe('completed');
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
