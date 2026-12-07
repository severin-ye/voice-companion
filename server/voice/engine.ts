import { streamVoiceReply } from './reply-stream.js';

let liveKitReady: Promise<typeof import('./livekit-reply.js')> | undefined;
function preparedLiveKit() {
  return liveKitReady ??= import('./livekit-reply.js').then(async module => {
    await module.prepareLiveKit();
    return module;
  });
}

/** Legacy deployments never import the native SDK. Failures remain fail-closed. */
export async function prepareVoiceEngine(engine: 'legacy' | 'livekit'): Promise<void> {
  if (engine === 'livekit') await preparedLiveKit();
}

/** Deployment rollout selection, fixed for a server instance, never client controlled. */
export function resolveVoiceEngine(env: NodeJS.ProcessEnv): 'legacy' | 'livekit' {
  const engine = env.SUMOER_VOICE_ENGINE?.trim() || 'legacy';
  if (engine !== 'legacy' && engine !== 'livekit') throw new Error('SUMOER_VOICE_ENGINE 必须为 legacy 或 livekit');
  return engine;
}

export function voiceReplyRenderer(engine: 'legacy' | 'livekit'): typeof streamVoiceReply {
  if (engine === 'legacy') return streamVoiceReply;
  return async input => {
    const { streamLiveKitVoiceReply } = await preparedLiveKit();
    return streamLiveKitVoiceReply(input);
  };
}
