import { 
    RequestConfig, 
    CollectionItem,
    RuntimeScriptContext,
    RuntimeRunnerItemResult,
    CookieJar,
    ConsoleEntry,
    ScriptLevel
} from '@everest/core';
import { ScriptSandbox } from './script-engine/sandbox';
import { RequestExecutor } from './request-executor';
import { RuntimeVariableResolver } from './variable-resolver';
import { TestResultEngine, RecordedAssertion } from './test-result-engine';

export interface ExecutionOptions {
    iteration: number;
    iterationCount: number;
    cookieJar: CookieJar;
    requestTimeout?: number;
    scriptTimeout?: number;
    abortSignal?: AbortSignal;
    // Context scripts
    collectionPreRequest?: string;
    folderPreRequest?: string;
    collectionTest?: string;
    folderTest?: string;
}

export class RuntimeEngine {
    private sandbox: ScriptSandbox;
    private executor: RequestExecutor;

    constructor(
        private variableResolver: RuntimeVariableResolver,
        private testResultEngine: TestResultEngine,
        executor?: RequestExecutor
    ) {
        this.sandbox = new ScriptSandbox();
        this.executor = executor ?? new RequestExecutor();
    }

    public async executeRequest(
        item: CollectionItem,
        options: ExecutionOptions
    ): Promise<RuntimeRunnerItemResult> {
        if (!item.request) {
            throw new Error('Item does not have a request');
        }

        const timing = {
            preRequestScriptMs: 0,
            variableResolutionMs: 0,
            httpRequestMs: 0,
            testScriptMs: 0,
            totalMs: 0
        };

        const startTime = performance.now();
        let interpolatedRequest = { ...item.request }; // Clone

        // The editor stores scripts on the request; older rows keep them on the item
        const preRequestScript = item.request.preRequestScript ?? item.preRequestScript;
        const testScript = item.request.testScript ?? item.testScript;

        const info = {
            iteration: options.iteration,
            iterationCount: options.iterationCount,
            requestName: item.name,
            requestId: item.id
        };
        const allLogs: ConsoleEntry[] = [];
        const assertions: RecordedAssertion[] = [];
        const scriptErrors: string[] = [];
        let nextRequest: string | null | undefined;

        const runPhase = async (script: string | undefined, level: ScriptLevel, context: RuntimeScriptContext) => {
            if (!script?.trim()) return undefined;
            const result = await this.runScript(script, context, options);
            allLogs.push(...result.consoleOutput);
            assertions.push(...result.assertions.map(a => ({ ...a, level, timestamp: Date.now() })));
            if (result.error) scriptErrors.push(`${level} ${context.info.eventName} script: ${result.error}`);
            if (result.nextRequest !== undefined) nextRequest = result.nextRequest;
            return result;
        };

        // --- Phase 1: Pre-request Scripts ---
        const preReqStartTime = performance.now();
        const runPreRequest = async (script: string | undefined, level: ScriptLevel) => {
            const result = await runPhase(script, level, {
                request: interpolatedRequest,
                scopes: this.variableResolver.getCurrentScopes(),
                cookies: options.cookieJar,
                info: { ...info, eventName: 'pre-request' }
            });
            // Later scripts and the request itself see the changes
            if (result?.requestOverrides) interpolatedRequest = { ...interpolatedRequest, ...result.requestOverrides };
            return result;
        };
        await runPreRequest(options.collectionPreRequest, 'collection');
        await runPreRequest(options.folderPreRequest, 'folder');
        const preReqResult = await runPreRequest(preRequestScript, 'request');

        timing.preRequestScriptMs = performance.now() - preReqStartTime;

        // --- Phase 2: Variable Resolution ---
        const varResStartTime = performance.now();
        interpolatedRequest = this.variableResolver.getCoreResolver().replaceInObject(interpolatedRequest);
        timing.variableResolutionMs = performance.now() - varResStartTime;

        // --- Phase 3: HTTP Request ---
        const reqStartTime = performance.now();
        let response;
        let requestError;
        try {
            response = await this.executor.execute(interpolatedRequest, {
                cookieJar: options.cookieJar,
                timeoutMs: options.requestTimeout,
                signal: options.abortSignal,
            });
        } catch (err: any) {
            requestError = err;
        }
        timing.httpRequestMs = performance.now() - reqStartTime;

        // --- Phase 4: Test Scripts ---
        const testStartTime = performance.now();
        const testContext: RuntimeScriptContext = {
            request: interpolatedRequest,
            response,
            scopes: this.variableResolver.getCurrentScopes(),
            cookies: options.cookieJar,
            info: { ...info, eventName: 'test' }
        };

        let testResult;
        if (response) {
            testResult = await runPhase(testScript, 'request', testContext);
            await runPhase(options.folderTest, 'folder', testContext);
            await runPhase(options.collectionTest, 'collection', testContext);
        }

        timing.testScriptMs = performance.now() - testStartTime;
        timing.totalMs = performance.now() - startTime;

        // Aggregate test results
        const passed = assertions.filter(a => a.passed).length;
        const failed = assertions.filter(a => !a.passed).length;

        // Record overall result
        const result: RuntimeRunnerItemResult = {
            itemId: item.id,
            itemName: item.name,
            iteration: options.iteration,
            request: interpolatedRequest,
            response,
            error: requestError ? String(requestError) : scriptErrors.join('\n') || undefined,
            nextRequest,
            testResults: assertions,
            passed: failed === 0 && !requestError && scriptErrors.length === 0,
            duration: timing.totalMs,
            testSummary: {
                total: assertions.length,
                passed,
                failed
            },
            consoleLogs: allLogs.map(l => `[${l.level.toUpperCase()}] ${l.args.join(' ')}`),
            
            // Runtime specific extensions
            preRequestResult: preReqResult,
            testScriptResult: testResult,
            timing
        };

        this.testResultEngine.recordResult(result);
        return result;
    }

    private async runScript(
        script: string, 
        context: RuntimeScriptContext, 
        options: ExecutionOptions
    ) {
        // Refresh scopes to ensure latest mutations from previous scripts are visible
        context.scopes = this.variableResolver.getCurrentScopes();
        
        const result = await this.sandbox.execute(script, context, {
            timeoutMs: options.scriptTimeout,
            signal: options.abortSignal,
            sendRequest: config => this.executor.execute(
                this.variableResolver.getCoreResolver().replaceInObject({ ...config, verifyTls: context.request.verifyTls }),
                { cookieJar: options.cookieJar, timeoutMs: options.requestTimeout, signal: options.abortSignal }
            )
        });

        if (result.mutations) {
            this.variableResolver.applyMutations(result.mutations);
        }
        
        return result;
    }
}
