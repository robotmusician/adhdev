import { expect, test } from 'vitest';
import { pacingLimit, codexPacingBlock } from '../../src/quota/codex-pacing.js';

const day = 86_400_000;
const start = Date.UTC(2026, 9, 2, 20, 37);
const reset = start + 7 * day;
const sample = (usedPercent: number, updatedAt = start) => ({
    status: 'ok', updatedAt, weekly: { usedPercent, resetsAt: reset },
});

test('carries unused points forward from the actual reset and releases yesterday’s unused points', () => {
    for (let d = 0; d < 7; d++) {
        const now = start + d * day;
        const cap = [9, 23, 37, 52, 66, 80, 85][d]!;
        expect(codexPacingBlock(sample(cap - 1, now), now)).toBeNull();
        expect(codexPacingBlock(sample(cap, now), now)?.resetsAt).toBe(d === 6 ? reset - (18 * 60 + 37) * 60_000 : now + day);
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

test('releases at Mountain evening and noon in summer and winter', () => {
    for (const offset of ['-06:00', '-07:00']) {
        const date = offset === '-06:00' ? '2026-07-10' : '2026-12-10';
        const end = Date.parse(date + 'T16:00:00' + offset);
        const noon = end - 4 * 3600000;
        const night = noon - 16 * 3600000;
        expect(pacingLimit(night - 1, end)).toBe(85);
        expect(pacingLimit(night, end)).toBe(90);
        expect(pacingLimit(noon - 1, end)).toBe(90);
        expect(pacingLimit(noon, end)).toBe(95);
        const check = (usedPercent: number) => codexPacingBlock({
            status: 'ok', updatedAt: noon, weekly: { usedPercent, resetsAt: end },
        }, noon);
        expect(check(94)).toBeNull();
        expect(check(95)?.resetsAt).toBe(end);
    }
});

test('last noon for a morning reset and daylight saving changes', () => {
    const end = Date.parse('2026-03-09T07:00:00-06:00');
    expect(pacingLimit(Date.parse('2026-03-07T20:00:00-07:00'), end)).toBe(90);
    expect(pacingLimit(Date.parse('2026-03-08T12:00:00-06:00'), end)).toBe(95);
});
