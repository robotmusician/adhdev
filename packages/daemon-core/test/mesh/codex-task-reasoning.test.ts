import { afterEach, describe, expect, it, vi } from 'vitest';
import { adaptiveCodexReasoningEnabled, codexTaskThinkingLevel, codexTaskEffortMatches, readCodexSessionThinkingLevel } from '../../src/mesh/codex-task-reasoning.js';

afterEach(() => vi.unstubAllEnvs());
describe('task-specific Codex effort', () => {
    it.each([['easy','low'],['medium','medium'],['difficult','high'],['freeform','medium']])('maps %s tasks to %s', (difficulty, level) => {
        expect(codexTaskThinkingLevel({ difficulty })).toBe(level);
    });
    it('preserves explicit/preset level and balances legacy tasks', () => {
        expect(codexTaskThinkingLevel({ difficulty: 'easy', thinkingLevel: 'xhigh' })).toBe('xhigh');
        expect(codexTaskThinkingLevel({})).toBe('medium');
    });
    it('only enables the Codex policy with the local-server opt-in', () => {
        vi.stubEnv('ADHDEV_CODEX_ADAPTIVE_REASONING', '0');
        expect(adaptiveCodexReasoningEnabled('codex-cli')).toBe(false);
        vi.stubEnv('ADHDEV_CODEX_ADAPTIVE_REASONING', '1');
        expect(adaptiveCodexReasoningEnabled('codex-cli')).toBe(true);
        expect(adaptiveCodexReasoningEnabled('claude-cli')).toBe(false);
    });
    it('requires the correct level, including explicit overrides and unknown levels', () => {
        expect(codexTaskEffortMatches({ difficulty: 'easy' }, 'low')).toBe(true);
        expect(codexTaskEffortMatches({ difficulty: 'easy' }, 'high')).toBe(false);
        expect(codexTaskEffortMatches({ difficulty: 'difficult' }, 'low')).toBe(false);
        expect(codexTaskEffortMatches({ difficulty: 'medium' }, undefined)).toBe(false);
        expect(codexTaskEffortMatches({ difficulty: 'easy', thinkingLevel: 'high' }, 'high')).toBe(true);
    });
    it('uses live controls before persisted launch selections and never invents a default', () => {
        expect(readCodexSessionThinkingLevel({ controlValues: { thinkingLevel: 'medium' }, launchRecord: { thinkingLevel: { launchValue: 'low' } } })).toBe('medium');
        expect(readCodexSessionThinkingLevel({ launchRecord: { thinkingLevel: { launchValue: 'low', history: [{ value: 'high' }] } } })).toBe('high');
        expect(readCodexSessionThinkingLevel({ settings: { initialThinkingLevel: 'low' } })).toBe('low');
        expect(readCodexSessionThinkingLevel({ launchRecord: { thinkingLevel: { resolvedDefault: 'high' } } })).toBeUndefined();
    });
});
