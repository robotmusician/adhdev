import { expect, test } from 'vitest';
import { codexPacingBlock } from '../../src/quota/codex-pacing.js';

const day = 86_400_000;
const start = Date.UTC(2026, 9, 2, 16, 37);
const reset = start + 7 * day;
const sample = (usedPercent: number, updatedAt = start) => ({
    status: 'ok', updatedAt, weekly: { usedPercent, resetsAt: reset },
});

test('carries unused points forward from the actual reset and caps day seven', () => {
    for (let d = 0; d < 7; d++) {
        const now = start + d * day;
        const cap = [9, 18, 27, 36, 45, 54, 60][d]!;
        expect(codexPacingBlock(sample(cap - 1, now), now)).toBeNull();
        expect(codexPacingBlock(sample(cap, now), now)?.resetsAt).toBe(now + day);
        expect(codexPacingBlock(sample(cap + 1, now), now)?.reason).toBe('codex_weekly_pacing');
    }
});

test('requires a trustworthy weekly window to authorize dispatch', () => {
    for (const value of [undefined, {}, sample(-1), sample(NaN), sample(101),
        sample(1, start - 1), sample(1, start + day), { ...sample(1), status: 'error' }]) {
        expect(codexPacingBlock(value, start)?.reason).toBe('codex_quota_unverified');
    }
    expect(codexPacingBlock(sample(0), start + 21 * 60_000)?.reason).toBe('codex_quota_unverified');
    expect(codexPacingBlock(sample(0, reset - 1), reset)?.reason).toBe('codex_quota_unverified');
    expect(codexPacingBlock(sample(0), start, Infinity)?.reason).toBe('codex_quota_unverified');
});
