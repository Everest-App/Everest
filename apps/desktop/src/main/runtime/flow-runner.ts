import type {
    CollectionItem, FlowDefinition, FlowRunMode, FlowStep, FlowStepResult, RunnerState, RuntimeRunnerItemResult, VariableMutation,
} from '@everest/core';
import type { ItemWithAncestors } from '../services/collection-service';
import type { CollectionVariableManager } from './collection-variable-manager';
import type { EnvironmentManager } from './environment-manager';
import { createCookieJar } from './cookie-jar';
import { extractValue } from './flow-extract';
import { IterationDataManager } from './iteration-data-manager';
import { RequestExecutor } from './request-executor';
import { RuntimeEngine } from './runtime-engine';
import { TestResultEngine } from './test-result-engine';
import { RuntimeVariableResolver } from './variable-resolver';

type HealthInput = Pick<RuntimeRunnerItemResult, 'passed' | 'testResults' | 'response'>;

/** Everything the runner needs from outside, so it can run without Electron. */
export interface FlowServices {
    getItem(itemId: string): ItemWithAncestors | null;
    isHealthy(step: HealthInput): boolean;
    environment: EnvironmentManager;
    globals: Record<string, string>;
    /** Called once per collection and run */
    collectionVariables(collectionId: string): CollectionVariableManager;
}

export interface FlowHooks {
    onStep?(result: FlowStepResult): void;
    /** 'running' and 'paused'. The final state is the result of run(). */
    onState?(state: RunnerState): void;
}

export interface ExtractedValue {
    variable: string;
    value: string;
    /** The extraction was marked secret at any time during the run */
    secret: boolean;
}

export interface FlowOutcome {
    state: RunnerState;
    /** In flow order, including steps that did not run */
    steps: FlowStepResult[];
}

const extractionKey = (stepId: string, extractionId: string) => JSON.stringify([stepId, extractionId]);

/** Steps in execution order. Only valid definitions are stored, so the links always end. */
export function orderSteps(definition: FlowDefinition): FlowStep[] {
    const byId = new Map(definition.steps.map(s => [s.id, s]));
    const ordered: FlowStep[] = [];
    let step = definition.start === null ? undefined : byId.get(definition.start);
    while (step && ordered.length < definition.steps.length) {
        ordered.push(step);
        step = step.next === null ? undefined : byId.get(step.next);
    }
    return ordered;
}

/** Runs the steps of one flow in order, passing variables from step to step. Use once. */
export class FlowRunner {
    private readonly results = new Map<string, FlowStepResult>();
    /** Extractions as last applied, by step and extraction ID */
    private readonly applied = new Map<string, string>();
    private readonly collections = new Map<string, CollectionVariableManager>();
    private readonly assigned = new Map<string, VariableMutation>();
    private readonly executions: RuntimeRunnerItemResult[] = [];
    private readonly abortController = new AbortController();
    private readonly executor = new RequestExecutor();
    private readonly cookieJar = createCookieJar();
    private readonly extractedValues: { key: string; variable: string; value: string }[] = [];
    private readonly secretExtractions = new Set<string>();
    private flowScope: Record<string, any> = {};
    private resumeRun?: () => void;

    constructor(
        private definition: FlowDefinition,
        private mode: FlowRunMode,
        private readonly services: FlowServices,
        private readonly hooks: FlowHooks = {},
    ) {
        this.updateDefinition(definition);
    }

    /** Rejects without sending anything when the flow is empty or a request no longer exists. */
    public async run(): Promise<FlowOutcome> {
        const order = orderSteps(this.definition).map(s => s.id);
        if (order.length === 0) throw new Error('The flow has no steps');
        order.forEach((id, i) => {
            const step = this.step(id);
            const item = this.findRequest(step.itemId)?.item;
            if (!item) throw new Error(`Step ${i + 1} uses a request that no longer exists`);
            this.results.set(id, {
                stepId: id, itemId: step.itemId, itemName: item.name, state: 'idle', request: item.request,
                testResults: [], consoleOutput: [], extracted: [], duration: 0,
            });
        });

        this.hooks.onState?.('running');
        let state: RunnerState = 'completed';
        for (const [i, id] of order.entries()) {
            if (i > 0 && this.mode === 'step') await this.pause();
            if (this.cancelled) break;
            if (!this.applyExtractions(order.slice(0, i)) || !await this.runStep(id)) {
                state = 'error';
                break;
            }
        }
        if (this.cancelled) state = 'cancelled';

        for (const result of this.results.values()) {
            if (result.state === 'idle') this.report({ ...result, state: 'not-run', request: undefined });
        }
        return { state, steps: [...this.results.values()] };
    }

    /** Continue with one step. Does nothing unless the run is paused. */
    public next(): void {
        this.resumeRun?.();
    }

    public runRest(): void {
        this.mode = 'all';
        this.resumeRun?.();
    }

    public cancel(): void {
        this.abortController.abort();
        this.resumeRun?.();
    }

    /** Use edited extractions from the next step on. Steps and their order must be the same. */
    public updateDefinition(definition: FlowDefinition): void {
        this.definition = definition;
        for (const step of definition.steps) {
            for (const extraction of step.extract) {
                if (extraction.secret) this.secretExtractions.add(extractionKey(step.id, extraction.id));
            }
        }
    }

    /** Every variable value seen after a step, whoever set it. Used to find values of secret variables. */
    public getAssignedVariables(): VariableMutation[] {
        return [...this.assigned.values()];
    }

    /** Every value an extraction produced, including replaced ones. */
    public getExtractedValues(): ExtractedValue[] {
        return this.extractedValues.map(({ key, variable, value }) => ({ variable, value, secret: this.secretExtractions.has(key) }));
    }

    /** Raw engine results, which include the changes made by request scripts. */
    public getExecutions(): RuntimeRunnerItemResult[] {
        return this.executions;
    }

    private get cancelled(): boolean {
        return this.abortController.signal.aborted;
    }

    private async pause(): Promise<void> {
        if (this.cancelled) return;
        const resumed = new Promise<void>(resolve => { this.resumeRun = resolve; });
        this.hooks.onState?.('paused');
        await resumed;
        this.resumeRun = undefined;
        if (!this.cancelled) this.hooks.onState?.('running');
    }

    private step(id: string): FlowStep {
        return this.definition.steps.find(s => s.id === id)!;
    }

    private findRequest(itemId: string): ItemWithAncestors | null {
        const found = this.services.getItem(itemId);
        return found?.item.type === 'request' && found.item.request ? found : null;
    }

    private report(result: FlowStepResult): void {
        this.results.set(result.stepId, result);
        this.hooks.onStep?.(result);
    }

    private async runStep(id: string): Promise<boolean> {
        const pending = this.results.get(id)!;
        this.report({ ...pending, state: 'running' });

        // Read again, because the request can be edited or deleted while the run is paused
        const found = this.findRequest(pending.itemId);
        if (!found) {
            this.report({ ...pending, state: 'failed', error: 'The request no longer exists' });
            return false;
        }

        const resolver = new RuntimeVariableResolver(
            this.services.environment, this.collectionVariables(found.collectionId), new IterationDataManager(), this.services.globals);
        resolver.applyMutations({
            local: Object.entries(this.flowScope).map(([key, value]) => ({ operation: 'set', key, value })),
            environment: [], collection: [], global: [],
        });

        let execution: RuntimeRunnerItemResult;
        try {
            execution = await new RuntimeEngine(resolver, new TestResultEngine(), this.executor).executeRequest(found.item, {
                iteration: 0,
                iterationCount: 1,
                cookieJar: this.cookieJar,
                abortSignal: this.abortController.signal,
                collectionPreRequest: found.collectionPreRequest,
                folderPreRequest: found.folderPreRequest,
                collectionTest: found.collectionTest,
                folderTest: found.folderTest,
            });
        } catch (error: any) {
            this.report({ ...pending, itemName: found.item.name, state: 'failed', error: String(error?.message ?? error) });
            return false;
        }

        this.executions.push(execution);
        const scopes = resolver.getCurrentScopes();
        this.flowScope = { ...scopes.local };
        for (const scope of Object.values(scopes)) this.recordValues(scope);

        const healthy = this.services.isHealthy(execution);
        const result = this.toStepResult(id, found.item, execution, healthy);
        this.results.set(id, result);
        if (healthy) return this.applyExtractions([id], true);
        this.report(result);
        return false;
    }

    private collectionVariables(collectionId: string): CollectionVariableManager {
        let manager = this.collections.get(collectionId);
        if (!manager) {
            manager = this.services.collectionVariables(collectionId);
            this.collections.set(collectionId, manager);
        }
        return manager;
    }

    private toStepResult(stepId: string, item: CollectionItem, execution: RuntimeRunnerItemResult, healthy: boolean): FlowStepResult {
        const consoleOutput = [...execution.consoleLogs];
        if (execution.nextRequest !== undefined) {
            consoleOutput.push('[WARN] setNextRequest is ignored in a flow. Steps run in the order of the flow.');
        }
        const failed = execution.testSummary.failed;
        const reason = failed > 0 ? `${failed} of ${execution.testSummary.total} assertions failed`
            : `Status ${execution.response?.status} and no assertion that accepts it`;
        return {
            stepId,
            itemId: item.id,
            itemName: item.name,
            state: healthy ? 'passed' : 'failed',
            request: execution.request,
            response: execution.response,
            testResults: execution.testResults,
            consoleOutput,
            error: execution.error ?? (healthy ? undefined : reason),
            extracted: [],
            duration: execution.duration,
        };
    }

    /**
     * Apply the extractions of finished steps that are new or changed since they were
     * last applied. Returns false when one of them fails, which also fails its step.
     */
    private applyExtractions(stepIds: string[], alwaysReport = false): boolean {
        for (const id of stepIds) {
            const result = this.results.get(id)!;
            const values = new Map(result.extracted.map(e => [e.extractionId, e]));
            const errors: string[] = [];
            let changed = alwaysReport;

            for (const extraction of this.step(id).extract) {
                const key = extractionKey(id, extraction.id);
                const content = JSON.stringify([extraction.variable, extraction.source, extraction.path]);
                if (this.applied.get(key) === content) continue;
                this.applied.set(key, content);
                changed = true;
                try {
                    const value = extractValue(result.response!, extraction);
                    this.flowScope[extraction.variable] = value;
                    this.extractedValues.push({ key, variable: extraction.variable, value });
                    this.recordValues({ [extraction.variable]: value });
                    values.set(extraction.id, { extractionId: extraction.id, variable: extraction.variable, value });
                } catch (error: any) {
                    errors.push(error.message);
                }
            }

            if (changed) {
                this.report({
                    ...result,
                    extracted: [...values.values()],
                    ...(errors.length > 0 && { state: 'failed', error: errors.join('\n') }),
                });
            }
            if (errors.length > 0) return false;
        }
        return true;
    }

    private recordValues(scope: Record<string, any>): void {
        for (const [key, value] of Object.entries(scope)) {
            this.assigned.set(JSON.stringify([key, String(value)]), { operation: 'set', key, value });
        }
    }
}
