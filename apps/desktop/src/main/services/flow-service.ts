import { randomUUID as uuidv4 } from 'crypto';
import { getDb, markDirty } from '../storage/database';
import {
    AcceptBaselineResult, Flow, FlowCommand, FlowComparison, FlowDefinition, FlowExtraction, FlowRunOptions, FlowRunResult, FlowRunStatus, FlowStep, FlowStepResult,
} from '@everest/core';
import { CollectionVariableManager } from '../runtime/collection-variable-manager';
import { EnvironmentManager } from '../runtime/environment-manager';
import { ExtractedValue, FlowOutcome, FlowRunner, orderSteps } from '../runtime/flow-runner';
import { collectSecrets, credentialVariables } from '../utils/redact';
import { compareStep } from '../utils/response-diff';
import { getCollectionById, getItemWithAncestors } from './collection-service';
import { getGlobalScope } from './environment-service';
import {
    deleteRuns, getBaselineRunId, getRun, getSecretValues, isStepHealthy, RunStepInput, saveRun, setBaseline,
} from './run-service';

export type FlowUpdate = Pick<Flow, 'id' | 'name' | 'definition'>;

export interface FlowEvents {
    onStep?(event: { flowId: string; result: FlowStepResult }): void;
    onState?(status: FlowRunStatus): void;
}

const VARIABLE_NAME = /^[A-Za-z_][\w.-]*$/;

/** Active runs by flow ID */
const active = new Map<string, { runner: FlowRunner; done: Promise<unknown> }>();

// ─── CRUD ────────────────────────────────────────────────────────

export function getAllFlows(): Flow[] {
    const result = getDb().exec('SELECT id, name, definition_json, created_at, updated_at FROM flows ORDER BY name, created_at');
    return (result[0]?.values ?? []).map((row: any[]) => ({
        id: row[0], name: row[1], definition: JSON.parse(row[2]), createdAt: row[3], updatedAt: row[4],
    }));
}

export function createFlow(name: string): Flow {
    const now = Date.now();
    const flow: Flow = {
        id: uuidv4(), name: validateName(name), definition: { version: 1, start: null, steps: [] }, createdAt: now, updatedAt: now,
    };
    getDb().run(
        'INSERT INTO flows (id, name, definition_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        [flow.id, flow.name, JSON.stringify(flow.definition), now, now]
    );
    markDirty();
    return flow;
}

/** Save name and definition. During a run only the name, the extractions and the ignored paths can change. */
export function updateFlow(update: FlowUpdate): Flow {
    const current = getFlow(update.id);
    const flow: Flow = {
        ...current, name: validateName(update.name), definition: validateDefinition(update.definition), updatedAt: Date.now(),
    };

    const run = active.get(flow.id);
    if (run && structure(flow.definition) !== structure(current.definition)) {
        throw new Error('Steps and their order cannot change while the flow is running');
    }

    getDb().run(
        'UPDATE flows SET name = ?, definition_json = ?, updated_at = ? WHERE id = ?',
        [flow.name, JSON.stringify(flow.definition), flow.updatedAt, flow.id]
    );
    markDirty();
    run?.runner.updateDefinition(flow.definition);
    return flow;
}

/** Delete a flow with its runs and baselines. An active run is cancelled first, so it cannot be saved afterwards. */
export async function deleteFlow(id: string): Promise<void> {
    const run = active.get(id);
    if (run) {
        run.runner.cancel();
        await run.done.catch(() => undefined);
    }
    getDb().run('DELETE FROM flows WHERE id = ?', [id]);
    deleteRuns('flow', id);
    markDirty();
}

function getFlow(id: string): Flow {
    const flow = getAllFlows().find(f => f.id === id);
    if (!flow) throw new Error(`Flow ${id} not found`);
    return flow;
}

// ─── Validation ──────────────────────────────────────────────────

function validateName(name: string): string {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) throw new Error('A flow needs a name');
    return trimmed;
}

/** Check a definition and return it with known fields only, so nothing else can be stored. */
function validateDefinition(definition: FlowDefinition): FlowDefinition {
    if (definition?.version !== 1 || !Array.isArray(definition.steps)) throw new Error('Unsupported flow definition version');
    const start = definition.start ?? null;
    const steps = definition.steps.map(validateStep);

    const ids = new Set(steps.map(s => s.id));
    if (ids.size !== steps.length) throw new Error('Duplicate step ID in the flow');
    if (start !== null && !ids.has(start)) throw new Error('The start of the flow is an unknown step');
    for (const step of steps) {
        if (step.next !== null && !ids.has(step.next)) throw new Error(`Step ${step.id} continues with an unknown step`);
    }

    const valid: FlowDefinition = { version: 1, start, steps };
    const ordered = orderSteps(valid);
    const visited = new Set(ordered.map(s => s.id));
    // A chain without a cycle ends, so its last step has no successor
    if (visited.size !== ordered.length || ordered.at(-1)?.next) throw new Error('The flow contains a cycle');
    if (visited.size !== steps.length) throw new Error('The flow contains an unreachable step');
    return valid;
}

function validateStep(step: FlowStep): FlowStep {
    if (!step || typeof step.id !== 'string' || !step.id || typeof step.itemId !== 'string') throw new Error('Invalid step in the flow');
    const extract = (step.extract ?? []).map(validateExtraction);
    if (new Set(extract.map(e => e.id)).size !== extract.length) throw new Error(`Duplicate extraction ID in step ${step.id}`);
    const ignore = validateIgnore(step.ignore ?? [], step.id);
    return { id: step.id, itemId: step.itemId, next: step.next ?? null, extract, ...(ignore.length > 0 && { ignore }) };
}

/** Check ignored response paths and drop duplicates. An empty path covers the whole body. */
function validateIgnore(ignore: (string | null)[][], stepId: string): (string | null)[][] {
    const valid = Array.isArray(ignore)
        && ignore.every(path => Array.isArray(path) && path.every(part => part === null || typeof part === 'string'));
    if (!valid) throw new Error(`Invalid ignored path in step ${stepId}`);
    return [...new Map(ignore.map(path => [JSON.stringify(path), [...path]])).values()];
}

function validateExtraction({ id, variable, source, path, secret }: FlowExtraction): FlowExtraction {
    if (typeof id !== 'string' || !id) throw new Error('An extraction needs an ID');
    if (typeof variable !== 'string' || !VARIABLE_NAME.test(variable)) throw new Error(`Invalid variable name "${variable}"`);
    if (source !== 'body' && source !== 'header') throw new Error(`Invalid extraction source for "${variable}"`);
    const validPath = Array.isArray(path) && path.every(p => typeof p === 'string' || (Number.isInteger(p) && p >= 0));
    if (!validPath || (source === 'header' && (path.length !== 1 || typeof path[0] !== 'string' || !path[0]))) {
        throw new Error(`Invalid path for "${variable}"`);
    }
    return { id, variable, source, path: [...path], ...(secret === true && { secret }) };
}

const structure = (definition: FlowDefinition) => JSON.stringify(orderSteps(definition).map(s => [s.id, s.itemId]));

// ─── Running ─────────────────────────────────────────────────────

/** Run a flow and save the run. Rejects when the flow is already running or cannot start. */
export async function runFlow(flowId: string, options: FlowRunOptions, events: FlowEvents = {}): Promise<FlowRunResult> {
    if (active.has(flowId)) throw new Error('This flow is already running');
    const flow = getFlow(flowId);
    const environmentId = options.environmentId || null;

    const collectionIds = [...new Set(flow.definition.steps.flatMap(s => getItemWithAncestors(s.itemId)?.collectionId ?? []))];
    const secretVariables = (runner?: FlowRunner) => collectionIds.flatMap(id => getSecretValues(
        environmentId, getCollectionById(id)?.variables, runner?.getExecutions(), runner?.getAssignedVariables()));
    const initialSecrets = secretVariables();
    // Read before and after the run, because requests can be edited while it is paused
    const credentialNames = () => flow.definition.steps.flatMap(s => {
        const request = getItemWithAncestors(s.itemId)?.item.request;
        return request ? [...credentialVariables(request)] : [];
    });
    const initialNames = credentialNames();

    const runner = new FlowRunner(flow.definition, options.mode, {
        getItem: getItemWithAncestors,
        isHealthy: isStepHealthy,
        environment: new EnvironmentManager(environmentId, false),
        globals: getGlobalScope(),
        collectionVariables: id => new CollectionVariableManager(id, false),
    }, {
        onStep: result => events.onStep?.({ flowId, result }),
        onState: state => events.onState?.({ flowId, state }),
    });

    const execute = async (): Promise<FlowRunResult> => {
        const startedAt = Date.now();
        const outcome = await runner.run();
        const result: FlowRunResult = { flowId, ...outcome };
        try {
            const steps = toRunSteps(outcome);
            const completedAt = Date.now();
            result.runId = saveRun({
                targetType: 'flow',
                targetId: flowId,
                collectionId: null,
                environmentId,
                name: flow.name,
                state: outcome.state,
                iterations: 1,
                startedAt,
                completedAt,
                durationMs: completedAt - startedAt,
                steps,
                secretValues: [
                    ...initialSecrets,
                    ...secretVariables(runner),
                    ...secretExtractedValues(runner.getExtractedValues(), new Set([...initialNames, ...credentialNames()]), steps),
                ],
            });
        } catch (error: any) {
            console.error('[Flow] Failed to save run:', error.message);
        }
        try {
            // The first healthy run; later ones change nothing, so a changed API stays visible
            if (result.runId) setBaseline(result.runId, false);
        } catch (error: any) {
            console.error('[Flow] Failed to set baseline:', error.message);
        }
        return result;
    };

    const done = execute();
    active.set(flowId, { runner, done });
    let result: FlowRunResult;
    try {
        result = await done;
    } finally {
        active.delete(flowId);
    }
    const { steps: _steps, ...status } = result;
    events.onState?.(status);
    return result;
}

/** Does nothing when the flow is not running. */
export function controlFlow(flowId: string, command: FlowCommand): void {
    const runner = active.get(flowId)?.runner;
    if (command === 'next') runner?.next();
    else if (command === 'runRest') runner?.runRest();
    else if (command === 'cancel') runner?.cancel();
}

// ─── Baseline ────────────────────────────────────────────────────

/** Compare a saved run with the baseline of its environment, using the steps and ignored paths the flow has now. */
export function compareWithBaseline(flowId: string, runId?: string): FlowComparison {
    const run = runId ? getRun(runId) : null;
    if (run?.targetType !== 'flow' || run.targetId !== flowId) return { state: 'run-not-saved', canAccept: false, steps: [] };

    const baselineId = getBaselineRunId(flowId, run.environmentId);
    if (baselineId === run.id) return { state: 'is-baseline', canAccept: false, steps: [] };
    const baseline = baselineId && getRun(baselineId);
    if (!baseline) return { state: baselineId ? 'baseline-missing' : 'no-baseline', canAccept: run.healthy, steps: [] };

    return {
        state: 'compared',
        baseline: { runId: baseline.id, startedAt: baseline.startedAt },
        canAccept: run.healthy,
        steps: orderSteps(getFlow(flowId).definition).map(({ id, ignore }) => ({
            stepId: id,
            ...compareStep(baseline.steps.find(s => s.stepId === id), run.steps.find(s => s.stepId === id), ignore),
        })),
    };
}

/** Make a run the baseline of its flow and environment. Only a saved, healthy run of this flow is accepted. */
export function acceptBaseline(flowId: string, runId?: string): AcceptBaselineResult {
    const run = runId ? getRun(runId) : null;
    if (!run) return { accepted: false, reason: 'run-not-saved' };
    if (run.targetType !== 'flow' || run.targetId !== flowId) return { accepted: false, reason: 'other-flow' };
    if (!run.healthy) return { accepted: false, reason: 'not-healthy' };
    setBaseline(run.id, true);
    return { accepted: true };
}

function toRunSteps(outcome: FlowOutcome): RunStepInput[] {
    return outcome.steps.flatMap(({ request, ...step }) => (step.state === 'not-run' || !request ? [] : [{
        stepId: step.stepId, itemId: step.itemId, itemName: step.itemName, iteration: 0, request, response: step.response,
        testResults: step.testResults, passed: step.state === 'passed', error: step.error, duration: step.duration,
    }]));
}

/**
 * Extracted values to redact in the whole run: marked secret, extracted into a variable
 * that a request of the flow uses as a credential, or part of a credential that was seen.
 * Other values, such as IDs, stay readable.
 */
function secretExtractedValues(extracted: ExtractedValue[], credentialNames: Set<string>, steps: RunStepInput[]): string[] {
    const sensitive = [...collectSecrets(steps)];
    return extracted
        .filter(({ variable, value, secret }) =>
            value && (secret || credentialNames.has(variable) || sensitive.some(s => s.includes(value))))
        .flatMap(({ value }) => [value, ...leafValues(value)]);
}

/** Values inside an extracted object or array. The response can hold them with other formatting. */
function leafValues(value: string): string[] {
    const collect = (node: unknown): string[] => {
        if (node && typeof node === 'object') return Object.values(node).flatMap(collect);
        return typeof node === 'string' ? [node] : [];
    };
    if (!/^[[{]/.test(value)) return [];
    try {
        // Numbers as written, because large ones would be rounded
        return collect(JSON.parse(value, (_key, node, context?: { source?: string }) =>
            (typeof node === 'number' ? context?.source ?? String(node) : node)));
    } catch {
        return [];
    }
}
