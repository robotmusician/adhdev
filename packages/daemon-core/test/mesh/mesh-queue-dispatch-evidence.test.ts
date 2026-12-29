import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { openOrResumeQueueAttempt, queueAttemptId, readQueueRetryBudget } from '../../src/mesh/mesh-queue-dispatch-evidence.js';
import { loadBetterSqlite3 } from '../../src/system/load-better-sqlite3.js';
import { dispatch as _unused, evd, ledgerOn, memDb, recordingHost, T0 } from '../turn-ledger/ledger-harness.js';

// C2/C4 (C-W4): the queue claim reports EVIDENCE; the reducer opens, binds,
// reclaims and commits. No legacy attempt writer and no terminal
// updateTaskStatus is left on the claim/dispatch path.

void _unused;

const MESH = 'm1';
const confirmedStop = (r: any) => ({ ...r, success: true, quiescent: true, incarnation: 'fixture-native-writer' });
const drainStop = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

const TASK = { id: 't1', dispatchNonce: 3, sourceCoordinatorSessionId: 'coord-s' };

function open(ledger: ReturnType<typeof ledgerOn>, sessionId = 's1', maxRetries?: number, maxTaskRetries = 1) {
    return openOrResumeQueueAttempt(ledger, {
        meshId: MESH, task: { ...TASK, ...(maxRetries !== undefined ? { maxRetries } : {}) }, nodeId: 'n1', sessionId, providerType: 'claude-cli',
        consumeProfile: 'default', maxTaskRetries, coordinatorDaemonId: 'daemon_mach_c', now: T0,
    });
}

describe('local queue retry budget', () => {
    const attemptId = queueAttemptId(MESH, TASK.id, 0);
    const options = () => ({ selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });

    it.each([[0, 2], [1, 0], [2, 1]])('retains task %i and mesh %i across restart, replay and rebind', (maxRetries, maxTaskRetries) => {
        const db = memDb();
        open(ledgerOn(db, options()), 's1', maxRetries, maxTaskRetries);
        const image = db.serialize();
        db.close();
        const reopened = new (loadBetterSqlite3())(image);
        try {
            const ledger = ledgerOn(reopened, options());
            const expected = { version: 1, meshId: MESH, taskId: TASK.id, attemptId, attemptNo: 0, generation: 0, maxRetries, maxTaskRetries };
            expect(readQueueRetryBudget(ledger.getAttempt(attemptId))).toEqual(expected);
            open(ledger, 's1', 5, 6);
            open(ledger, 's2', 7, 8);
            expect(readQueueRetryBudget(ledger.getAttempt(attemptId))).toEqual(expected);
            expect(reopened.prepare("SELECT 1 FROM turn_events WHERE payload_json LIKE '%maxRetries%'").get()).toBeUndefined();
        } finally {
            reopened.close();
        }
    });

    it('keeps an unspecified task limit unknown and never upgrades a legacy row', () => {
        const db = memDb();
        const ledger = ledgerOn(db, options());
        open(ledger);
        expect(ledger.getAttempt(attemptId)?.data.queueRetryBudget).toMatchObject({ maxRetries: null, maxTaskRetries: 1 });
        expect(readQueueRetryBudget(ledger.getAttempt(attemptId))).toBeNull();
        db.prepare("UPDATE turn_attempts SET data_json = '{}' WHERE attempt_id = ?").run(attemptId);
        open(ledger, 's2', 2, 2);
        expect(ledger.getAttempt(attemptId)?.data.queueRetryBudget).toBeUndefined();
        expect(readQueueRetryBudget(ledger.getAttempt(attemptId))).toBeNull();
        expect(readQueueRetryBudget(null)).toBeNull();
    });

    it('rejects malformed, foreign and stale persisted annotations', () => {
        const db = memDb();
        const ledger = ledgerOn(db, options());
        open(ledger, 's1', 1, 2);
        const original = readQueueRetryBudget(ledger.getAttempt(attemptId))!;
        expect(original).toBeTruthy();
        for (const change of [
            { version: 2 }, { meshId: 'other' }, { taskId: 'other' }, { attemptId: 'other' }, { attemptNo: 1 },
            { generation: 1 }, { maxRetries: undefined }, { maxRetries: -1 }, { maxRetries: 0.5 }, { maxRetries: '0' },
            { maxTaskRetries: 0 }, { maxTaskRetries: null }, { approved: true },
        ]) {
            db.prepare('UPDATE turn_attempts SET data_json = ? WHERE attempt_id = ?')
                .run(JSON.stringify({ queueRetryBudget: { ...original, ...change } }), attemptId);
            expect(readQueueRetryBudget(ledger.getAttempt(attemptId))).toBeNull();
        }
    });

    it('ignores budget claims inside dispatch evidence', () => {
        const ledger = ledgerOn(memDb(), options());
        const claim = { maxRetries: 2, queueRetryBudget: { version: 1, maxRetries: 2 } };
        const evidence = {
            eventId: 'other', kind: 'dispatch_accepted', source: 'dispatch', scope: 'mesh_queue',
            meshId: MESH, taskId: TASK.id, attemptRef: { attemptId, generation: 0 }, attemptNo: 0,
            messageId: 'msg', sessionId: 's1', observedBy: 'daemon_mach_c', at: T0, maxTaskRetries: 1,
        } as const;
        expect(ledger.observe({ ...evidence, ...claim }).rejection).toBe('invalid_evidence');
        expect(ledger.observe(evidence).verdict).toBe('applied');
        expect(ledger.getAttempt(attemptId)!.data.queueRetryBudget).toBeUndefined();
    });
});

describe('openOrResumeQueueAttempt', () => {
    it('a first claim observes dispatch_accepted → R1 opens attempt #0 with await_delivery + hard_ceiling holds', () => {
        const db = memDb();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });
        const opened = open(ledger);
        expect(opened).toEqual({ ref: { attemptId: queueAttemptId(MESH, 't1', 0), generation: 0 } });
        const attempt = ledger.getAttempt(queueAttemptId(MESH, 't1', 0))!;
        expect(attempt).toMatchObject({
            scope: 'mesh_queue', state: 'accepted', meshId: MESH, taskId: 't1', attemptNo: 0, sessionId: 's1',
            messageId: 'task:t1:n3', dispatchNonce: 3, coordinator: { daemonId: 'daemon_mach_c', sessionId: 'coord-s' },
        });
        expect(ledger.store.activeHolds(attempt.attemptId).map((h) => h.reason).sort()).toEqual(['await_delivery', 'hard_ceiling']);
    });

    it('re-claiming after confirmed quiescence resumes the same attempt under the new generation', async () => {
        const db = memDb();
        const host = recordingHost();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host, ports: { cancelDispatch: confirmedStop } });
        const first = open(ledger, 's1', 0, 2) as { ref: { attemptId: string; generation: number } };
        const original = readQueueRetryBudget(ledger.getAttempt(first.ref.attemptId));
        const reclaim = ledger.observe(evd('dispatch_failed', { workerAbsent: false, reason: 'transport_error' }, {
            source: 'dispatch', attemptRef: first.ref, sessionId: 's1', observedBy: 'daemon_mach_c',
        }));
        expect(reclaim.rule).toBe('R24');
        expect(reclaim.attempt?.state).toBe('stopping');
        await drainStop();
        expect(host.calls).toContain('requeue:t1');
        const again = open(ledger, 's2', 2, 0);
        expect(ledger.getAttempt(first.ref.attemptId)?.data.queueRetryBudget).toEqual(original);
        expect(readQueueRetryBudget(ledger.getAttempt(first.ref.attemptId))).toBeNull();
        expect(again).toEqual({ ref: { attemptId: first.ref.attemptId, generation: 1 } });
        // One open plus one R1r rebind to s2 (the attempt row itself is not re-opened).
        expect((db.prepare(`SELECT COUNT(*) AS n FROM turn_events WHERE kind = 'dispatch_accepted'`).get() as { n: number }).n).toBe(2);
        expect(ledger.getAttempt(first.ref.attemptId)?.sessionId).toBe('s2');
    });

    it('a resumed attempt re-dispatched to another provider takes its identity (R1r), so the writer stop can address it', async () => {
        // Live 2026-11-06: attempt :1 opened for a cursor-cli session whose process was
        // gone, then re-delivered to a fresh antigravity-cli session. The attempt kept
        // cursor-cli + the old nonce and every exact stop came back foreign_or_unbound_writer.
        const db = memDb();
        const host = recordingHost();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host, ports: { cancelDispatch: confirmedStop } });
        const first = open(ledger) as { ref: { attemptId: string; generation: number } };
        ledger.observe(evd('dispatch_failed', { workerAbsent: false, reason: 'transport_error' }, {
            source: 'dispatch', attemptRef: first.ref, sessionId: 's1', observedBy: 'daemon_mach_c',
        }));
        await drainStop();
        const again = openOrResumeQueueAttempt(ledger, {
            meshId: MESH, task: { ...TASK, dispatchNonce: 6 }, nodeId: 'n2', sessionId: 's2', providerType: 'antigravity-cli',
            consumeProfile: 'default', maxTaskRetries: 1, coordinatorDaemonId: 'daemon_mach_c', now: T0 + 10,
        }) as { ref: { attemptId: string; generation: number } };
        expect(again.ref).toEqual({ attemptId: first.ref.attemptId, generation: 1 });
        expect(ledger.getAttempt(first.ref.attemptId)).toMatchObject({
            state: 'accepted', sessionId: 's2', nodeId: 'n2', providerType: 'antigravity-cli', dispatchNonce: 6, messageId: 'task:t1:n6',
        });
    });

    it('a resume to the same writer records nothing new', async () => {
        const db = memDb();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });
        const first = open(ledger) as { ref: { attemptId: string; generation: number } };
        expect(open(ledger)).toEqual({ ref: first.ref });
        expect((db.prepare(`SELECT COUNT(*) AS n FROM turn_events WHERE kind = 'dispatch_accepted'`).get() as { n: number }).n).toBe(1);
    });

    it('refuses to inject into an attempt that already consumed a prompt', () => {
        const db = memDb();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });
        const first = open(ledger) as { ref: { attemptId: string; generation: number } };
        ledger.observe(evd('delivered', { messageId: 'task:t1:n3', outcome: 'delivered', via: 'local' }, { source: 'dispatch', attemptRef: first.ref, observedBy: 'daemon_mach_c' }));
        ledger.observe(evd('turn_started', { retro: false }, { attemptRef: first.ref }));
        const refused = open(ledger);
        expect('refused' in refused && refused.refused.state).toBe('generating');
    });

    it('a terminal latest attempt is a retry: attemptNo + 1 opens a fresh row', async () => {
        const db = memDb();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });
        const first = open(ledger, 's1', 0, 2) as { ref: { attemptId: string; generation: number } };
        ledger.observe(evd('session_error', { reason: 'spawn_failed' }, { source: 'dispatch', attemptRef: first.ref, observedBy: 'daemon_mach_c' }));
        await drainStop();
        expect(ledger.isTerminal(first.ref.attemptId)).toBe(true);
        expect(open(ledger, 's1', 2, 0)).toEqual({ ref: { attemptId: queueAttemptId(MESH, 't1', 1), generation: 0 } });
        expect(readQueueRetryBudget(ledger.getAttempt(first.ref.attemptId))).toMatchObject({ attemptNo: 0, maxRetries: 0, maxTaskRetries: 2 });
        expect(readQueueRetryBudget(ledger.getAttempt(queueAttemptId(MESH, 't1', 1)))).toMatchObject({ attemptNo: 1, maxRetries: 2, maxTaskRetries: 0 });
    });
});

describe('openOrResumeQueueAttempt — retry after a rejected open', () => {
    const OTHER = { id: 't0', dispatchNonce: 1, sourceCoordinatorSessionId: 'coord-s' };
    const openTask = (ledger: ReturnType<typeof ledgerOn>, task: typeof TASK) => openOrResumeQueueAttempt(ledger, {
        meshId: MESH, task, nodeId: 'n1', sessionId: 's1', providerType: 'claude-cli',
        consumeProfile: 'default', maxTaskRetries: 1, coordinatorDaemonId: 'daemon_mach_c', now: T0,
    });

    // Live 2026-10-11: the first claim of a task was rejected (the session still
    // held the previous task's open attempt). The claim retried 4 s later with the
    // SAME `dispatch:<attemptId>` event id, the ledger answered `duplicate`, and the
    // task was dispatched with a ref to an attempt that was never opened — every
    // worker report then failed `unknown_attempt` and the queue row stayed assigned.
    it('never returns a ref for an attempt the ledger did not open', async () => {
        const db = memDb();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });
        const held = openTask(ledger, OTHER) as { ref: { attemptId: string; generation: number } };
        expect(() => openTask(ledger, TASK)).toThrow(/dispatch_accepted rejected/);
        expect(ledger.getAttempt(queueAttemptId(MESH, 't1', 0))).toBeFalsy();

        // The session frees up; the claim path retries the same task.
        ledger.observe(evd('session_error', { reason: 'spawn_failed' }, { source: 'dispatch', attemptRef: held.ref, observedBy: 'daemon_mach_c' }));
        await drainStop();
        const retried = openTask(ledger, TASK);
        expect(retried).toEqual({ ref: { attemptId: queueAttemptId(MESH, 't1', 0), generation: 0 } });
        expect(ledger.getAttempt(queueAttemptId(MESH, 't1', 0))).toMatchObject({ state: 'accepted', taskId: 't1', sessionId: 's1' });
    });

    it('a retry that is rejected again still throws (task stays pending, no phantom ref)', () => {
        const db = memDb();
        const ledger = ledgerOn(db, { selfDaemonId: 'daemon_mach_c', host: recordingHost(), ports: { cancelDispatch: confirmedStop } });
        openTask(ledger, OTHER);
        expect(() => openTask(ledger, TASK)).toThrow(/dispatch_accepted rejected/);
        expect(() => openTask(ledger, TASK)).toThrow(/dispatch_accepted/);
        expect(ledger.getAttempt(queueAttemptId(MESH, 't1', 0))).toBeFalsy();
    });
});

describe('claim/dispatch path source shape (C-W4 retirements)', () => {
    // The dispatch delivery lifecycle (deliverTaskToSession / handleDispatchFailure —
    // where the transport-outcome evidence is reported) moved out of
    // mesh-queue-assignment.ts into mesh-queue-dispatch.ts. Only the path follows it —
    // the claim/dispatch path is read as both files; every assertion is unchanged.
    const src = ['mesh-queue-assignment.ts', 'mesh-queue-dispatch.ts', 'mesh-holder-reconcile.ts']
        .map((f) => readFileSync(join(import.meta.dirname, '../../src/mesh', f), 'utf8'))
        .join('\n');

    it('no legacy attempt writer is called any more', () => {
        expect(src).not.toMatch(/\b(openTurnAttempt|recordTurnAck|closeAttemptForReassignment|rebindAttemptToLiveHolder|recordDuplicateDispatchConsumption|recordAckedHoldDispatchOutcome|assertPromptInjectionAllowed)\(/);
        expect(src).not.toMatch(/from '\.\/mesh-turn-ledger\.js'/);
    });

    it('no terminal queue status is written directly (only the non-terminal pending requeue remains)', () => {
        const calls = [...src.matchAll(/updateTaskStatus\(([^)]*)\)/g)].map((m) => m[1]!);
        expect(calls.length).toBeGreaterThan(0);
        for (const args of calls) expect(args, args).toMatch(/'pending'/);
    });

    it('an injection-closed refusal rebinds the row to the running attempt instead of writing it back to pending', () => {
        // QUEUE-LEDGER-DRIFT (c362e481): `pending` here was re-claimed by every drain
        // tick, bumping the nonce each time. The one remaining `'pending'` write is the
        // open-failure (throw) path.
        const refusal = src.slice(src.indexOf(`if ('refused' in opened)`), src.indexOf('task.attemptId = opened.ref.attemptId'));
        expect(refusal).toMatch(/rebindRefusedClaimToOpenAttempt\(meshId, task\.id, opened\.refused\)/);
        expect(refusal).not.toMatch(/updateTaskStatus\(/);
    });

    it('every transport outcome is reported as evidence', () => {
        for (const kind of ['delivered', 'dispatch_failed', 'duplicate_dispatch_refusal', 'session_error']) {
            expect(src, kind).toMatch(new RegExp(`kind: '${kind}'`));
        }
        expect(src).toMatch(/openOrResumeQueueAttempt\(turnLedger,/);
    });
});
