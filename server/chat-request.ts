import { z } from 'zod';

export const ChatBody = z.object({
  sessionId: z.string().nullish().transform(value => value ?? undefined),
  requestId: z.string().uuid().optional(),
  recoverable: z.boolean().default(false),
  afterEventId: z.number().int().nonnegative().default(0),
  text: z.string().trim().min(1),
  provider: z.enum(['auto', 'mimo', 'doubao', 'deepseek']).default('auto'),
  sleepMode: z.boolean().default(false),
  contextRounds: z.number().int().min(1).max(500).default(50),
});
