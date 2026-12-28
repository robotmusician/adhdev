import { createHash } from 'node:crypto';
import type { MissionItemRecord } from './mesh-mission-items-store.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';

type Evidence = {
    task: MeshWorkQueueEntry;
    reason: string;
    terminalAt: number;
    items: MissionItemRecord[];
    maxRetries: number;
    previous?: string;
};

type Decision =
    | { kind: 'hold' | 'quota' | 'disconnect' | 'stop' | 'repeat' | 'exhausted' | 'completed' | 'technical' }
    | { kind: 'discover'; marker: string; itemIds: string[] }
    | { kind: 'recommend'; marker: string; evidenceId: string; effort: 'medium' | 'high' };

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Advisory only. No clock, attempt nonce, session id or retry counter in the evidence key. */
export function decideNextWork({ task, reason, terminalAt, items, maxRetries, previous }: Evidence): Decision {
    const open = items.filter(i => i.missionId === task.missionId && i.meshId === task.meshId && i.state === 'open');
    const code = task.hold?.reason ?? task.parked?.reason ?? reason;
    if (/quota|usage_limit|rate_limit|billing_failed/.test(code)) return { kind: 'quota' };
    if (task.status === 'blocked' || task.hold || task.parked || task.stageState?.blockedReason
        || /approval|checkpoint|source_|auth_failed/.test(code) || open.some(i => i.kind === 'decision')) {
        return { kind: 'hold' };
    }
    if (/disconnect|session_(exit|dead|error)|writer_unreachable|transport_error|worker_absent/.test(code)) {
        return { kind: 'disconnect' };
    }
    if (task.status === 'completed') {
        // A task link already accounts for an item. Never infer more work from a goal or summary.
        const eligible = open.filter(i => i.kind === 'remaining' && i.text.trim()
            && !i.refs.some(r => r.kind === 'task')).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 12);
        if (!eligible.length) return { kind: 'completed' };
        const marker = 'next:v1:' + digest([task.missionId, eligible.map(i => [
            i.id, i.text.trim(), i.refs.map(r => [r.kind, r.value]).sort(),
        ])]);
        return marker === previous ? { kind: 'repeat' }
            : { kind: 'discover', marker, itemIds: eligible.map(i => i.id) };
    }
    if (task.status !== 'failed' || reason !== 'worker_reported' || !Number.isFinite(terminalAt)) return { kind: 'stop' };

    // A failed report alone says nothing about effort. Require a subsequent, task-linked
    // technical assessment; never interpret arbitrary worker summaries as retry instructions.
    // Limit the first supported approach to read-only inspection of a newly referenced
    // artifact. Free-form claims that a proposed command is safe are not sufficient.
    const assessment = open.find(i => {
        if (i.kind !== 'evidence' || !(Date.parse(i.createdAt) > terminalAt)
            || !i.refs.some(r => r.kind === 'task' && r.value === task.id)) return false;
        const artifact = /^Technical failure: insufficient effort\. New safe approach: inspect artifact ([\w-]+)$/i.exec(i.text.trim())?.[1];
        return artifact && !task.inputArtifactIds?.includes(artifact)
            && i.refs.some(r => r.kind === 'artifact' && r.value === artifact);
    });
    if (!assessment) return { kind: 'stop' };
    const marker = 'retry:v1:' + digest([task.missionId, task.id]);
    if (marker === previous) return { kind: 'repeat' };
    if ((task.requeueCount ?? 0) >= Math.min(1, task.maxRetries ?? 1, maxRetries)) return { kind: 'exhausted' };
    // Unmarked legacy levels count as explicit, just as they do during assignment.
    if (task.thinkingLevelSource !== 'preset') return { kind: 'technical' };
    const effort = task.thinkingLevel === 'low' ? 'medium' : task.thinkingLevel === 'medium' ? 'high' : undefined;
    return effort ? { kind: 'recommend', marker, evidenceId: assessment.id, effort } : { kind: 'technical' };
}
