// Independent implementation of the cumulative daily budget described at
// https://github.com/josemodena/squad/blob/main/docs/reference/configuration.md
// Apply to total account usage, never allocate another budget per repository.
const DAY = 86_400_000;
export const CODEX_SAMPLE_MAX_AGE = 20 * 60_000;
export const DAILY_POINTS = 9;
export const WEEKLY_CEILING = 60;

interface Sample {
    status?: string;
    updatedAt?: number;
    weekly?: { usedPercent?: number; resetsAt?: number | null } | null;
}

// Null means normal reserve checks must still run. A missing reading cannot
// prove a reset. Never use a previous week's capture to open a new window.
export function codexPacingBlock(sample: Sample | null | undefined, now: number, age?: number) {
    const captured = sample?.updatedAt ?? NaN;
    const reset = sample?.weekly?.resetsAt ?? NaN;
    const used = sample?.weekly?.usedPercent ?? NaN;
    const elapsed = age ?? now - captured;
    const start = reset - 7 * DAY;
    if (sample?.status !== 'ok' || ![now, captured, reset, used, elapsed].every(Number.isFinite)
        || used < 0 || used > 100 || captured <= 0 || captured > now + 60_000
        || elapsed < 0 || elapsed > CODEX_SAMPLE_MAX_AGE || now - captured > CODEX_SAMPLE_MAX_AGE
        || captured < start || now < start || now >= reset) {
        return { reason: 'codex_quota_unverified', window: 'unknown' as const,
            remainingPercent: 0, thresholdPercent: 100 };
    }
    const day = 1 + Math.floor((now - start) / DAY);
    const budget = Math.min(WEEKLY_CEILING, DAILY_POINTS * day);
    if (used < budget) return null;
    return { reason: 'codex_weekly_pacing', window: 'weekly' as const,
        remainingPercent: 100 - used, thresholdPercent: 100 - budget,
        resetsAt: budget === WEEKLY_CEILING ? reset : start + day * DAY };
}
