import { expect, test } from 'vitest';
import { reconcileCodexWeeklySources } from '../../src/quota/fetchers/codex.js';
import { evaluateProviderQuotaGate } from '../../src/mesh/mesh-quota-routing.js';
import type { ProviderQuota } from '../../src/quota/types.js';

const now = Date.parse('2026-12-28T23:35:00Z');
const oldReset = Date.parse('2027-01-04T00:09:00Z');
const newReset = Date.parse('2027-01-04T23:29:00Z');
const q = (source: string, used: number, reset: number, captured: number): ProviderQuota => ({
    provider: 'codex-cli', status: 'ok', session: null, weekly: {
        usedPercent: used, windowMinutes: 10080, resetsAt: reset,
    }, updatedAt: captured, error: null, metadata: { source, planType: 'pro' },
});
const gate = (quota: ProviderQuota, at: number) => evaluateProviderQuotaGate({
    id: 'test-remote-node', nodeFacts: {
        schemaVersion: 1, reportedAt: at, quota: {'codex-cli': quota},
    },
}, 'codex-cli', null, at);

test('actual automatic claim gate blocks fresh overlapping 5-to-0 conflict and accepts independent fresh evidence only after expiry', () => {
    const local = q('rollout', 5, oldReset, now - 5 * 60_000);
    const remote = q('app-server', 0, newReset, now);
    expect(gate(remote, now)).toBeNull();
    const conflict = reconcileCodexWeeklySources(local, remote, now);
    expect(gate(conflict, now)?.reason).toBe('codex_quota_unverified');
    const late = now + 16 * 60_000;
    expect(gate(conflict, late)?.reason).toBe('codex_quota_unverified');
    expect(gate(reconcileCodexWeeklySources(local, q('app-server', 0, newReset, late), late), late)).toBeNull();
    expect(gate(reconcileCodexWeeklySources(local, q('app-server', 9, newReset, now), now), now)?.reason).toBe('codex_weekly_pacing');
});
