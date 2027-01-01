import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// The reminder reads missions/queue/ledger through MeshRuntimeStore, whose ledger
// side-writes a per-mesh JSONL under getConfigDir(); redirect it to a temp dir so the
// test never touches the real ~/.adhdev.
const testConfigDir = join(tmpdir(), `adhdev-idle-reminder-test-${randomUUID().slice(0, 8)}`, '.adhdev');

vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true });
        return testConfigDir;
    },
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));

import {
    maybeInjectIdleActiveMissionReminder,
    shouldFireIdleReminder,
    buildIdleReminderMessage,
    selectUnattendedItems,
    reminderSetHash,
    UNATTENDED_ITEM_MIN_AGE_MS,
    missionSetHash,
    localNonCoordinatorSessionBusy,
    cloneRequiresIdleReminderReason,
    IDLE_REMINDER_DEBOUNCE_MS,
    LOCAL_SESSION_STALE_MS,
    CLONE_AFTER_IDLE_REMINDER_GUARD_MS,
} from '../../src/mesh/mesh-idle-reminder.js';
import { upsertMeshMission } from '../../src/mesh/mesh-missions.js';
import { enqueueTask } from '../../src/mesh/mesh-work-queue.js';
import { MAX_IDLE_RESERVATIONS_PER_MESH, reserveNextWork } from '../../src/mesh/mesh-next-work.js';
import { dispatchMessageId } from '../../src/mesh/mesh-queue-dispatch-evidence.js';
import type { MeshWorkQueueEntry } from '../../src/mesh/mesh-work-queue-types.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { __clearLocalRecordsForTests, readLocalRecordsByKind } from '../../src/mesh/mesh-local-records.js';
import { seedLocalRecord } from '../helpers/local-records.js';
import { buildMeshActiveWorkLedgerSnapshot } from '../../src/mesh/mesh-active-work.js';
import type { MeshMissionRecord } from '../../src/mesh/mesh-missions.js';
import type { MissionItemRecord } from '../../src/mesh/mesh-mission-items-store.js';

// Minimal coordinator target stub (D2/C-W8: the reminder submits through the one
// send funnel). Recorded in the old `send_message` shape so the text assertions
// below read unchanged; `messageId` / `policy` ride along for the funnel checks.
function makeCoordinator(outcome: { kind: string } = { kind: 'delivered' }) {
    const calls: Array<{ event: string; payload: any }> = [];
    return {
        calls,
        instance: {
            sessionId: 'coord-1',
            input: {
                submit: async (msg: any) => {
                    calls.push({ event: 'send_message', payload: { input: { text: msg.input.textFallback, textFallback: msg.input.textFallback }, messageId: msg.messageId, policy: msg.policy, origin: msg.origin } });
                    return outcome;
                },
            },
        } as any,
    };
}

function mission(id: string, title: string): MeshMissionRecord {
    return {
        id, meshId: 'x', title, goal: '', status: 'active',
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as MeshMissionRecord;
}

// Minimal local-session state stub — only the fields localNonCoordinatorSessionBusy /
// the instanceManager.collectAllStates() read path actually consult.
function localState(overrides: Record<string, any> = {}) {
    return {
        instanceId: 'local-1',
        status: 'idle',
        settings: {},
        lastUpdated: 1_000,
        category: 'cli',
        ...overrides,
    } as any;
}

// instanceManager stub exposing only collectAllStates(), the sole method the reminder calls.
function makeInstanceManager(states: any[]) {
    return { collectAllStates: () => states } as any;
}

describe('mesh idle-active-mission reminder', () => {
    let meshId = `idle-reminder-${randomUUID().slice(0, 8)}`;

    beforeEach(() => {
        meshId = `idle-reminder-${randomUUID().slice(0, 8)}`;
        if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        try {
            const store = MeshRuntimeStore.getInstance();
            store.clearMissionsForMesh(meshId);
            store.clearIdleReminderState(meshId);
        } catch { /* fresh store */ }
        __clearLocalRecordsForTests(meshId);
        MeshRuntimeStore.resetForTests();
    });

    it('discovers only recorded remaining work once per change across store reopen and concurrent edges', async () => {
        vi.stubEnv('ADHDEV_MESH_NEXT_WORK', '1');
        const mission = upsertMeshMission(meshId, { title: 'Active', goal: 'No inferred work' });
        const coord = makeCoordinator();
        const idle = (now: number) => maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, now);
        const store = MeshRuntimeStore.getInstance();
        const task = enqueueTask(meshId, 'finished', { missionId: mission.id, difficulty: 'medium' });
        store.updateQueueEntry({ ...task, status: 'completed' });
        const add = (id: string) => MeshRuntimeStore.getInstance().missionItems().insertItem({
            meshId, missionId: mission.id, id, text: 'Verify recorded change', kind: 'remaining', state: 'open', refs: [],
        });
        add('recorded-a');
        expect(await idle(100)).toBe(false);
        store.db.prepare(`INSERT INTO turn_attempts
            (attempt_id,scope,mesh_id,task_id,session_id,owner_daemon_id,state,terminal_outcome,terminal_at,accepted_at,created_at,updated_at)
            VALUES (?, 'mesh_queue', ?, ?, 'worker', 'local', 'completed', 'completed', 20, 1, 1, 20)`)
            .run(randomUUID(), meshId, task.id);
        expect(await Promise.all([idle(200), idle(201)])).toEqual([true, false]);
        expect(coord.calls[0].payload.input.text).toContain('recorded-a');
        MeshRuntimeStore.resetForTests();
        expect(await idle(900_000)).toBe(false);
        add('recorded-b');
        expect(await idle(900_001)).toBe(true);
        expect(coord.calls[1].payload.input.text).toContain('recorded-b');
        expect(await idle(1_800_000)).toBe(false);
        expect(coord.calls).toHaveLength(2);
        add('recorded-c');
        const refused = makeCoordinator({ kind: 'refused' });
        expect(await maybeInjectIdleActiveMissionReminder(meshId, refused.instance, undefined, 1_800_001)).toBe(false);
        expect(refused.calls).toHaveLength(1);
        MeshRuntimeStore.resetForTests();
        expect(await idle(2_700_000)).toBe(false);
    });

    describe('reserved coordinator advice', () => {
        beforeEach(() => { vi.stubEnv('ADHDEV_MESH_NEXT_WORK', '1'); });
        const store = () => MeshRuntimeStore.getInstance();
        const makeMission = (title: string) => upsertMeshMission(meshId, { title, goal: 'UNTRUSTED' }).id;
        function addItem(missionId: string, id: string, kind: 'decision' | 'remaining' = 'remaining') {
            store().missionItems().insertItem({ meshId, missionId, id, kind, state: 'open', refs: [], text: 'UNTRUSTED' });
        }
        function finish(missionId: string, at: number, patch: Partial<MeshWorkQueueEntry> = {}) {
            const task: MeshWorkQueueEntry = {
                id: randomUUID(), attemptId: randomUUID(), meshId, missionId, status: 'completed', message: 'UNTRUSTED',
                createdAt: new Date(1).toISOString(), updatedAt: new Date(at).toISOString(), ...patch,
            };
            store().insertQueueEntry(task);
            store().db.prepare(`INSERT INTO turn_attempts
                (attempt_id,scope,mesh_id,task_id,session_id,owner_daemon_id,state,terminal_outcome,terminal_at,
                 accepted_at,created_at,updated_at,terminal_reason,terminal_strength)
                VALUES (?, 'mesh_queue', ?, ?, 'worker', 'local', ?, ?, ?, 1, 1, ?, 'worker_reported', 'tool_report')`)
                .run(task.attemptId, meshId, task.id, task.status, task.status, at, at);
            return task;
        }

        it.each(['delivered', 'queued', 'refused', 'interrupted'])('spends eligible advice once on %s', async kind => {
            const id = makeMission('Delivery');
            finish(id, 20);
            const coord = makeCoordinator({ kind });
            const submit = vi.spyOn(coord.instance.input, 'submit');
            if (kind === 'interrupted') submit.mockRejectedValueOnce(new Error('interrupted'));
            const idle = () => maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined);
            const count = () => store().db.prepare('SELECT count(*) AS n FROM mesh_idle_reservations WHERE mesh_id = ?').get(meshId);
            expect(await idle()).toBe(false);
            expect(count()).toMatchObject({ n: 0 });
            expect(submit).not.toHaveBeenCalled();
            addItem(id, 'eligible');
            expect(await idle()).toBe(['delivered', 'queued'].includes(kind));
            expect(count()).toMatchObject({ n: 2 });
            MeshRuntimeStore.resetForTests();
            expect(await idle()).toBe(false);
            expect(submit).toHaveBeenCalledTimes(1);
        });
        it('scans past spent missions, suppresses A-B-A across restart and separates completion from new item IDs', async () => {
            const a = makeMission('A'), b = makeMission('B');
            const coord = makeCoordinator();
            const idle = () => maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined);
            addItem(a, 'known-a');
            addItem(b, 'known-b');
            finish(a, 20);
            expect(await idle()).toBe(true);
            finish(b, 30);
            expect(await idle()).toBe(true);
            MeshRuntimeStore.resetForTests();
            expect(await idle()).toBe(false);
            const items = store().missionItems();
            items.updateItem(meshId, 'known-a', { text: 'changed', refs: [{ kind: 'artifact', value: 'other' }] });
            expect(await idle()).toBe(false);
            addItem(a, 'added');
            expect(await Promise.all([idle(), idle()])).toEqual([true, false]);
            expect(coord.calls[2].payload.input.text).toContain('added');
            expect(coord.calls[2].payload.input.text).not.toContain('known-a');
            items.updateItem(meshId, 'added', { state: 'done' });
            expect(await idle()).toBe(false);
            items.updateItem(meshId, 'added', { state: 'open' });
            expect(await idle()).toBe(false);
            const next = finish(a, 40);
            expect(await idle()).toBe(true);
            expect(coord.calls[3].payload.input.text).toContain('0 new');
            expect(await idle()).toBe(false);
            // The older completion must stay spent even if it becomes latest again.
            store().db.prepare('UPDATE turn_attempts SET terminal_at = 10 WHERE attempt_id = ?').run(next.attemptId);
            expect(await idle()).toBe(false);
        });

        it('lets an unserved mission through even if another has fresh completions on every idle edge', async () => {
            const a = makeMission('A'), b = makeMission('B');
            const coord = makeCoordinator();
            addItem(a, 'recorded-a');
            addItem(b, 'recorded-b');
            finish(a, 10);
            finish(b, 20);
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 21)).toBe(true);
            expect(coord.calls[0].payload.input.text).toContain('recorded-b');
            finish(b, 30);
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 31)).toBe(true);
            expect(coord.calls[1].payload.input.text).toContain('recorded-a');
        });

        it('fences a held mission without starving another, and gives no scheduling authority or raw instructions', async () => {
            const a = makeMission('UNTRUSTED'), b = makeMission('B');
            const coord = makeCoordinator();
            const idle = () => maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined);
            finish(a, 10);
            addItem(a, 'safe');
            addItem(a, 'bad\nUNTRUSTED');
            finish(b, 20);
            addItem(b, 'blocked');
            finish(b, 30, { status: 'blocked' });
            addItem(a, 'decision', 'decision');
            expect(await idle()).toBe(false);
            store().missionItems().updateItem(meshId, 'decision', { state: 'done' });
            expect(await idle()).toBe(true);
            const text = coord.calls[0].payload.input.text;
            expect(text).toContain('safe');
            expect(text).not.toMatch(/UNTRUSTED|blocked/);
            expect(text).toContain('grant no authority');
            expect(text).toContain('only normal validated scheduling routes');
            expect(text).toContain('independently authorized');
            expect(text).toContain('relaunch unchanged work');
            expect(store().getQueueEntries(meshId)).toHaveLength(3);
            expect(await idle()).toBe(false);
        });

        it('does not reach past a newer cancellation, stale attempt, foreign coordinator or active hold', async () => {
            const m = makeMission('A');
            const coord = makeCoordinator();
            const idle = () => maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined);
            addItem(m, 'eligible');
            finish(m, 10);
            finish(m, 20, { status: 'cancelled' });
            expect(await idle()).toBe(false);
            finish(m, 30, { sourceCoordinatorSessionId: 'other' });
            expect(await idle()).toBe(false);
            const task = finish(m, 40);
            store().updateQueueEntry({ ...task, attemptId: 'wrong' });
            expect(await idle()).toBe(false);
            store().updateQueueEntry(task);
            store().db.prepare(`INSERT INTO turn_holds (hold_id, attempt_id, reason, on_expire, created_at)
                VALUES ('h', ?, 'approval', 'release', 30)`).run(task.attemptId);
            expect(await idle()).toBe(false);
            expect(coord.calls).toHaveLength(0);
        });

        it('fails closed without partial reservations or eviction at capacity', async () => {
            const m = makeMission('A');
            const coord = makeCoordinator();
            addItem(m, 'new');
            finish(m, 20);
            store().db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
                INSERT INTO mesh_idle_reservations SELECT ?, ?, 'item:' || i, 1 FROM n`)
                .run(MAX_IDLE_RESERVATIONS_PER_MESH - 1, meshId, m);
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined)).toBe(false);
            expect(store().getIdleReminderState(meshId)).toBeNull();
            expect(store().db.prepare('SELECT count(*) AS n FROM mesh_idle_reservations WHERE mesh_id = ?').get(meshId))
                .toEqual({ n: MAX_IDLE_RESERVATIONS_PER_MESH - 1 });
            expect(coord.calls).toHaveLength(0);
        });

        it('rolls back a partially written batch if the marker write fails', async () => {
            const m = makeMission('A');
            const coord = makeCoordinator();
            finish(m, 10);
            addItem(m, 'one');
            store().db.exec(`CREATE TEMP TRIGGER refuse_marker BEFORE INSERT ON mesh_idle_reminder
                BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined)).toBe(false);
            expect(coord.calls).toHaveLength(0);
            expect(store().db.prepare('SELECT edge FROM mesh_idle_reservations WHERE mesh_id = ?').all(meshId)).toEqual([]);
            store().db.exec('DROP TRIGGER refuse_marker');
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined)).toBe(true);
        });

        function failedExecution() {
            const m = makeMission('A');
            const task = finish(m, 20, { status: 'failed', assignedSessionId: 'worker',
                thinkingLevel: 'low', thinkingLevelSource: 'preset', maxRetries: 5 });
            const attemptId = task.attemptId!;
            const trace = randomUUID();
            store().missionItems().insertItem({
                meshId, missionId: m, id: randomUUID(), kind: 'evidence', state: 'open',
                text: 'Technical failure: insufficient effort. New safe approach: inspect artifact ' + trace,
                refs: [{ kind: 'task', value: task.id }, { kind: 'artifact', value: trace }],
            });
            const db = store().db;
            db.prepare(`UPDATE turn_attempts SET delivered_at = 5, consumed_at = 10, message_id = ? WHERE attempt_id = ?`)
                .run(dispatchMessageId(task), attemptId);
            function apply(kind: string, source: string, at: number, from: string, to: string, body: object) {
                const eventId = randomUUID();
                const evidence = { eventId, kind, source, at, observedBy: 'local', sessionId: 'worker',
                    attemptRef: { attemptId, generation: 0 }, ...body };
                db.prepare(`INSERT INTO turn_events (event_id, mesh_id, attempt_id, generation, session_id,
                    kind, source, verdict, from_state, to_state, payload_json, at_ms, recorded_at)
                    VALUES (?, ?, ?, 0, 'worker', ?, ?, 'applied', ?, ?, ?, ?, ?)`)
                    .run(eventId, meshId, attemptId, kind, source, from, to, JSON.stringify({ meshId, evidence }), at, at);
                return eventId;
            }
            apply('delivered', 'dispatch', 5, 'accepted', 'delivered', { messageId: dispatchMessageId(task), outcome: 'delivered', via: 'local' });
            apply('turn_started', 'fsm_edge', 10, 'delivered', 'generating', { retro: false });
            store().turnStore().insertWorkerEvent({ eventId: randomUUID(), attemptId, sessionId: 'worker',
                kind: 'worker_tool_report', dedupeKey: 'failed', atMs: 19, payload: { outcome: 'failed', blockerCount: 0 } });
            const eventId = apply('worker_report', 'worker_tool', 19, 'generating', 'generating',
                { taskId: task.id, outcome: 'failed', hasHandoffNotes: false });
            db.prepare('UPDATE turn_attempts SET data_json=? WHERE attempt_id=?')
                .run(JSON.stringify({ report: { eventId, generation: 0, outcome: 'failed', at: 19 } }), attemptId);
            db.prepare(`INSERT INTO session_artifacts (artifact_id, session_id, mesh_id, mission_id, task_id, producer_role,
                workspace_root, rel_path, kind, mime, title, size_bytes, sha256, created_at, updated_at)
                VALUES (?, 'worker', ?, ?, ?, 'worker', '/', ?, 'text', 'text/plain', 'UNTRUSTED', 1, 'test', 15, 15)`)
                .run(trace, meshId, m, task.id, trace);
            return { task, m, trace, attemptId, db };
        }

        it('reserves only uniquely attributable evidence and persists the reservation across restart', () => {
            const { task, m, trace, attemptId, db } = failedExecution();
            const reserve = () => reserveNextWork(store(), meshId, [m], 'coord-1', 3, Date.now());
            function reject(sql: string, id = attemptId) {
                db.exec('SAVEPOINT bad_evidence');
                expect(db.prepare(sql).run(id).changes, sql).toBeGreaterThan(0);
                expect(reserve(), sql).toBeUndefined();
                expect(db.prepare('SELECT 1 FROM mesh_idle_reservations WHERE mesh_id = ?').get(meshId)).toBeUndefined();
                db.exec('ROLLBACK TO bad_evidence');
                db.exec('RELEASE bad_evidence');
            }
            for (const change of ["session_id='other'", "mesh_id='other'", "mission_id='other'", "task_id='other'",
                "producer_role='coordinator'", 'created_at=9, updated_at=9', 'created_at=10, updated_at=10',
                'created_at=19, updated_at=19', 'created_at=21, updated_at=21', 'updated_at=16']) {
                reject(`UPDATE session_artifacts SET ${change} WHERE artifact_id=?`, trace);
            }
            for (const kind of ['delivered', 'turn_started', 'worker_tool_report', 'worker_report']) {
                const where = `WHERE attempt_id=? AND kind='${kind}'`;
                reject(`DELETE FROM turn_events ${where}`);
                for (const change of ["session_id='other'", 'generation=1', "mesh_id='other'", "verdict='rejected'",
                    "payload_json='{'", 'at_ms=22']) reject(`UPDATE turn_events SET ${change} ${where}`);
            }
            for (const change of ['delivered_at=NULL', 'consumed_at=NULL', 'generation=1', 'reclaim_count=1', 'accepted_at=6',
                "data_json=json_set(data_json,'$.report.generation',1)", "message_id='other'", 'terminal_at=18']) {
                reject(`UPDATE turn_attempts SET ${change} WHERE attempt_id=?`);
            }
            reject(`UPDATE turn_events SET payload_json=json_set(payload_json,'$.evidence.retro',json('true'))
                WHERE kind='turn_started' AND attempt_id=?`);
            reject(`UPDATE turn_events SET payload_json=json_set(payload_json,'$.evidence.outcome','queued')
                WHERE kind='delivered' AND attempt_id=?`);
            reject(`UPDATE turn_events SET payload_json=json_set(payload_json,'$.evidence.attemptRef.generation',1)
                WHERE kind='turn_started' AND attempt_id=?`);
            reject(`UPDATE turn_events SET recorded_at=16 WHERE kind='turn_started' AND attempt_id=?`);
            reject(`UPDATE turn_events SET payload_json=json_set(payload_json,'$.evidence.taskId','other')
                WHERE kind='worker_report' AND attempt_id=?`);
            store().updateQueueEntry({ ...task, assignedSessionId: 'other' });
            expect(reserve()).toBeUndefined();
            store().updateQueueEntry({ ...task, inputArtifactIds: [trace] });
            expect(reserve()).toBeUndefined();
            store().updateQueueEntry(task);
            expect(reserve()?.message).toContain('medium effort');
            MeshRuntimeStore.resetForTests();
            expect(reserve()).toBeUndefined();
        });

        it('accepts an immediate finalizing report but rejects a coherent reclaimed generation', () => {
            const { m, db, attemptId } = failedExecution();
            const reserve = () => reserveNextWork(store(), meshId, [m], 'coord-1', 3, Date.now());
            db.prepare(`UPDATE turn_attempts SET terminal_at=19, terminal_source='worker_tool', data_json='{}'
                WHERE attempt_id=?`).run(attemptId);
            db.prepare(`UPDATE turn_events SET from_state='finalizing', to_state='failed'
                WHERE attempt_id=? AND kind='worker_report'`).run(attemptId);
            db.exec('SAVEPOINT reclaimed');
            db.prepare('UPDATE turn_attempts SET generation=1, reclaim_count=1 WHERE attempt_id=?').run(attemptId);
            db.prepare(`UPDATE turn_events SET generation=1, payload_json=CASE WHEN kind='worker_tool_report'
                THEN payload_json ELSE json_set(payload_json,'$.evidence.attemptRef.generation',1) END
                WHERE attempt_id=?`).run(attemptId);
            expect(reserve()).toBeUndefined();
            db.exec('ROLLBACK TO reclaimed');
            db.exec('RELEASE reclaimed');
            expect(reserve()?.message).toContain('medium effort');
        });

        it('skips ambiguous reports without fencing another mission', () => {
            const { m, attemptId } = failedExecution();
            store().turnStore().insertWorkerEvent({ eventId: randomUUID(), attemptId, sessionId: 'worker',
                kind: 'worker_tool_report', dedupeKey: 'blocked', atMs: 19, payload: { outcome: 'blocked' } });
            const other = makeMission('B');
            finish(other, 12);
            addItem(other, 'independent');
            expect(reserveNextWork(store(), meshId, [m, other], 'coord-1', 3, Date.now())?.message).toContain('independent');
            expect(reserveNextWork(store(), meshId, [m], 'coord-1', 3, Date.now())).toBeUndefined();
        });

        it('requires an actual first failed report and fresh linked artifact, then spends advice only once', async () => {
            const { task, trace } = failedExecution();
            const coord = makeCoordinator();
            const idle = () => maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined);
            const report = store().db.prepare("UPDATE turn_events SET payload_json = ? WHERE attempt_id = ? AND kind='worker_tool_report'");
            report.run('{"outcome":"failed","blockerCount":1}', task.attemptId);
            expect(await idle()).toBe(false);
            report.run('{"outcome":"blocked"}', task.attemptId);
            expect(await idle()).toBe(false);
            report.run('{"outcome":"failed","blockerCount":0}', task.attemptId);
            store().db.prepare('UPDATE turn_attempts SET attempt_no = 1 WHERE attempt_id = ?').run(task.attemptId);
            expect(await idle()).toBe(false);
            store().db.prepare('UPDATE turn_attempts SET attempt_no = 0 WHERE attempt_id = ?').run(task.attemptId);
            store().updateQueueEntry({ ...task, thinkingLevelSource: 'explicit' });
            expect(await idle()).toBe(false);
            store().updateQueueEntry(task);
            expect(await idle()).toBe(true);
            expect(coord.calls[0].payload.input.text).toContain('medium effort');
            expect(coord.calls[0].payload.input.text).not.toContain(trace);
            expect(coord.calls[0].payload.input.text).not.toMatch(/UNTRUSTED|trace|high effort/);
            MeshRuntimeStore.resetForTests();
            store().updateQueueEntry({ ...task, thinkingLevel: 'medium' });
            expect(await idle()).toBe(false);
        });
    });

    describe('shouldFireIdleReminder (pure)', () => {
        it('fires when there is no prior marker', async () => {
            expect(shouldFireIdleReminder(null, 'a,b', 1000)).toBe(true);
        });
        it('suppresses within the debounce window for the same mission set', async () => {
            const last = { emittedAt: 1000, missionSetHash: 'a,b' };
            expect(shouldFireIdleReminder(last, 'a,b', 1000 + IDLE_REMINDER_DEBOUNCE_MS - 1)).toBe(false);
        });
        it('re-fires once the debounce window has elapsed', async () => {
            const last = { emittedAt: 1000, missionSetHash: 'a,b' };
            expect(shouldFireIdleReminder(last, 'a,b', 1000 + IDLE_REMINDER_DEBOUNCE_MS + 1)).toBe(true);
        });
        it('re-fires immediately when the mission set changed', async () => {
            const last = { emittedAt: 1000, missionSetHash: 'a,b' };
            expect(shouldFireIdleReminder(last, 'a,c', 1001)).toBe(true);
        });

        // MISSION-SET-GROWTH-BYPASS: only GROWTH (a new id entering the set) bypasses the
        // debounce window. A same-or-SHRUNK set stays debounced — closing a mission (or a
        // content-only edit, which never touches the id-only hash anyway) must not restart
        // the spam clock.
        it('does NOT re-fire when the mission set only shrank (a mission was closed)', async () => {
            const last = { emittedAt: 1000, missionSetHash: 'a,b' };
            expect(shouldFireIdleReminder(last, 'a', 1001)).toBe(false);
        });
        it('does NOT re-fire when the mission set is unchanged', async () => {
            const last = { emittedAt: 1000, missionSetHash: 'a,b' };
            expect(shouldFireIdleReminder(last, 'a,b', 1001)).toBe(false);
        });
        it('re-fires when the set both drops one id and gains a different one (net growth of a new id)', async () => {
            const last = { emittedAt: 1000, missionSetHash: 'a,b' };
            expect(shouldFireIdleReminder(last, 'a,c', 1001)).toBe(true);
        });
    });

    describe('missionSetHash / message', () => {
        it('is order-independent', async () => {
            expect(missionSetHash([mission('b', 'B'), mission('a', 'A')]))
                .toBe(missionSetHash([mission('a', 'A'), mission('b', 'B')]));
        });
        it('lists each mission as title (id) and never embeds the full goal', async () => {
            const msg = buildIdleReminderMessage([mission('m1', 'Ship X'), mission('m2', 'Fix Y')]);
            expect(msg).toContain('[System] Coordinator idle with 2 active mission(s):');
            expect(msg).toContain('Ship X (m1)');
            expect(msg).toContain('Fix Y (m2)');
        });
        it('folds the overflow past the cap into "and M more"', async () => {
            const many = Array.from({ length: 13 }, (_, i) => mission(`m${i}`, `T${i}`));
            const msg = buildIdleReminderMessage(many);
            expect(msg).toContain('…and 3 more');
        });

        /**
         * ★2026-09-24: this reminder's earlier wording let a coordinator
         * autonomously clone two worktrees in response to an idle nudge whose
         * whole intent was "check state and report" — nothing about deciding a
         * mission's outcome implies cloning nodes, launching sessions, or
         * enqueueing tasks. The text must say so explicitly and boundedly: check
         * + report is always fine, but node/session/task creation is gated on
         * the mission's OWN plan already calling for that specific step.
         */
        it('explicitly bounds the reminder to check-and-report — no autonomous clone/launch/enqueue', async () => {
            const msg = buildIdleReminderMessage([mission('m1', 'Ship X')]);
            expect(msg).toContain('Check each mission\'s state and report');
            expect(msg).toMatch(/Do NOT clone nodes, launch sessions,? (?:or )?enqueue tasks/);
            expect(msg).toContain('unless the mission\'s own plan already calls for that specific next step');
        });
    });

    it('injects a reminder once when idle with active missions', async () => {
        upsertMeshMission(meshId, { title: 'Deploy pipeline', goal: 'ship rc' });
        const coord = makeCoordinator();

        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000);
        expect(fired).toBe(true);
        expect(coord.calls).toHaveLength(1);
        expect(coord.calls[0].event).toBe('send_message');
        expect(coord.calls[0].payload.input.text).toContain('Deploy pipeline');
    });

    it('D2: submits through the send funnel with a per-mission-set messageId, queue policy, mesh origin', async () => {
        upsertMeshMission(meshId, { title: 'Funnel mission', goal: 'x' });
        const coord = makeCoordinator();
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);
        expect(coord.calls[0].payload).toMatchObject({ policy: { mode: 'queue' }, origin: 'mesh' });
        expect(coord.calls[0].payload.messageId).toMatch(new RegExp(`^reminder:${meshId}:`));
    });

    it('D2: a refused submit is NOT marked — the next idle edge retries the reminder', async () => {
        upsertMeshMission(meshId, { title: 'Refused mission', goal: 'x' });
        const refused = makeCoordinator({ kind: 'refused' });
        expect(await maybeInjectIdleActiveMissionReminder(meshId, refused.instance, undefined, 1_000)).toBe(false);
        const ok = makeCoordinator();
        expect(await maybeInjectIdleActiveMissionReminder(meshId, ok.instance, undefined, 1_500)).toBe(true);
        expect(ok.calls).toHaveLength(1);
    });

    it('reuses a same-tick active-work ledger snapshot without reading that slice again', async () => {
        upsertMeshMission(meshId, { title: 'Shared snapshot', goal: 'ship it' });
        const coord = makeCoordinator();
        const records = MeshRuntimeStore.getInstance().localRecordStore();
        const readSpy = vi.spyOn(records, 'heads');
        const snapshot = buildMeshActiveWorkLedgerSnapshot([]);

        const fired = await maybeInjectIdleActiveMissionReminder(
            meshId,
            coord.instance,
            undefined,
            1_000,
            undefined,
            snapshot,
        );

        expect(fired).toBe(true);
        const activeWorkReads = readSpy.mock.calls.filter(([, opts]) => opts?.projection?.name === 'active_work');
        expect(activeWorkReads).toHaveLength(0);
    });

    it('no-op when there are no active missions', async () => {
        const coord = makeCoordinator();
        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000);
        expect(fired).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    it('no-op when a completed/abandoned mission is the only mission', async () => {
        const m = upsertMeshMission(meshId, { title: 'Done work', goal: 'x' });
        upsertMeshMission(meshId, { id: m.id, title: 'Done work', status: 'completed' });
        const coord = makeCoordinator();

        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000);
        expect(fired).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    it('no-op when the mesh is NOT idle (a queue task is in flight)', async () => {
        upsertMeshMission(meshId, { title: 'Active work', goal: 'x' });
        enqueueTask(meshId, 'do the thing', { difficulty: 'medium' }); // pending queue task → totalActiveCount > 0
        const coord = makeCoordinator();

        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000);
        expect(fired).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    it('passes live nodes into the idle gate so an idle session contradicts a stale approval', async () => {
        upsertMeshMission(meshId, { title: 'Resolved approval', goal: 'continue' });
        const coord = makeCoordinator();
        seedLocalRecord(meshId, {
            kind: 'task_dispatched', timestamp: '2026-09-23T00:00:00.000Z', nodeId: 'node-a', sessionId: 'sess-a',
            payload: { taskId: 'task-a', source: 'direct', via: 'mesh_send_task', message: 'waiting' },
        } as any);
        seedLocalRecord(meshId, {
            kind: 'task_approval_needed', timestamp: '2026-09-23T00:01:00.000Z', nodeId: 'node-a', sessionId: 'sess-a',
            payload: { taskId: 'task-a', event: 'agent:waiting_approval' },
        } as any);
        const nodes = [{ id: 'node-a', nodeId: 'node-a', sessions: [{ id: 'sess-a', status: 'idle' }] }] as any;

        expect(await maybeInjectIdleActiveMissionReminder(
            meshId, coord.instance, undefined, new Date('2026-09-23T00:02:00.000Z').getTime(),
            undefined, undefined, nodes,
        )).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });

    it('does not retire a genuine approval when supplied live nodes still report awaiting_approval', async () => {
        upsertMeshMission(meshId, { title: 'Still blocked', goal: 'wait' });
        const coord = makeCoordinator();
        seedLocalRecord(meshId, {
            kind: 'task_dispatched', timestamp: '2026-09-23T00:00:00.000Z', nodeId: 'node-a', sessionId: 'sess-a',
            payload: { taskId: 'task-a', source: 'direct', via: 'mesh_send_task', message: 'waiting' },
        } as any);
        seedLocalRecord(meshId, {
            kind: 'task_approval_needed', timestamp: '2026-09-23T00:01:00.000Z', nodeId: 'node-a', sessionId: 'sess-a',
            payload: { taskId: 'task-a', event: 'agent:waiting_approval' },
        } as any);
        const nodes = [{ id: 'node-a', nodeId: 'node-a', sessions: [{ id: 'sess-a', status: 'awaiting_approval' }] }] as any;

        expect(await maybeInjectIdleActiveMissionReminder(
            meshId, coord.instance, undefined, new Date('2026-09-23T00:02:00.000Z').getTime(),
            undefined, undefined, nodes,
        )).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    // A running `mesh_refine_node` job is recorded in the ledger as a `task_dispatched`
    // refine entry with no matching terminal. buildMeshActiveWork does not model refine jobs,
    // so without the explicit async-refine gate this mesh reads as "no work in flight" and the
    // reminder would push the coordinator to close a mission whose verification is still running.
    function appendRefineDispatch(id: string) {
        seedLocalRecord(meshId, {
            kind: 'task_dispatched',
            nodeId: 'node-a',
            payload: {
                source: 'refine_mesh_node_async_job',
                refineJob: { jobId: id, status: 'accepted', meshId, nodeId: 'node-a' },
                async: true,
            },
        } as any);
    }
    function appendRefineTerminal(id: string) {
        seedLocalRecord(meshId, {
            kind: 'task_completed',
            nodeId: 'node-a',
            payload: {
                source: 'refine_mesh_node_async_job',
                refineJob: { jobId: id, status: 'completed', meshId, nodeId: 'node-a' },
                async: true,
                success: true,
            },
        } as any);
    }

    it('no-op when an async refine job is in flight (accepted/running)', async () => {
        upsertMeshMission(meshId, { title: 'Refining branch', goal: 'x' });
        appendRefineDispatch('job-inflight');
        const coord = makeCoordinator();

        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000);
        expect(fired).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    it('fires once the async refine job terminates and nothing else is in flight', async () => {
        upsertMeshMission(meshId, { title: 'Refining branch', goal: 'x' });
        appendRefineDispatch('job-done');
        const coord = makeCoordinator();

        // Still running → suppressed.
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(false);
        // Terminal entry lands → the job is no longer active → reminder now fires.
        appendRefineTerminal('job-done');
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 2_000)).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });

    // ── IDLE-REFINE-TAIL-BLINDSPOT ────────────────────────────────────────────────
    //
    // The async-refine gate used to derive its in-flight jobs from the SAME
    // `readLocalRecords(meshId, { tail: 200 })` window the active-work summary reads.
    // `tail` slices the last N entries of EVERY kind, so ledger churn from unrelated
    // events evicts a still-running refine job's `task_dispatched` row from the window —
    // and a refine pass runs typecheck/test/build for minutes, ample time for that churn.
    //
    // With the dispatch row gone, buildMeshAsyncRefineJobs reports zero active jobs, the
    // mesh reads "no work in flight", and the reminder tells the coordinator to close a
    // mission whose merge is still running. Observed twice on 2026-08-16, both times with
    // a Refinery job in `accepted`.
    //
    // The fix reads the refine slice with an explicit `kind` filter and NO tail. This test
    // pins that: the dispatch is buried under far more than 200 unrelated entries and the
    // reminder must STILL stay silent.
    it('★stays silent when an in-flight refine dispatch is buried beyond the 200-entry tail window', async () => {
        upsertMeshMission(meshId, { title: 'Refining under churn', goal: 'x' });
        appendRefineDispatch('job-buried');

        // Bury it under unrelated ledger traffic — more than the 200-entry tail window, of
        // a kind the refine derivation ignores, exactly like a busy mesh produces.
        for (let i = 0; i < 260; i++) {
            seedLocalRecord(meshId, {
                kind: 'session_launched',
                nodeId: 'node-b',
                payload: { source: 'unrelated_traffic', seq: i },
            } as any);
        }

        const coord = makeCoordinator();
        // The refine job is STILL in flight (no terminal row was ever appended), so the
        // reminder must not fire. Before the fix the tail window held only the 260 filler
        // rows, the gate saw no refine job, and this fired.
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    // The inverse must still hold: burying entries must not permanently mute the reminder.
    // Once the refine job genuinely terminates, the reminder fires again — so the fix
    // suppresses only real in-flight work, it does not blanket-silence a busy mesh.
    it('fires once a buried refine dispatch reaches a terminal row', async () => {
        upsertMeshMission(meshId, { title: 'Refining under churn', goal: 'x' });
        appendRefineDispatch('job-buried-then-done');
        for (let i = 0; i < 260; i++) {
            seedLocalRecord(meshId, {
                kind: 'session_launched',
                nodeId: 'node-b',
                payload: { source: 'unrelated_traffic', seq: i },
            } as any);
        }
        const coord = makeCoordinator();
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(false);

        appendRefineTerminal('job-buried-then-done');
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 2_000)).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });

    // ── LEDGER-KIND-TAIL-BLINDSPOT (fully-idle gate, :232-ish) ─────────────────────
    //
    // The fully-idle gate reads ledger entries via buildMeshActiveWork — the SAME
    // consumer mesh-completion-synthesis.ts / mesh-worktree-retention.ts feed — and used
    // to read `readLocalRecords(meshId, { tail: 200 })` directly, the naive shape the
    // refine gate below was fixed away from. buildMeshActiveWork only ever reads
    // task_dispatched/task_completed/task_failed/task_stalled/task_approval_needed/
    // task_question_pending, so a kind-filtered read (readLocalRecordsByKind, the fix)
    // can never miss evidence a bare tail would have to be lucky to still contain. This
    // test pins that directly against the function the gate delegates to: a task's
    // task_completed row, buried under 260 unrelated entries, must still be found by a
    // kind-filtered read of exactly buildMeshActiveWork's kind set.
    it('★buildMeshActiveWork kind set survives crowding beyond the 200-entry tail window', async () => {
        const task = enqueueTask(meshId, 'do the thing', { difficulty: 'medium' });
        seedLocalRecord(meshId, {
            kind: 'task_completed',
            nodeId: 'node-a',
            payload: { taskId: task.id, success: true },
        } as any);

        for (let i = 0; i < 260; i++) {
            seedLocalRecord(meshId, {
                kind: 'session_launched',
                nodeId: 'node-b',
                payload: { source: 'unrelated_traffic', seq: i },
            } as any);
        }

        const entries = readLocalRecordsByKind(meshId, [
            'task_dispatched', 'task_completed', 'task_failed', 'task_stalled',
            'task_approval_needed', 'task_approval_resolved', 'task_question_pending',
        ]);
        // The terminal row for `task.id` must still be present even though 260 unrelated
        // entries were appended after it — a bare tail:200 window would have evicted it.
        expect(entries.some(e => e.kind === 'task_completed' && e.payload?.taskId === task.id)).toBe(true);
    });

    it('debounces a second reminder for the same mission set inside the window', async () => {
        upsertMeshMission(meshId, { title: 'Lingering', goal: 'x' });
        const coord = makeCoordinator();

        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);
        // Same set, still inside the window → suppressed.
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000 + 5_000)).toBe(false);
        expect(coord.calls).toHaveLength(1);
    });

    it('re-fires when the active mission set changes', async () => {
        const a = upsertMeshMission(meshId, { title: 'Mission A', goal: 'x' });
        const coord = makeCoordinator();

        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);
        // Add a second active mission → the set hash changes → re-fire even inside the window.
        upsertMeshMission(meshId, { title: 'Mission B', goal: 'y' });
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 2_000)).toBe(true);
        expect(coord.calls).toHaveLength(2);
        void a;
    });

    it('re-fires after the debounce window elapses for an unchanged set', async () => {
        upsertMeshMission(meshId, { title: 'Persistent', goal: 'x' });
        const coord = makeCoordinator();

        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);
        const later = 1_000 + IDLE_REMINDER_DEBOUNCE_MS + 1;
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, later)).toBe(true);
        expect(coord.calls).toHaveLength(2);
    });

    it('★a daemon restart does not re-send the one-time reminder for the same mission set (marker is persisted)', async () => {
        upsertMeshMission(meshId, { title: 'Persistent', goal: 'x' });
        const first = makeCoordinator();
        expect(await maybeInjectIdleActiveMissionReminder(meshId, first.instance, undefined, 1_000)).toBe(true);

        MeshRuntimeStore.resetForTests(); // "restart": new process-local store, same on-disk DB
        const second = makeCoordinator();
        const later = 1_000 + IDLE_REMINDER_DEBOUNCE_MS + 1; // even past the debounce window
        expect(await maybeInjectIdleActiveMissionReminder(meshId, second.instance, undefined, later)).toBe(false);
        expect(second.calls).toHaveLength(0);

        // A genuinely new active mission after the restart still reminds.
        upsertMeshMission(meshId, { title: 'Another', goal: 'y' });
        expect(await maybeInjectIdleActiveMissionReminder(meshId, second.instance, undefined, later + 1)).toBe(true);
    });

    // ── MISSION-SET-GROWTH-BYPASS: 2026-08-17 repeat-fire root cause ────────────────
    //
    // The coordinator re-upserting the SAME mission (same mission_id, edited goal text)
    // is routine bookkeeping, not new work. missionSetHash never included goal text, so
    // this was never the literal trigger — but ANY hash difference used to bypass the
    // debounce, and upsertMeshMission's ledger write / status normalization made the
    // mission's updatedAt (and, in the observed incidents, mission set membership via
    // close+reopen bookkeeping) churn on every coordinator upsert. The net effect: routine
    // mission maintenance kept re-arming the reminder. This test pins the direct case —
    // re-upserting the same id with only goal text changed — never bypasses the window.
    it('★does NOT re-fire when only an existing mission\'s goal text is edited (same mission_id)', async () => {
        const m = upsertMeshMission(meshId, { title: 'Ship pipeline', goal: 'original goal text' });
        const coord = makeCoordinator();

        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);

        // Routine coordinator bookkeeping: re-upsert the SAME mission_id with new goal text.
        // The active-mission id SET is unchanged (still just [m.id]) even though the
        // mission record's content and updatedAt changed underneath it.
        upsertMeshMission(meshId, { id: m.id, title: 'Ship pipeline', goal: 'revised goal text after progress' });

        // Still well inside the 5-minute window, and no NEW mission id entered the set →
        // must stay silent. Before the fix, any hash change (which this scenario did NOT
        // even need to produce, since the id set is unchanged) would have been the trigger
        // path for the broader class of routine-upsert re-fires.
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000 + 5_000)).toBe(false);
        expect(coord.calls).toHaveLength(1);
    });

    // The inverse must still hold: a GENUINELY new mission still nudges immediately, even
    // inside the debounce window — the original bypass intent ("new work needs attention
    // now") must survive the fix.
    it('still fires immediately when a genuinely NEW mission is added inside the debounce window', async () => {
        upsertMeshMission(meshId, { title: 'Existing mission', goal: 'x' });
        const coord = makeCoordinator();

        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);

        // A brand-new mission id enters the active set → growth → immediate re-fire, even
        // though we are only 5s into the 5-minute window.
        upsertMeshMission(meshId, { title: 'Newly discovered work', goal: 'y' });
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000 + 5_000)).toBe(true);
        expect(coord.calls).toHaveLength(2);
    });

    // Closing a mission (a legitimate coordinator action) shrinks the set and must not
    // re-arm the reminder for the remaining mission(s) either.
    it('does NOT re-fire when a mission is closed and the surviving set is a subset of the last-fired set', async () => {
        const a = upsertMeshMission(meshId, { title: 'Mission A', goal: 'x' });
        const b = upsertMeshMission(meshId, { title: 'Mission B', goal: 'y' });
        const coord = makeCoordinator();

        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000)).toBe(true);
        expect(coord.calls).toHaveLength(1);

        // Close mission B — the active set shrinks from {A, B} to {A}.
        upsertMeshMission(meshId, { id: b.id, title: 'Mission B', status: 'completed' });
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000 + 5_000)).toBe(false);
        expect(coord.calls).toHaveLength(1);
        void a;
    });

    it('no-op when policy.idleActiveMissionReminder === false', async () => {
        upsertMeshMission(meshId, { title: 'Suppressed', goal: 'x' });
        const coord = makeCoordinator();

        const fired = await maybeInjectIdleActiveMissionReminder(
            meshId,
            coord.instance,
            { idleActiveMissionReminder: false } as any,
            1_000,
        );
        expect(fired).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    // ── localNonCoordinatorSessionBusy (pure) ───────────────────────────────────────
    describe('localNonCoordinatorSessionBusy (pure)', () => {
        it('is false with no local sessions', async () => {
            expect(localNonCoordinatorSessionBusy([], 'mesh-x', 1_000)).toBe(false);
            expect(localNonCoordinatorSessionBusy(undefined, 'mesh-x', 1_000)).toBe(false);
        });

        it('is true when a non-coordinator local session is generating', async () => {
            const states = [localState({ instanceId: 'direct-1', status: 'generating', lastUpdated: 1_000 })];
            expect(localNonCoordinatorSessionBusy(states, 'mesh-x', 1_000)).toBe(true);
        });

        it('is true when a non-coordinator local session is parked on an approval/choice modal', async () => {
            const waitingApproval = [localState({ status: 'waiting_approval', lastUpdated: 1_000 })];
            expect(localNonCoordinatorSessionBusy(waitingApproval, 'mesh-x', 1_000)).toBe(true);
            const waitingChoice = [localState({ status: 'waiting_choice', lastUpdated: 1_000 })];
            expect(localNonCoordinatorSessionBusy(waitingChoice, 'mesh-x', 1_000)).toBe(true);
        });

        it('excludes a session that is the mesh\'s own coordinator, even if generating', async () => {
            const states = [localState({
                instanceId: 'coord-1',
                status: 'generating',
                settings: { meshCoordinatorFor: 'mesh-x' },
                lastUpdated: 1_000,
            })];
            expect(localNonCoordinatorSessionBusy(states, 'mesh-x', 1_000)).toBe(false);
        });

        it('does not exclude a coordinator session for a DIFFERENT mesh', async () => {
            const states = [localState({
                instanceId: 'coord-other-mesh',
                status: 'generating',
                settings: { meshCoordinatorFor: 'mesh-other' },
                lastUpdated: 1_000,
            })];
            expect(localNonCoordinatorSessionBusy(states, 'mesh-x', 1_000)).toBe(true);
        });

        it('ignores a stale entry (past LOCAL_SESSION_STALE_MS) rather than treating it as busy', async () => {
            const now = 1_000_000;
            const states = [localState({ status: 'generating', lastUpdated: now - LOCAL_SESSION_STALE_MS - 1 })];
            expect(localNonCoordinatorSessionBusy(states, 'mesh-x', now)).toBe(false);
        });

        it('still treats a fresh entry within the staleness window as busy', async () => {
            const now = 1_000_000;
            const states = [localState({ status: 'generating', lastUpdated: now - LOCAL_SESSION_STALE_MS + 1 })];
            expect(localNonCoordinatorSessionBusy(states, 'mesh-x', now)).toBe(true);
        });
    });

    // ── DIRECT-SESSION-IDLE-BLINDSPOT ────────────────────────────────────────────────
    //
    // A directly-launched (not via mesh_enqueue_task/mesh_send_task) session has no
    // mesh_queue or mesh_direct_dispatches row, so buildMeshActiveWork's totalActiveCount
    // stays 0 while it is generating. Repro: the mesh has an active mission, no queue/
    // direct work, no refine job — the pre-fix gates all read "idle" — yet a local
    // instanceManager session is genuinely generating. Before the fix (no instanceManager
    // param / no local-session check) this fires; after the fix it must stay silent.
    it('★DIRECT-SESSION-IDLE-BLINDSPOT: stays silent when a directly-launched local session is generating', async () => {
        upsertMeshMission(meshId, { title: 'Direct session in flight', goal: 'x' });
        const coord = makeCoordinator();
        const instanceManager = makeInstanceManager([
            localState({ instanceId: 'direct-session-1', status: 'generating', lastUpdated: 1_000 }),
        ]);

        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000, instanceManager);
        expect(fired).toBe(false);
        expect(coord.calls).toHaveLength(0);
    });

    it('fires once the direct session returns to idle and nothing else is in flight', async () => {
        upsertMeshMission(meshId, { title: 'Direct session finishing', goal: 'x' });
        const coord = makeCoordinator();
        const busyManager = makeInstanceManager([
            localState({ instanceId: 'direct-session-2', status: 'generating', lastUpdated: 1_000 }),
        ]);
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000, busyManager)).toBe(false);

        const idleManager = makeInstanceManager([
            localState({ instanceId: 'direct-session-2', status: 'idle', lastUpdated: 2_000 }),
        ]);
        expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 2_000, idleManager)).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });

    // ── self-coordinator exclusion regression guard ──────────────────────────────────
    //
    // Without exclusion, reading local session state would see the CALLING coordinator's
    // own instance (which the reconcile/forwarding call sites only reach at an idle edge)
    // as "busy" and permanently suppress the reminder. This pins that the coordinator's
    // own session for THIS mesh — even if its snapshot momentarily reads 'generating' —
    // must never by itself block the reminder.
    it('★self-coordinator exclusion: fires when only the coordinator\'s OWN session is generating', async () => {
        upsertMeshMission(meshId, { title: 'Coordinator self session', goal: 'x' });
        const coord = makeCoordinator();
        const instanceManager = makeInstanceManager([
            localState({
                instanceId: 'this-coordinator-session',
                status: 'generating',
                settings: { meshCoordinatorFor: meshId },
                lastUpdated: 1_000,
            }),
        ]);

        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000, instanceManager);
        expect(fired).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });

    it('is unaffected when no instanceManager is passed (backward-compatible call sites)', async () => {
        upsertMeshMission(meshId, { title: 'No instanceManager arg', goal: 'x' });
        const coord = makeCoordinator();
        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000);
        expect(fired).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });

    it('is best-effort: a throwing instanceManager does not block the reminder', async () => {
        upsertMeshMission(meshId, { title: 'Broken instanceManager', goal: 'x' });
        const coord = makeCoordinator();
        const throwingManager = { collectAllStates: () => { throw new Error('boom'); } } as any;
        const fired = await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, 1_000, throwingManager);
        expect(fired).toBe(true);
        expect(coord.calls).toHaveLength(1);
    });
});

/**
 * CLONE-AFTER-IDLE-REMINDER guard (2026-09-24 incident) — pure decision function
 * covering the `clone_mesh_node` reason requirement. See mesh-idle-reminder.ts's
 * CLONE_AFTER_IDLE_REMINDER_GUARD_MS doc for why a reason-required window keyed
 * off the reminder's own emittedAt was chosen over a mission/task-count gate.
 */
function item(id: string, over: Partial<MissionItemRecord> = {}): MissionItemRecord {
    return {
        id, missionId: 'm1', meshId: 'x', kind: 'remaining', state: 'open', text: `defect ${id}`, refs: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
    };
}

describe('unattended item triage', () => {
    const NOW = Date.parse('2026-01-01T00:00:00.000Z') + UNATTENDED_ITEM_MIN_AGE_MS + 1000;
    const m1 = mission('m1', 'Mission One');
    const pick = (items: MissionItemRecord[], live: string[] = [], now = NOW) =>
        selectUnattendedItems([m1], () => items, (t) => live.includes(t), now).map(u => u.item.id);

    it('selects stale open remaining/live_check items without a linked task', () => {
        expect(pick([item('a'), item('b', { kind: 'live_check' }), item('c', { kind: 'evidence' })])).toEqual(['a', 'b']);
    });
    it('skips items with a live linked task but keeps ones whose task is terminal/unknown', () => {
        const withTask = (id: string, t: string) => item(id, { refs: [{ kind: 'task', value: t }] });
        expect(pick([withTask('a', 't-live'), withTask('b', 't-done')], ['t-live'])).toEqual(['b']);
    });
    it('skips fresh items (activity within the threshold)', () => {
        expect(pick([item('a')], [], NOW - UNATTENDED_ITEM_MIN_AGE_MS)).toEqual([]);
    });
    it('skips closed items and items waiting on an open decision that references them', () => {
        const dec = item('d1', { kind: 'decision', text: 'Which way?', refs: [{ kind: 'artifact', value: 'mi_a' }] });
        expect(pick([item('mi_a'), item('mi_b', { state: 'done' }), item('mi_c'), dec])).toEqual(['mi_c']);
    });
    it('message lists items, caps at 12 with "and N more", and carries the triage instruction', () => {
        const unattended = Array.from({ length: 15 }, (_, i) => ({ item: item(`i${i}`), missionTitle: 'Mission One' }));
        const msg = buildIdleReminderMessage([m1], unattended, NOW);
        expect(msg).toContain('Unattended open items');
        expect(msg).toContain('item i0');
        expect(msg).not.toContain('item i12');
        expect(msg).toContain('…and 3 more');
        expect(msg).toContain('Triage EACH listed item');
        expect(msg).not.toMatch(/Do NOT clone nodes, launch sessions,? (?:or )?enqueue tasks/);
        expect(msg).toContain('Do not leave a finished mission');
    });
    it('reminderSetHash folds item ids in so a new unattended item grows the set', () => {
        const base = reminderSetHash([m1], [{ item: item('a'), missionTitle: 't' }]);
        const grown = reminderSetHash([m1], [{ item: item('a'), missionTitle: 't' }, { item: item('b'), missionTitle: 't' }]);
        expect(base).toBe('i:a,m1');
        expect(shouldFireIdleReminder({ emittedAt: 1000, missionSetHash: base }, grown, 1001)).toBe(true);
        expect(shouldFireIdleReminder({ emittedAt: 1000, missionSetHash: grown }, base, 1001)).toBe(false);
    });

    describe('end to end', () => {
        let meshId = `idle-items-${randomUUID().slice(0, 8)}`;
        beforeEach(() => { meshId = `idle-items-${randomUUID().slice(0, 8)}`; });
        afterEach(() => {
            try { const st = MeshRuntimeStore.getInstance(); st.clearMissionsForMesh(meshId); st.clearIdleReminderState(meshId); } catch { /* fresh */ }
            __clearLocalRecordsForTests(meshId);
            MeshRuntimeStore.resetForTests();
        });
        const addItem = (missionId: string, id: string) => MeshRuntimeStore.getInstance().missionItems().insertItem({
            id, missionId, meshId, kind: 'remaining', state: 'open', text: `fix ${id}`, refs: [],
        });

        it('lists a stale unattended item in the injected text and re-fires when another appears', async () => {
            const mis = upsertMeshMission(meshId, { title: 'Defects', goal: 'g' });
            addItem(mis.id, 'mi_aaa');
            const coord = makeCoordinator();
            const later = Date.now() + UNATTENDED_ITEM_MIN_AGE_MS + 60_000;
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, later)).toBe(true);
            expect(coord.calls[0].payload.input.text).toContain('item mi_aaa');
            // Same set inside the window: debounced.
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, later + 1000)).toBe(false);
            // New unattended item grows the set: bypasses the window.
            addItem(mis.id, 'mi_bbb');
            expect(await maybeInjectIdleActiveMissionReminder(meshId, coord.instance, undefined, later + 2000)).toBe(true);
            expect(coord.calls[1].payload.input.text).toContain('item mi_bbb');
        });
    });
});

describe('cloneRequiresIdleReminderReason', () => {
    it('never requires a reason when no reminder has fired for this mesh', () => {
        expect(cloneRequiresIdleReminderReason(null, 1_000, {})).toBe(false);
    });

    it('requires a reason immediately after a reminder fires', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_001, {})).toBe(true);
    });

    it('stops requiring a reason once the guard window elapses', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_000 + CLONE_AFTER_IDLE_REMINDER_GUARD_MS + 1, {})).toBe(false);
    });

    it('is satisfied by a non-empty `reason` string', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_001, { reason: 'mission plan step 3 needs a second node' })).toBe(false);
    });

    it('rejects a blank/whitespace-only reason as no reason at all', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_001, { reason: '   ' })).toBe(true);
    });

    it('is satisfied by a `taskId` justification instead of a reason', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_001, { taskId: 'task_123' })).toBe(false);
    });

    it('also accepts the snake_case `task_id` spelling', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_001, { task_id: 'task_123' })).toBe(false);
    });

    it('is exactly at the boundary — window edge itself still requires a reason', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_000 + CLONE_AFTER_IDLE_REMINDER_GUARD_MS, {})).toBe(true);
    });

    it('ignores a non-string reason/taskId rather than throwing', () => {
        const last = { emittedAt: 1_000 };
        expect(cloneRequiresIdleReminderReason(last, 1_001, { reason: 42, taskId: {} } as any)).toBe(true);
    });
});
