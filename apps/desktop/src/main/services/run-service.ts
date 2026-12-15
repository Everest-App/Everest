import { randomUUID as uuidv4 } from 'crypto';
import { getDb, markDirty } from '../storage/database';
import {
    HttpMethod, RequestConfig, ResponseData, RunnerState, RuntimeRunnerItemResult, TestAssertion, Variable, VariableMutation,
    VariableResolver,
} from '@everest/core';
import { getAllEnvironments, getGlobalVariables } from './environment-service';
import { collectSecrets, createRedactor, Redactor } from '../utils/redact';

const MAX_RUNS_PER_TARGET = 50;
const MAX_STORED_BODY_BYTES = 1024 * 1024;

/** 'flow' is reserved; nothing writes it yet. */
export type RunTargetType = 'collection' | 'folder' | 'flow';

/** A stored run. Secrets were redacted before it was written. */
export interface RunRecord {
    id: string;
    targetType: RunTargetType;
    targetId: string;
    collectionId: string | null;
    environmentId: string | null;
    name: string;
    state: RunnerState;
    /** Completed, with at least one step, and every step healthy */
    healthy: boolean;
    iterations: number;
    totalSteps: number;
    passedSteps: number;
    failedSteps: number;
    startedAt: number;
    completedAt: number;
    durationMs: number;
}

export interface RunStepRecord {
    id: string;
    runId: string;
    /** Execution order. One item can run several times. */
    seq: number;
    /** The flow step; null in collection and folder runs */
    stepId: string | null;
    itemId: string;
    itemName: string;
    iteration: number;
    method: HttpMethod;
    url: string;
    status: number | null;
    durationMs: number;
    passed: boolean;
    /** Passed, and has an assertion or a 200-399 status */
    healthy: boolean;
    error: string | null;
    request: RequestConfig;
    response: ResponseData | null;
    /** The response body was too large to store; response.size keeps the original size */
    bodyOmitted: boolean;
    assertions: TestAssertion[];
}

export interface RunWithSteps extends RunRecord {
    steps: RunStepRecord[];
}

export interface RunStepInput {
    /** Set for flow runs only. It stays the same when the steps are reordered. */
    stepId?: string;
    itemId: string;
    itemName: string;
    iteration: number;
    request: RequestConfig;
    response?: ResponseData;
    testResults: TestAssertion[];
    /** No error and no failed assertion */
    passed: boolean;
    error?: string;
    duration: number;
}

export interface SaveRunInput {
    targetType: RunTargetType;
    targetId: string;
    collectionId: string | null;
    environmentId: string | null;
    name: string;
    state: RunnerState;
    iterations: number;
    startedAt: number;
    completedAt: number;
    durationMs: number;
    /** In execution order */
    steps: RunStepInput[];
    /** Values of secret variables; see getSecretValues */
    secretValues?: string[];
}

/**
 * Values of enabled secret variables, as stored and with their own {{variables}} resolved.
 * With `results`, also the values that request scripts gave those variables.
 * `assigned` adds changes that are not part of a result.
 */
export function getSecretValues(
    environmentId: string | null | undefined,
    collectionVariables: Variable[] = [],
    results: RuntimeRunnerItemResult[] = [],
    assigned: VariableMutation[] = [],
): string[] {
    const environment = (environmentId && getAllEnvironments().find(e => e.id === environmentId)?.variables) || [];
    const global = getGlobalVariables();
    const enabled = (variables: Variable[]) => variables.filter(v => v.enabled && v.key);
    const scope = (variables: Variable[]) => Object.fromEntries(enabled(variables).map(v => [v.key, v.value]));
    const resolver = new VariableResolver({
        environment: scope(environment), collection: scope(collectionVariables), global: scope(global),
    });
    const secrets = enabled([...environment, ...collectionVariables, ...global]).filter(v => v.secret);
    const values = secrets.filter(v => v.value).flatMap(v => [v.value, resolver.replaceIn(v.value)]);

    const names = new Set(secrets.map(v => v.key));
    const changes = results
        .flatMap(r => [r.preRequestResult, r.testScriptResult])
        .flatMap(script => Object.values(script?.mutations ?? {}).flat())
        .concat(assigned)
        .filter(m => m.operation === 'set' && names.has(m.key) && m.value)
        .map(m => String(m.value));

    return [...new Set([...values, ...changes])];
}

/** Redact a run and store it with its steps. Nothing is stored when any part fails. */
export function saveRun(input: SaveRunInput): string {
    const redactor = createRedactor(collectSecrets(input.steps, input.secretValues));
    const runId = uuidv4();
    const steps = input.steps.map(step => toStepRow(step, redactor));
    const passedSteps = input.steps.filter(s => s.passed).length;
    const healthy = input.state === 'completed' && steps.length > 0 && input.steps.every(isStepHealthy);

    const db = getDb();
    db.run('BEGIN');
    try {
        db.run(
            `INSERT INTO runs (id, target_type, target_id, collection_id, environment_id, name, state, healthy, iterations,
                total_steps, passed_steps, failed_steps, started_at, completed_at, duration_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                runId, input.targetType, input.targetId, input.collectionId, input.environmentId, redactor.text(input.name),
                input.state, Number(healthy), input.iterations, steps.length, passedSteps, steps.length - passedSteps,
                input.startedAt, input.completedAt, input.durationMs,
            ]
        );
        steps.forEach((row, seq) => db.run(
            `INSERT INTO run_steps (id, run_id, seq, step_id, item_id, item_name, iteration, method, url, status, duration_ms,
                passed, healthy, error, request_json, response_json, body_omitted, assertions_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [uuidv4(), runId, seq, ...row]
        ));
        applyRetention(input.targetType, input.targetId, input.environmentId);
        db.run('COMMIT');
    } catch (error) {
        db.run('ROLLBACK');
        throw error;
    }

    markDirty();
    return runId;
}

export function getRun(id: string): RunWithSteps | null {
    const [run] = queryRuns('WHERE id = ?', [id]);
    return run ? withSteps(run) : null;
}

/** Runs of a target in all environments, newest first, without steps. */
export function listRuns(targetType: RunTargetType, targetId: string, limit: number): RunRecord[] {
    return queryRuns(
        'WHERE target_type = ? AND target_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
        [targetType, targetId, limit]
    );
}

export function getLastHealthyRun(targetType: RunTargetType, targetId: string, environmentId: string | null): RunWithSteps | null {
    const [run] = queryRuns(
        `WHERE target_type = ? AND target_id = ? AND environment_id IS ? AND healthy = 1
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
        [targetType, targetId, environmentId ?? null]
    );
    return run ? withSteps(run) : null;
}

/** The baseline run ID of a flow in one environment, if there is one. The run itself can be missing. */
export function getBaselineRunId(flowId: string, environmentId: string | null): string | null {
    const result = getDb().exec(
        'SELECT run_id FROM flow_baselines WHERE flow_id = ? AND environment_id = ?', [flowId, environmentId ?? '']);
    return (result[0]?.values[0]?.[0] as string) ?? null;
}

/** Make a healthy flow run the baseline of its flow and environment. Without `replace`, an existing baseline stays. */
export function setBaseline(runId: string, replace: boolean): void {
    getDb().run(
        `INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO flow_baselines (flow_id, environment_id, run_id, accepted_at)
         SELECT target_id, COALESCE(environment_id, ''), id, ? FROM runs WHERE id = ? AND target_type = 'flow' AND healthy = 1`,
        [Date.now(), runId]
    );
    markDirty();
}

/** Delete the runs of one target in all environments, and the baselines of a flow. */
export function deleteRuns(targetType: RunTargetType, targetId: string): void {
    const db = getDb();
    db.run('DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE target_type = ? AND target_id = ?)', [targetType, targetId]);
    db.run('DELETE FROM runs WHERE target_type = ? AND target_id = ?', [targetType, targetId]);
    if (targetType === 'flow') db.run('DELETE FROM flow_baselines WHERE flow_id = ?', [targetId]);
    markDirty();
}

export function deleteAllRuns(): void {
    const db = getDb();
    db.run('DELETE FROM run_steps');
    db.run('DELETE FROM runs');
    db.run('DELETE FROM flow_baselines');
    markDirty();
}

/** `passed` alone accepts a 500 that has no assertions. */
export function isStepHealthy(step: Pick<RunStepInput, 'passed' | 'testResults' | 'response'>): boolean {
    const status = step.response?.status ?? 0;
    return step.passed && (step.testResults.length > 0 || (status >= 200 && status < 400));
}

/** Column values from step_id on, in insert order. */
function toStepRow(step: RunStepInput, redactor: Redactor): any[] {
    const { preRequestScript, testScript, ...request } = redactor.request(step.request);

    const bodyOmitted = !!step.response && Buffer.byteLength(step.response.body ?? '') > MAX_STORED_BODY_BYTES;
    const response = step.response && redactor.response(bodyOmitted ? { ...step.response, body: '' } : step.response);

    const assertions: TestAssertion[] = step.testResults.map(a => ({
        name: redactor.text(a.name),
        passed: a.passed,
        ...(a.error && { error: redactor.text(a.error) }),
    }));

    return [
        step.stepId ?? null, step.itemId, redactor.text(step.itemName), step.iteration, request.method, request.url, response?.status ?? null,
        step.duration, Number(step.passed), Number(isStepHealthy(step)), step.error ? redactor.text(step.error) : null,
        JSON.stringify(request), response ? JSON.stringify(response) : null, Number(bodyOmitted), JSON.stringify(assertions),
    ];
}

/** Keep the newest runs of one target and environment, plus the newest healthy one and the baseline whatever their age. */
function applyRetention(targetType: RunTargetType, targetId: string, environmentId: string | null): void {
    const db = getDb();
    const group = [targetType, targetId, environmentId];
    const inGroup = 'target_type = ? AND target_id = ? AND environment_id IS ?';
    const expired = db.exec(
        `SELECT id FROM runs WHERE ${inGroup}
            AND id NOT IN (SELECT id FROM runs WHERE ${inGroup} ORDER BY started_at DESC, rowid DESC LIMIT ?)
            AND id NOT IN (SELECT id FROM runs WHERE ${inGroup} AND healthy = 1 ORDER BY started_at DESC, rowid DESC LIMIT 1)
            AND id NOT IN (SELECT run_id FROM flow_baselines)`,
        [...group, ...group, MAX_RUNS_PER_TARGET, ...group]
    );
    for (const [id] of expired[0]?.values ?? []) {
        db.run('DELETE FROM run_steps WHERE run_id = ?', [id]);
        db.run('DELETE FROM runs WHERE id = ?', [id]);
    }
}

function queryRuns(clause: string, params: any[]): RunRecord[] {
    const result = getDb().exec(
        `SELECT id, target_type, target_id, collection_id, environment_id, name, state, healthy, iterations,
            total_steps, passed_steps, failed_steps, started_at, completed_at, duration_ms
         FROM runs ${clause}`,
        params
    );
    return (result[0]?.values ?? []).map((row: any[]) => ({
        id: row[0], targetType: row[1], targetId: row[2], collectionId: row[3], environmentId: row[4], name: row[5],
        state: row[6], healthy: row[7] === 1, iterations: row[8], totalSteps: row[9], passedSteps: row[10],
        failedSteps: row[11], startedAt: row[12], completedAt: row[13], durationMs: row[14],
    }));
}

function withSteps(run: RunRecord): RunWithSteps {
    const result = getDb().exec(
        `SELECT id, run_id, seq, item_id, item_name, iteration, method, url, status, duration_ms, passed, healthy, error,
            request_json, response_json, body_omitted, assertions_json, step_id
         FROM run_steps WHERE run_id = ? ORDER BY seq`,
        [run.id]
    );
    const steps: RunStepRecord[] = (result[0]?.values ?? []).map((row: any[]) => ({
        id: row[0], runId: row[1], seq: row[2], itemId: row[3], itemName: row[4], iteration: row[5], method: row[6],
        url: row[7], status: row[8], durationMs: row[9], passed: row[10] === 1, healthy: row[11] === 1, error: row[12],
        request: JSON.parse(row[13]), response: row[14] === null ? null : JSON.parse(row[14]),
        bodyOmitted: row[15] === 1, assertions: JSON.parse(row[16]), stepId: row[17],
    }));
    return { ...run, steps };
}
