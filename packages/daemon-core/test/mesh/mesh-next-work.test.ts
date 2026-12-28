import { describe, expect, it } from 'vitest';
import { decideNextWork } from '../../src/mesh/mesh-next-work.js';
import type { MeshWorkQueueEntry } from '../../src/mesh/mesh-work-queue-types.js';
import type { MissionItemRecord } from '../../src/mesh/mesh-mission-items-store.js';

const task: MeshWorkQueueEntry = {
    meshId: 'mesh', missionId: 'mission', id: 'task', status: 'failed', message: 'Investigate',
    thinkingLevel: 'low', thinkingLevelSource: 'preset', createdAt: '', updatedAt: '',
};
const evidence: MissionItemRecord = {
    meshId: 'mesh', missionId: 'mission', id: 'assessment', kind: 'evidence', state: 'open',
    text: 'Technical failure: insufficient effort. New safe approach: inspect artifact trace-1',
    refs: [{ kind: 'task', value: 'task' }, { kind: 'artifact', value: 'trace-1' }],
    createdAt: new Date(101).toISOString(), updatedAt: '',
};
const input = { task, terminalAt: 100, reason: 'worker_reported', items: [evidence], maxRetries: 3,
    verifiedFailure: { attemptNo: 0, hasNewArtifact: (id: string) => id === 'trace-1' } };

describe('durable next work', () => {
    it.each([
        ['source_missing', 'hold'], ['approval_required', 'hold'], ['provider_usage_limit_exceeded', 'quota'],
        ['provider_quota_exhausted', 'quota'], ['session_dead', 'disconnect'], ['runtime_disconnect', 'disconnect'],
        ['unknown', 'stop'],
    ])('never recommends effort for %s', (reason, kind) => {
        expect(decideNextWork({ ...input, reason })).toEqual({ kind });
    });

    it('holds blocked tasks and open decisions even with a new assessment', () => {
        expect(decideNextWork({ ...input, task: { ...task, status: 'blocked' } })).toEqual({ kind: 'hold' });
        expect(decideNextWork({ ...input, items: [evidence, { ...evidence, kind: 'decision' }] })).toEqual({ kind: 'hold' });
    });

    it('requires fresh linked technical evidence and a new safe approach', () => {
        for (const change of [{ text: 'insufficient effort' }, { text: evidence.text.replace('inspect artifact trace-1', 'try the same thing again') },
            { refs: [] }, { refs: evidence.refs.slice(0, 1) }, { createdAt: new Date(99).toISOString() }]) {
            expect(decideNextWork({ ...input, items: [{ ...evidence, ...change }] })).toEqual({ kind: 'stop' });
        }
        expect(decideNextWork({ ...input, task: { ...task, inputArtifactIds: ['trace-1'] } })).toEqual({ kind: 'stop' });
    });

    it('recommends at most one step and bounds retries even under larger policy limits', () => {
        const first = decideNextWork(input);
        if (first.kind !== 'recommend') throw new Error('expected recommendation');
        expect(first.effort).toBe('medium');
        expect(decideNextWork({ ...input, spent: new Set(first.edges) })).toEqual({ kind: 'repeat' });
        expect(decideNextWork({ ...input, verifiedFailure: undefined })).toEqual({ kind: 'stop' });
        expect(decideNextWork({ ...input, verifiedFailure: { ...input.verifiedFailure, attemptNo: 1 } })).toEqual({ kind: 'exhausted' });
        expect(decideNextWork({ ...input, task: { ...task, thinkingLevel: 'medium' } })).toMatchObject({ effort: 'high' });
        expect(decideNextWork({ ...input, task: { ...task, requeueCount: 1 } })).toEqual({ kind: 'exhausted' });
        expect(decideNextWork({ ...input, maxRetries: 0 })).toEqual({ kind: 'exhausted' });
        for (const change of [{ thinkingLevel: 'high' }, { thinkingLevelSource: 'explicit' as const }, { thinkingLevelSource: undefined }]) {
            expect(decideNextWork({ ...input, task: { ...task, ...change } })).toEqual({ kind: 'technical' });
        }
    });

    it('ignores linked, closed and owner-only work and bounds discovery', () => {
        const completed = { ...input, task: { ...task, status: 'completed' as const } };
        const item = { ...evidence, kind: 'remaining' as const, refs: [] };
        expect(decideNextWork({ ...completed, items: [
            { ...item, refs: evidence.refs }, { ...item, state: 'done' }, { ...item, kind: 'live_check' },
        ] })).toEqual({ kind: 'completed' });
        const items = Array.from({ length: 20 }, (_, n) => ({ ...item, id: String(n) }));
        const result = decideNextWork({ ...completed, items });
        if (result.kind !== 'discover') throw new Error('expected discovery');
        expect(result.itemIds).toHaveLength(12);
        expect(decideNextWork({ ...completed, items: items.reverse(), spent: new Set(result.edges) })).toEqual({ kind: 'repeat' });
    });
});
