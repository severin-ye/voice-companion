import { expect, it } from 'vitest';
import { ChatBody } from '../server/chat-request.js';

it('treats omitted and legacy null session IDs as a new chat while preserving an existing ID', () => {
  expect(ChatBody.parse({ text: 'first' }).sessionId).toBeUndefined();
  expect(ChatBody.parse({ text: 'first', sessionId: null }).sessionId).toBeUndefined();
  expect(ChatBody.parse({ text: 'next', sessionId: 'existing-session' }).sessionId).toBe('existing-session');
  expect(ChatBody.safeParse({ text: 'first', sessionId: 123 }).success).toBe(false);
  expect(ChatBody.safeParse({ text: '', sessionId: null }).success).toBe(false);
});
