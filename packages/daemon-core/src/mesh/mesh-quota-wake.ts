import type { MeshNodeFactsProviderQuota } from '@adhdev/mesh-shared';
import { WEEKLY_WINDOW_MINUTES } from '../quota/types.js';
import { quotaAccountLineage } from '../quota/account-lineage.js';
import { CODEX_SAMPLE_MAX_AGE, codexPacingBlock } from '../quota/codex-pacing.js';
import { cliRateLimitHoldActive, readCliRateLimitEvidence } from '../quota/exhaustion-hold.js';
import { readQuotaCache } from '../quota/refresh.js';
import { isLocalAutoLaunchNode } from './mesh-candidacy-predicates.js';
import type { DaemonComponents } from '../boot/daemon-components.js';
import type { LocalMeshEntry } from '../repo-mesh-types.js';
import type { MeshRuntimeStore } from './mesh-runtime-store.js';

type Wake = number | 'measurement' | 'scan';
// Rebuild from the account-checked persisted quota snapshot after restart.
// refresh.ts replaces entries on new observations, including account changes.
// No second file, account identifiers on disk, or timers surviving a route change.
const plans = new WeakMap<MeshNodeFactsProviderQuota, Wake>();

function plan(q: MeshNodeFactsProviderQuota): Wake {
    const held = codexPacingBlock(q, q.updatedAt);
    if (held && !held.resetsAt) return 'measurement';
    let until = held?.resetsAt ?? 0;
    const session = q.session;
    if (session) {
        const used = session.usedPercent;
        if (!Number.isFinite(used) || used < 0 || used > 100) return 'measurement';
        if (session.resetsAt != null && (!Number.isSafeInteger(session.resetsAt) || session.resetsAt <= q.updatedAt)) return 'measurement';
        if (used === 100) {
            const reset = session.resetsAt;
            if (!reset) return 'measurement';
            until = Math.max(until, reset);
        }
    }
    const cli = readCliRateLimitEvidence(q);
    if (cli && cliRateLimitHoldActive(cli, q)) {
        if (!cli.resetsAt || !Number.isSafeInteger(cli.resetsAt)) return 'measurement';
        until = Math.max(until, cli.resetsAt);
    }
    return until || 'scan';
}

// A deadline allows revalidation only. Even a still-fresh pre-opening
// snapshot must be replaced by the independent refresh loop before a scan.
export function codexQueueWake(q: MeshNodeFactsProviderQuota | undefined, now: number): Wake {
    if (!q || q.provider !== 'codex-cli' || q.status !== 'ok' || q.metadata?.lineageUncertain
        || q.weekly?.windowMinutes !== WEEKLY_WINDOW_MINUTES
        || quotaAccountLineage(q.metadata?.accountLineage).kind !== 'account'
        || !Number.isSafeInteger(q.updatedAt) || q.updatedAt <= 0 || q.updatedAt > now) return 'measurement';
    let wake = plans.get(q);
    if (wake === undefined) {
        wake = plan(q);
        plans.set(q, wake);
    }
    if (typeof wake === 'number') return wake > now ? wake : 'measurement';
    if (now - q.updatedAt > CODEX_SAMPLE_MAX_AGE || (q.weekly?.resetsAt ?? 0) <= now
        || (q.session?.resetsAt != null && q.session.resetsAt <= now)) return 'measurement';
    return wake;
}

// Only suppress the periodic pending scan when all routes share this one
// local account. Inline nodes and attached sessions can add independent routes.
export function deferLocalCodexScan(components: DaemonComponents, mesh: LocalMeshEntry, store: MeshRuntimeStore): boolean {
    const node = mesh.nodes?.[0];
    const policy = node?.policy;
    if (!node || mesh.nodes.length !== 1 || !policy?.slots?.length || !policy.providerPriority?.length
        || policy.slots.some(slot => slot.provider !== 'codex-cli')
        || policy.providerPriority.some(provider => provider !== 'codex-cli')) return false;
    if (codexQueueWake(readQuotaCache()?.['codex-cli'], Date.now()) === 'scan') return false;
    if (!isLocalAutoLaunchNode(node) || !components.router) return false;
    const cached = components.router.getCachedInlineMesh(mesh.id);
    if (cached?.nodes?.some((other: { id: string }) => other.id !== node.id)) return false;
    if (store.getRemoteIdleSessions(mesh.id).length) return false;
    return !components.instanceManager.getByCategory('cli').some(inst => {
        const settings = (inst as { settings?: { meshNodeFor?: string } }).settings;
        if (settings && settings.meshNodeFor?.trim() !== mesh.id) return false;
        // An attached session outside the configured slots still gets a turn.
        return (inst as { type?: string }).type !== 'codex-cli';
    });
}
