import { codexQueueWake } from '../../src/mesh/mesh-quota-wake.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// C4 (C-W4): the reconcile loop's NON-turn half. It keeps config/cache sync,
// the queue dependency stall sweep, the DS3 catch-up,
// disk + worktree retention and the idle reaper — and holds no turn or hold
// logic. The queue claim is exported for the turn scheduler's claim phase.

const mocks = vi.hoisted(() => ({
    listMeshes: vi.fn(() => [] as any[]),
    getMesh: vi.fn(() => undefined),
    catchup: vi.fn(async () => {}),
    disk: vi.fn(),
    orphan: vi.fn(async () => {}),
    reap: vi.fn(async () => {}),
    stalls: vi.fn(),
    orphanedDispatch: vi.fn(() => []),
    trigger: vi.fn(async () => ({})),
    fetchCodex: vi.fn(), remote: vi.fn(),
    pendingCount: vi.fn(() => 0),
    runtimeRetention: vi.fn(),
    staleBlocked: vi.fn(() => []),
}));

import * as quota from '../../src/quota/refresh.js';
import { forceRefreshQuota } from '../../src/quota/refresh-triggers.js';
vi.mock('../../src/quota/fetchers/codex.js', () => ({ fetchCodexQuota: mocks.fetchCodex }));
vi.mock('../../src/quota/persist.js', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/quota/persist.js')>(),
    loadQuotaCache: () => undefined, saveQuotaCache: vi.fn(),
}));
vi.mock('../../src/config/config.js', () => ({ getMachineId: () => 'mach_self', getConfigDir: () => '/tmp/adhdev-hk-test', loadConfig: () => ({ machineId: 'mach_self' }), getMachineNickname: () => null }));
vi.mock('../../src/config/mesh-config.js', () => ({ listMeshes: mocks.listMeshes, getMesh: mocks.getMesh }));
vi.mock('../../src/mesh/mesh-auto-fast-forward.js', () => ({ runPendingCoordinatorCatchupScan: mocks.catchup }));
vi.mock('../../src/mesh/mesh-disk-retention.js', () => ({ runDiskRetentionSweep: mocks.disk, detectAndSignalOrphanWorktrees: mocks.orphan }));
vi.mock('../../src/mesh/mesh-worktree-retention.js', () => ({ runWorktreeNodeRetentionTick: vi.fn(async () => {}) }));
vi.mock('../../src/mesh/mesh-idle-session-reaper.js', () => ({ runIdleSessionReapPass: mocks.reap }));
vi.mock('../../src/mesh/mesh-retention-config.js', () => ({ resolveWorktreeNodeRetentionGraceMs: () => 0 }));
vi.mock('../../src/mesh/mesh-queue-dependency-notice.js', () => ({ sweepQueueDependencyStalls: mocks.stalls }));
vi.mock('../../src/mesh/mesh-stale-blocked-expiry.js', () => ({ sweepStaleBlockedTasks: mocks.staleBlocked }));
vi.mock('../../src/mesh/mesh-orphaned-dispatch-sweep.js', () => ({ runOrphanedDispatchSweep: mocks.orphanedDispatch }));
vi.mock('../../src/mesh/mesh-events-coordinator.js', () => ({ triggerMeshQueue: mocks.trigger }));
vi.mock('../../src/mesh/mesh-runtime-store.js', () => ({
    pruneMeshRuntimeRetention: mocks.runtimeRetention,
    MeshRuntimeStore: {
        getInstance: () => ({
            getRemoteIdleSessions: mocks.remote,
            pendingQueueTaskCount: mocks.pendingCount,
        }),
    },
}));

import {
    DISK_RETENTION_INTERVAL_MS,
    IDLE_SESSION_REAP_INTERVAL_MS,
    claimPendingQueues,
    runMeshHousekeepingTick,
    type HousekeepingState,
} from '../../src/mesh/mesh-housekeeping-tick.js';

const HOSTED = { id: 'mesh-hosted', nodes: [{ id: 'n1', daemonId: 'daemon_mach_self' }], meshHost: { role: 'host', hostDaemonId: 'daemon_mach_self' } };
const FOREIGN = { id: 'mesh-foreign', nodes: [{ id: 'n2', daemonId: 'daemon_mach_other' }], meshHost: { role: 'host', hostDaemonId: 'daemon_mach_other' } };

function components() {
    return {
        statusInstanceId: 'daemon_mach_self',
        router: {
            getCachedInlineMesh: vi.fn(() => undefined),
            deps: { sessionHostControl: { listSessions: async () => [] } },
            cleanupMeshSessions: vi.fn(),
        },
    } as any;
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.listMeshes.mockReturnValue([HOSTED, FOREIGN]);
});

describe('mesh housekeeping tick', () => {
    it('runs the stale-blocked expiry sweep for hosted meshes only', async () => {
        await runMeshHousekeepingTick(components(), {}, 1_000);
        expect(mocks.staleBlocked).toHaveBeenCalledTimes(1);
        expect((mocks.staleBlocked.mock.calls[0] as any[])[0]).toBe('mesh-hosted');
    });

    it('reads meshes.json ONCE per tick and runs every phase only for meshes this daemon hosts', async () => {
        await runMeshHousekeepingTick(components(), {}, 1_000);
        expect(mocks.listMeshes).toHaveBeenCalledTimes(1);
        expect(mocks.catchup).toHaveBeenCalledTimes(1);
        expect((mocks.catchup.mock.calls[0] as any[])[1]).toMatchObject({ id: 'mesh-hosted' });
        // The queue dependency stall sweep (a dead depends_on nobody announced) runs on the same tick.
        expect(mocks.stalls).toHaveBeenCalledWith('mesh-hosted');
        expect(mocks.stalls).not.toHaveBeenCalledWith('mesh-foreign');
        // ORPHANED-UNCORRELATED-DISPATCH: the attempt-less assigned-row sweep runs on the
        // host daemon only — never for a mesh another daemon hosts.
        expect(mocks.orphanedDispatch).toHaveBeenCalledTimes(1);
        expect((mocks.orphanedDispatch.mock.calls[0] as any[])[1]).toBe('mesh-hosted');
        expect((mocks.orphanedDispatch.mock.calls[0] as any[])[2]).toBe(1_000);
    });

    it('never claims the queue itself (the turn scheduler owns the claim phase)', async () => {
        mocks.pendingCount.mockReturnValue(3);
        await runMeshHousekeepingTick(components(), {}, 1_000);
        expect(mocks.trigger).not.toHaveBeenCalled();
        await claimPendingQueues(components());
        expect(mocks.trigger).toHaveBeenCalledTimes(1);
        expect(mocks.trigger).toHaveBeenCalledWith(expect.anything(), 'mesh-hosted');
    });

    it('claimPendingQueues skips a hosted mesh with no pending rows (O(1) COUNT)', async () => {
        mocks.pendingCount.mockReturnValue(0);
        await claimPendingQueues(components());
        expect(mocks.trigger).not.toHaveBeenCalled();
    });

    it('disk retention is hourly and the idle reaper runs every 5 minutes', async () => {
        const state: HousekeepingState = {};
        const c = components();
        await runMeshHousekeepingTick(c, state, 0);
        await runMeshHousekeepingTick(c, state, 4_000);
        expect(mocks.disk).toHaveBeenCalledTimes(1);
        expect(mocks.reap).toHaveBeenCalledTimes(1);
        await runMeshHousekeepingTick(c, state, IDLE_SESSION_REAP_INTERVAL_MS);
        expect(mocks.reap).toHaveBeenCalledTimes(2);
        expect(mocks.disk).toHaveBeenCalledTimes(1);
        await runMeshHousekeepingTick(c, state, DISK_RETENTION_INTERVAL_MS);
        expect(mocks.disk).toHaveBeenCalledTimes(2);
        // mesh-runtime.db row retention rides the same hourly cadence (C-W8 re-homed it).
        expect(mocks.runtimeRetention).toHaveBeenCalledTimes(2);
    });

    it('a failing phase is isolated — the rest of the tick still runs', async () => {
        mocks.catchup.mockRejectedValueOnce(new Error('boom'));
        await expect(runMeshHousekeepingTick(components(), {}, 1_000)).resolves.toBeUndefined();
        expect(mocks.stalls).toHaveBeenCalled();
        mocks.stalls.mockImplementationOnce(() => { throw new Error('sweep boom'); });
        await expect(runMeshHousekeepingTick(components(), {}, 2_000)).resolves.toBeUndefined();
    });

    it('holds NO turn or hold logic: no turn-ledger / legacy ledger / hold module in its imports', () => {
        const src = readFileSync(join(import.meta.dirname, '../../src/mesh/mesh-housekeeping-tick.ts'), 'utf8');
        const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
        for (const spec of imports) {
            expect(spec, spec).not.toMatch(/turn-ledger|mesh-turn-ledger|acked-hold|stranded|synthesis|live-gate|events-pending|remote-event-pull/);
        }
        expect(src).not.toMatch(/updateTaskStatus|\.observe\(/);
    });
});

describe('automatic local Codex queue wake', () => {
    const t = Date.UTC(2026, 11, 29, 4);
    const day = 86400000;
    const reset = t + 7 * day;
    const policy = { slots: [{ provider: 'codex-cli' }], providerPriority: ['codex-cli'] };
    const mesh = { ...HOSTED, nodes: [{ ...HOSTED.nodes[0], policy }] };
    const sample = (usedPercent: number, updatedAt = t, key = 'a'): any => ({
        provider: 'codex-cli', status: 'ok', updatedAt,
        metadata: { accountLineage: { version: 1, kind: 'account', key: key.repeat(64) } },
        weekly: { usedPercent, windowMinutes: 10080, resetsAt: reset }, session: null,
    });
    const tick = async (q: any, now = t, route: any = mesh, setup?: (c: any) => void) => {
        vi.setSystemTime(now);
        vi.spyOn(quota, 'readQuotaCache').mockReturnValue({ 'codex-cli': q });
        const c = components();
        c.instanceManager = { getByCategory: () => [] };
        setup?.(c);
        await claimPendingQueues(c, [route]);
    };
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.pendingCount.mockReturnValue(1);
        mocks.remote.mockReturnValue([]);
    });
    afterEach(() => { vi.restoreAllMocks(); quota.clearQuotaCache(); vi.useRealTimers(); mocks.pendingCount.mockReturnValue(0); });

    it('owner refresh replaces a predicted hold even if an older fetch finishes late', async () => {
        vi.setSystemTime(t);
        const held = sample(37);
        mocks.fetchCodex.mockResolvedValueOnce(held);
        const refresh = () => forceRefreshQuota(['codex-cli']);
        await refresh();
        const c = components();
        c.instanceManager = { getByCategory: () => [] };
        const scan = () => claimPendingQueues(c, [mesh] as any);
        const current = () => quota.readQuotaCache()?.['codex-cli'];
        expect(codexQueueWake(current(), t)).toBe(t + 3 * day);
        await scan();
        let finish!: (reading: typeof held) => void;
        mocks.fetchCodex.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const slow = refresh();
        const now = t + day;
        vi.setSystemTime(now);
        const released = sample(1, now);
        released.weekly.resetsAt = now + 7 * day;
        mocks.fetchCodex.mockResolvedValueOnce(released);
        expect((await refresh()).entries[0].outcome).toBe('refreshed');
        expect(codexQueueWake(current(), now)).toBe('scan');
        // A quota release without eligible work does not create a job.
        mocks.pendingCount.mockReturnValue(0);
        await scan();
        expect(mocks.trigger).not.toHaveBeenCalled();
        mocks.pendingCount.mockReturnValueOnce(1);
        await scan();
        finish(held);
        await slow;
        expect(current()?.weekly).toEqual(released.weekly);
        expect(codexQueueWake(current(), now)).toBe('scan');
        await vi.advanceTimersByTimeAsync(2 * day);
        await scan();
        expect(mocks.trigger).toHaveBeenCalledTimes(1);
        expect(mocks.fetchCodex).toHaveBeenCalledTimes(3);
    });

    it('keeps a mismatched account, wrong bucket and confirmed continuing hold out of discovery', async () => {
        vi.setSystemTime(t);
        await quota.refreshQuotaCacheOnce([{ provider: 'codex-cli', fetch: async () => sample(1) }],
            undefined, { readAccountLineage: () => sample(1, t, 'b').metadata.accountLineage });
        const mismatch = quota.readQuotaCache()?.['codex-cli'];
        expect(mismatch).toBeDefined();
        expect(codexQueueWake(mismatch, t)).toBe('measurement');
        await tick(mismatch);
        await tick({ ...sample(1), weekly: { ...sample(1).weekly, windowMinutes: 300 } });
        await tick({ ...sample(1), provider: 'other' });
        await tick(sample(37, t + 1), t + 1);
        expect(mocks.trigger).not.toHaveBeenCalled();
    });

    it('defers pacing to the first eligible day and requires a post-opening reading', async () => {
        const q = sample(37);
        const opening = t + 3 * day; // day three allows 37, strictly more is required.
        expect(codexQueueWake(q, t)).toBe(opening);
        await tick(q);
        await tick(JSON.parse(JSON.stringify(q)), opening - 1);
        await tick(sample(37, opening - 1), opening);
        expect(mocks.trigger).not.toHaveBeenCalled();
        await tick(sample(37, opening), opening);
        expect(mocks.trigger).toHaveBeenCalledTimes(1);
    });

    it('waits for the later exhausted bucket across rehydration and rechecks at reset', async () => {
        const q = { ...sample(100), session: { usedPercent: 100, resetsAt: t + 3600000 } };
        expect(codexQueueWake(q, t)).toBe(reset);
        expect(codexQueueWake(JSON.parse(JSON.stringify(q)), t + day)).toBe(reset);
        const late = { ...sample(100, reset - 1000), session: { usedPercent: 100, resetsAt: reset + 3000 } };
        expect(codexQueueWake(late, reset - 1000)).toBe(reset + 3000);
        await tick(late, reset + 3000);
        expect(mocks.trigger).not.toHaveBeenCalled();
        const fresh = sample(0, reset + 3000);
        fresh.weekly.resetsAt += 7 * day;
        await tick(fresh, reset + 3000);
        expect(mocks.trigger).toHaveBeenCalledTimes(1);
    });

    it('accepts independent fresh changes without waiting on the old account or bucket', async () => {
        const q = { ...sample(1), session: { usedPercent: 100, resetsAt: t + 60000 } };
        expect(codexQueueWake(q, t)).toBe(t + 60000);
        await tick(q);
        await tick(q, t + 60000);
        expect(mocks.trigger).not.toHaveBeenCalled();
        await tick(sample(1, t + 60001), t + 60001);
        await tick(sample(100, t + 60002), t + 60002);
        await tick(sample(1, t + 60003, 'b'), t + 60003);
        expect(mocks.trigger).toHaveBeenCalledTimes(2);
    });

    it('waits for measurement on missing, ambiguous, stale or incomplete evidence', async () => {
        for (const q of [undefined, { ...sample(0), metadata: {} }, { ...sample(0), status: 'error' },
            { ...sample(0), weekly: { usedPercent: 100 } }, { ...sample(0), session: { usedPercent: 100 } },
            sample(1, t + 1), { ...sample(1), metadata: { ...sample(1).metadata, lineageUncertain: true } }]) {
            expect(codexQueueWake(q, t)).toBe('measurement');
            await tick(q);
        }
        await tick(sample(0), t + 1200001);
        expect(mocks.trigger).not.toHaveBeenCalled();
    });

    it('respects CLI evidence and local Codex-only attached sessions', async () => {
        const q = sample(0);
        q.metadata.cliRateLimit = { observedAt: t, resetsAt: t + 60000 };
        expect(codexQueueWake(q, t)).toBe(t + 60000);
        await tick(q, t, mesh, c => c.instanceManager.getByCategory = () => [{ settings: { meshNodeFor: mesh.id }, type: 'codex-cli' }]);
        const unknown = sample(1);
        unknown.metadata.cliRateLimit = { observedAt: t };
        await tick(unknown);
        expect(mocks.trigger).not.toHaveBeenCalled();
    });

    it('leaves independent slots, inline nodes and attached capacity on ordinary routing', async () => {
        const q = sample(100);
        await tick(q, t, { ...mesh, nodes: [{ ...mesh.nodes[0], policy: { ...policy,
            slots: [...policy.slots, { provider: 'other' }] } }] });
        await tick(q, t, mesh, c => c.router.getCachedInlineMesh = () => ({ nodes: [{ id: 'extra' }] }));
        await tick(q, t, mesh, c => c.instanceManager.getByCategory = () => [{ settings: { meshNodeFor: mesh.id }, type: 'other' }]);
        mocks.remote.mockReturnValue([{ providerType: 'other' }]);
        await tick(q);
        expect(mocks.trigger).toHaveBeenCalledTimes(4);
    });
});
