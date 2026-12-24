// Independent implementation of the cumulative daily budget described at
// https://github.com/josemodena/squad/blob/main/docs/reference/configuration.md
// Apply to total account usage, never allocate another budget per repository.
const DAY = 86_400_000;
export const CODEX_SAMPLE_MAX_AGE = 20 * 60_000;
const localClock = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', hourCycle: 'h23',
});

// Encode local calendar date and hour for comparison only. UTC arithmetic on
// calendar labels keeps 20:00 and noon fixed over daylight saving changes.
function calendarHour(ms: number) {
    const parts = localClock.formatToParts(ms);
    const get = (name: string) => Number(parts.find(p => p.type === name)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'));
}

export function pacingLimit(now: number, reset: number) {
    const hour = DAY / 24;
    const end = calendarHour(reset - 1);
    const noon = Math.floor((end - 12 * hour) / DAY) * DAY + 12 * hour;
    const local = calendarHour(now);
    if (local >= noon) return 95;
    if (local >= noon - 16 * hour) return 90;
    // Release one seventh each reset-relative day. Only today's five points
    // are held back. Yesterday's unused portion automatically becomes eligible.
    const day = 7 - Math.ceil((reset - now) / DAY) + 1;
    return Math.min(85, Math.floor(100 * day / 7) - 5);
}

function nextOpening(now: number, reset: number, used: number) {
    // Include the evening and noon transitions, even on 23/25-hour days.
    let low = now, high = reset;
    while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (pacingLimit(mid, reset) > used) high = mid;
        else low = mid;
    }
    return high;
}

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
        || !Number.isSafeInteger(reset) || reset > 8.63e15 || !Number.isSafeInteger(now)
        || used < 0 || used > 100 || captured <= 0 || captured > now + 60_000
        || elapsed < 0 || elapsed > CODEX_SAMPLE_MAX_AGE || now - captured > CODEX_SAMPLE_MAX_AGE
        || captured < start || now < start || now >= reset) {
        return { reason: 'codex_quota_unverified', window: 'unknown' as const,
            remainingPercent: 0, thresholdPercent: 100 };
    }
    const budget = pacingLimit(now, reset);
    if (used < budget) return null;
    return { reason: 'codex_weekly_pacing', window: 'weekly' as const,
        remainingPercent: 100 - used, thresholdPercent: 100 - budget,
        resetsAt: nextOpening(now, reset, used) };
}
