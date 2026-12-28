/**
 * `fetchCodexQuota` prefers the local rollout logs over the app-server.
 *
 * The point of the change: the app-server path spawns the CLI and has it call
 * an endpoint that, measured 2026-08-20, answers 401 for a perfectly valid
 * account. The same numbers were already on disk. So a current local reading
 * must satisfy the request outright — no spawn, no request — and the transport
 * must run only when the local answer is missing or stale.
 *
 * `spawn` is stubbed to a throwing double throughout: the assertion "no process
 * was started" is enforced structurally rather than by inspecting a counter
 * after the fact.
 */
import * as fs from 'node:fs';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fetchCodexQuota, reconcileCodexWeeklySources } from '../../src/quota/fetchers/codex';
import { CODEX_ROLLOUT_STALE_AFTER_MS } from '../../src/quota/fetchers/codex-rollout';
import { codexPacingBlock } from '../../src/quota/codex-pacing';
import type { ProviderQuota } from '../../src/quota/types';
import type { QuotaSpawn } from '../../src/quota/fetchers/deps';

const NOW = Date.parse('2026-08-20T06:00:00.000Z');

let tempRoot: string;
let env: NodeJS.ProcessEnv;
let spawnCalls: number;

beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'adhdev-codex-first-'));
    env = { CODEX_HOME: tempRoot } as NodeJS.ProcessEnv;
    spawnCalls = 0;
});

afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** Any use of this fails loudly rather than silently reaching a real CLI. */
const forbiddenSpawn: QuotaSpawn = () => {
    spawnCalls += 1;
    throw new Error('spawned the codex CLI when a local reading was available');
};

function writeReading(isoTimestamp: string, usedPercent: number): void {
    const dir = path.join(tempRoot, 'sessions', '2026', '08', '20');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'rollout-2026-08-20T05-31-00-aaa.jsonl'),
        JSON.stringify({
            timestamp: isoTimestamp,
            type: 'event_msg',
            payload: {
                type: 'token_count',
                rate_limits: {
                    primary: { used_percent: usedPercent, window_minutes: 10080, resets_at: 1787796696 },
                    secondary: null,
                    plan_type: 'plus',
                },
            },
        }) + '\n',
        'utf-8',
    );
}

describe('local-first ordering', () => {
    it('answers from the rollout log without spawning anything', async () => {
        writeReading(new Date(NOW - 299_999).toISOString(), 2);

        const quota = await fetchCodexQuota({ env, now: () => NOW, spawn: forbiddenSpawn });

        expect(quota.status).toBe('ok');
        expect(quota.weekly?.usedPercent).toBe(2);
        expect(quota.metadata?.source).toBe('rollout');
        expect(spawnCalls).toBe(0);
    });

    it('keeps the usage visible but holds dispatch if a five-minute-old sample cannot refresh', async () => {
        writeReading(new Date(NOW - 300_000).toISOString(), 2);
        const quota = await fetchCodexQuota({ env, now: () => NOW, spawn: forbiddenSpawn });
        expect(spawnCalls).toBe(1);
        expect(quota.weekly?.usedPercent).toBe(2);
        expect(quota.updatedAt).toBe(NOW - 300_000);
        expect(quota.status).toBe('error');
        expect(quota.metadata?.lastGoodWindows).toBe(true);
    });

    it('falls back to the app-server when there is no local reading', async () => {
        // Nothing written. The fallback is expected to run — and here it is the
        // throwing double, whose failure the fetcher must absorb into a
        // snapshot rather than propagate (the never-throw contract).
        const quota = await fetchCodexQuota({ env, now: () => NOW, spawn: forbiddenSpawn });

        expect(spawnCalls).toBe(1);
        expect(quota.status === 'error' || quota.status === 'unavailable').toBe(true);
        expect(quota.provider).toBe('codex-cli');
    });

    it('falls back when the local reading has aged out', async () => {
        writeReading(new Date(NOW - CODEX_ROLLOUT_STALE_AFTER_MS - 60_000).toISOString(), 40);

        const quota = await fetchCodexQuota({ env, now: () => NOW, spawn: forbiddenSpawn });

        expect(spawnCalls).toBe(1);
        // The app-server double failed, so the stale-but-real local reading is
        // what gets reported — with its honest age, never restated as fresh.
        expect(quota.weekly?.usedPercent).toBe(40);
        expect(quota.status).toBe('error');
        expect(quota.error).toContain('stale');
        expect(quota.metadata?.source).toBe('rollout');
    });
});


describe('weekly source disagreement at the automatic-start gate', () => {
    const now = Date.parse('2026-12-28T23:35:00Z');
    const earlier = Date.parse('2027-01-04T00:09:00Z');
    const later = Date.parse('2027-01-04T23:29:00Z');
    function reading(source: string, usedPercent: number, resetsAt: number,
        captured: number, planType: string | null = 'pro'): ProviderQuota {
        return { provider: 'codex-cli', status: 'ok', session: null,
            weekly: {usedPercent, resetsAt, windowMinutes: 10080},
            updatedAt: captured, error: null, metadata: {source, planType} };
    }
    it('reconciles the real local-first fetch path with a mocked read-only app-server', async () => {
        const dir = path.join(tempRoot, 'sessions', '2026', '12', '28');
        fs.mkdirSync(dir, {recursive: true});
        fs.writeFileSync(path.join(dir, 'rollout-2026-12-28T23-30-00-fixture.jsonl'), JSON.stringify({
            timestamp: new Date(now - 300_000).toISOString(), type: 'event_msg',
            payload: {type: 'token_count', rate_limits: { primary: {
                used_percent: 5, window_minutes: 10080, resets_at: earlier / 1000,
            }, secondary: null, plan_type: 'pro' }},
        }) + '\n');
        const spawn: QuotaSpawn = () => {
            const emitter = new EventEmitter();
            const stdout = new EventEmitter();
            const stderr = new EventEmitter();
            return Object.assign(emitter, {stdout, stderr, kill() {}, stdin: {
                end() {},
                write(chunk: string) {
                    const req = JSON.parse(chunk);
                    if (!req.id) return;
                    const result = req.method === 'account/rateLimits/read' ? {rateLimits: {
                        primary: {usedPercent: 0, windowDurationMins: 10080, resetsAt: later / 1000},
                        secondary: null, planType: 'pro',
                    }} : {};
                    queueMicrotask(() => stdout.emit('data', JSON.stringify({jsonrpc: '2.0', id: req.id, result}) + '\n'));
                },
            }});
        };
        const quota = await fetchCodexQuota({env, now: () => now, spawn, showAccountEmail: () => false});
        expect(quota.status).toBe('error');
        expect(quota.error).toContain('local rollout 5%');
        expect(quota.error).toContain('app-server 0%');
        expect(codexPacingBlock(quota, now)?.reason).toBe('codex_quota_unverified');
    });
    it.each([earlier, later])('blocks lower overlapping app-server result with reset %s', reset => {
        const local = reading('rollout', 5, earlier, now - 5 * 60_000);
        const remote = reading('app-server', 0, reset, now);
        const result = reconcileCodexWeeklySources(local, remote, now);
        expect(result.status).toBe('error');
        expect(result.error).toContain('Conflicting recent Codex weekly readings');
        expect(result.weekly).toEqual(remote.weekly);
        expect(result.updatedAt).toBe(now);
        expect(codexPacingBlock(result, now)?.reason).toBe('codex_quota_unverified');
    });
    it('distinguishes changed and unknown plans without attributing old usage to the current account', () => {
        for (const [plan, diagnostic] of [['plus','plan differs'], [null,'plan continuity unknown']] as const) {
            const remote = reading('app-server', 0, later, now, plan);
            const result = reconcileCodexWeeklySources(reading('rollout', 5, earlier, now - 300_000), remote, now);
            expect(result.error).toContain(diagnostic);
            expect(result.weekly).toEqual(remote.weekly);
        }
    });
    it('does not preserve an expired or invalid prior measurement as an admission hold', () => {
        const remote = reading('app-server', 0, later, now);
        for (const local of [reading('rollout', 5, earlier, now - 20 * 60_000 - 1),
            reading('rollout', NaN, earlier, now - 300_000),
            reading('rollout', 90, later - 7 * 86_400_000, now - 8 * 60_000),
            {...reading('rollout', 5, earlier, now - 300_000), status: 'error' as const}]) {
            expect(reconcileCodexWeeklySources(local, remote, now)).toBe(remote);
            expect(codexPacingBlock(remote, now)).toBeNull();
        }
    });
    it('accepts fresh equal or increasing readings but still applies normal pacing cap', () => {
        const local = reading('rollout', 5, earlier, now - 300_000);
        for (const used of [5, 8, 9]) {
            const remote = reading('app-server', used, later, now);
            const result = reconcileCodexWeeklySources(local, remote, now);
            expect(result).toBe(remote);
            expect(codexPacingBlock(result, now)?.reason ?? null).toBe(used >= 9 ? 'codex_weekly_pacing' : null);
        }
    });
    it('never authorizes stale, invalid or failed fresh responses', () => {
        const local = reading('rollout', 5, earlier, now - 300_000);
        for (const remote of [reading('app-server', 0, later, now - 21 * 60_000),
            reading('app-server', -1, later, now),
            {...reading('app-server', 0, later, now), status: 'error' as const}]) {
            expect(codexPacingBlock(reconcileCodexWeeklySources(local, remote, now), now)?.reason).toBe('codex_quota_unverified');
        }
    });
});
