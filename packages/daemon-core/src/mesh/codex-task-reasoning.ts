/** Fork-specific opt-in: choose a Codex worker's effort per queued task, not per machine. */
export function adaptiveCodexReasoningEnabled(provider: string | undefined): boolean {
    return provider === 'codex-cli' && process.env.ADHDEV_CODEX_ADAPTIVE_REASONING === '1';
}

type TaskEffort = { difficulty?: string; thinkingLevel?: string };
const clean = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : undefined;

/** Explicit task/preset choices win. Freeform has a balanced, not maximal, default. */
export function codexTaskThinkingLevel(task: TaskEffort): string {
    return clean(task.thinkingLevel) ?? (task.difficulty === 'easy' ? 'low'
        : task.difficulty === 'difficult' ? 'high' : 'medium');
}

/** Prefer the latest reported control/selection; do not invent a provider default. */
export function readCodexSessionThinkingLevel(state: any): string | undefined {
    const record = state?.launchRecord?.thinkingLevel ?? state?.settings?.launchRecord?.thinkingLevel;
    const history = Array.isArray(record?.history) ? record.history : [];
    const last = history.length ? history[history.length - 1] : undefined;
    return clean(state?.controlValues?.thinkingLevel) ?? clean(state?.thinkingLevel)
        ?? clean(last?.value) ?? clean(record?.current) ?? clean(record?.observed)
        ?? clean(record?.launchValue) ?? clean(record?.requested)
        ?? clean(state?.settings?.initialThinkingLevel) ?? clean(state?.initialThinkingLevel);
}

/** A blank or different effort must not satisfy the queue's adaptive claim. */
export function codexTaskEffortMatches(task: TaskEffort, effort: unknown): boolean {
    return codexTaskThinkingLevel(task) === clean(effort);
}
