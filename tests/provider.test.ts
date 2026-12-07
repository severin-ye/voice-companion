import { expect, it } from 'vitest';
import { chooseProvider } from '../shared/provider.js';
it('maps historical requests to DeepSeek without any legacy fallback', () => {
    for (const request of ['auto', 'mimo', 'doubao', 'deepseek'] as const) {
        expect(chooseProvider(request, { deepseek: true, mimo: true, doubao: true })).toBe('deepseek');
        expect(chooseProvider(request, { deepseek: false, mimo: true, doubao: true })).toBe('demo');
    }
});
