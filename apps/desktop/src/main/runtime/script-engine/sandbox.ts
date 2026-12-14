import { randomUUID } from 'crypto';
import {
    newQuickJSWASMModuleFromVariant,
    QuickJSContext,
    QuickJSHandle,
    QuickJSRuntime,
    QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import quickJsVariant from '@jitl/quickjs-singlefile-cjs-release-sync';
import {
    ConsoleEntry,
    HTTP_METHODS,
    RequestConfig,
    ResponseData,
    RuntimeScriptContext,
    RuntimeScriptResult,
    RuntimeTestAssertion,
    VariableMutations,
    VariableResolver,
    VariableScopeMap,
} from '@everest/core';
import { GUEST_PRELUDE } from './guest-prelude';
import { parseSendRequest } from './send-request';

export interface SandboxOptions {
    /** Time the script may spend executing. Waiting does not count. */
    timeoutMs?: number;
    /** Total time the script may take, including waiting for timers and requests. */
    waitLimitMs?: number;
    signal?: AbortSignal;
    /** Performs the request for pm.sendRequest. */
    sendRequest: (config: RequestConfig) => Promise<ResponseData>;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_WAIT_LIMIT_MS = 60_000;
const COLLECT_TIMEOUT_MS = 1_000;
const MEMORY_LIMIT = 128 * 1024 * 1024;
const STACK_LIMIT = 256 * 1024;
const MAX_LOG_ENTRIES = 1_000;
const MAX_LOG_LENGTH = 100_000;

const WRITABLE_SCOPES = ['local', 'environment', 'collection', 'global'] as const;

/**
 * Runs user scripts in QuickJS compiled to WebAssembly. A script has no access
 * to Node, Electron or any host object: it only sees what guest-prelude.ts
 * defines. Each run gets its own WebAssembly instance (about 3 ms), so nothing
 * leaks between scripts and a script that crashes its instance affects only itself.
 */
export class ScriptSandbox {
    public async execute(
        script: string,
        context: RuntimeScriptContext,
        options: SandboxOptions
    ): Promise<RuntimeScriptResult> {
        if (!script || !script.trim()) {
            return { success: true, assertions: [], consoleOutput: [], executionTimeMs: 0 };
        }
        const startTime = performance.now();
        const module = await newQuickJSWASMModuleFromVariant(quickJsVariant);
        const run = new ScriptRun(module, context, options);
        const result = await run.execute(script);
        return { ...result, executionTimeMs: performance.now() - startTime };
    }
}

class ScriptRun {
    private readonly runtime: QuickJSRuntime;
    private readonly vm: QuickJSContext;
    private readonly timeoutMs: number;
    private readonly logs: ConsoleEntry[] = [];

    /** Timers and requests the script is waiting for, with their cancel functions. */
    private readonly operations = new Map<number, () => void>();
    private guest?: QuickJSHandle;

    private usedMs = 0;
    private sliceStart = 0;
    private collecting = false;
    private timedOut = false;

    private mainDone = false;
    private error?: string;
    private pendingTests = 0;
    private finish?: () => void;

    constructor(
        module: QuickJSWASMModule,
        private readonly context: RuntimeScriptContext,
        private readonly options: SandboxOptions
    ) {
        this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
        this.runtime = module.newRuntime();
        this.runtime.setMemoryLimit(MEMORY_LIMIT);
        this.runtime.setMaxStackSize(STACK_LIMIT);
        this.runtime.setInterruptHandler(() => {
            const elapsed = performance.now() - this.sliceStart;
            if (this.collecting) return elapsed > COLLECT_TIMEOUT_MS;
            if (this.usedMs + elapsed > this.timeoutMs) this.timedOut = true;
            return this.timedOut;
        });
        this.vm = this.runtime.newContext();
    }

    public async execute(script: string): Promise<Omit<RuntimeScriptResult, 'executionTimeMs'>> {
        const { signal } = this.options;
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => this.fail('Request cancelled');

        try {
            await new Promise<void>(resolve => {
                this.finish = () => { this.finish = undefined; resolve(); };
                if (signal?.aborted) return onAbort();
                signal?.addEventListener('abort', onAbort, { once: true });
                const waitLimit = this.options.waitLimitMs || DEFAULT_WAIT_LIMIT_MS;
                waitTimer = setTimeout(() => this.fail(`Script did not finish within ${waitLimit}ms`), waitLimit);

                this.enterGuest(() => {
                    this.installPrelude();
                    // The newline keeps a trailing line comment from swallowing the wrapper
                    const main = this.unwrap(this.vm.evalCode(`(async function () {\n${script}\n})`, 'script.js'));
                    try {
                        this.callGuest('start', main).dispose();
                    } finally {
                        main.dispose();
                    }
                });
            });
            return this.collect();
        } finally {
            clearTimeout(waitTimer);
            signal?.removeEventListener('abort', onAbort);
            for (const cancel of this.operations.values()) cancel();
            this.operations.clear();
            this.dispose();
        }
    }

    // ── Running guest code ───────────────────────────────────────

    /** Run guest code and its promise jobs, then decide whether the script is finished. */
    private enterGuest(action: () => void): void {
        if (!this.finish) return;
        this.sliceStart = performance.now();
        try {
            action();
            const jobs = this.runtime.executePendingJobs();
            if (jobs.error) this.error ??= this.describe(jobs.error);
        } catch (err: any) {
            this.error ??= err.message || String(err);
        }
        this.usedMs += performance.now() - this.sliceStart;

        if (this.timedOut) {
            this.error = `Script timed out after ${this.timeoutMs}ms`;
            this.finish();
        } else if (this.error !== undefined) {
            this.finish();
        } else if (this.operations.size === 0) {
            // Nothing left that could resume the script
            if (!this.mainDone || this.pendingTests > 0) this.error = 'Script is waiting for a promise that never resolves';
            this.finish();
        }
    }

    private fail(message: string): void {
        this.error ??= message;
        this.finish?.();
    }

    private callGuest(name: string, ...args: QuickJSHandle[]): QuickJSHandle {
        const fn = this.vm.getProp(this.guest!, name);
        try {
            return this.unwrap(this.vm.callFunction(fn, this.vm.undefined, ...args));
        } finally {
            fn.dispose();
        }
    }

    private unwrap(result: ReturnType<QuickJSContext['evalCode']>): QuickJSHandle {
        if (result.error) throw new Error(this.describe(result.error));
        return result.value;
    }

    private describe(errorHandle: QuickJSHandle): string {
        const error = this.vm.dump(errorHandle);
        errorHandle.dispose();
        return error && typeof error === 'object' ? `${error.name}: ${error.message}` : String(error);
    }

    // ── Host functions ───────────────────────────────────────────

    private installPrelude(): void {
        const { vm, context } = this;
        const host = vm.newObject();
        const define = (name: string, fn: (...args: any[]) => string | number | undefined | void) => {
            const handle = vm.newFunction(name, (...args) => {
                const value = fn(...args.map(a => vm.dump(a)));
                if (typeof value === 'string') return vm.newString(value);
                if (typeof value === 'number') return vm.newNumber(value);
                return vm.undefined;
            });
            vm.setProp(host, name, handle);
            handle.dispose();
        };

        define('log', (level, args) => this.log(level, args));
        define('done', error => {
            this.mainDone = true;
            if (error !== undefined) this.error ??= String(error);
        });
        define('hold', delta => { this.pendingTests += delta; });
        define('body', () => context.response?.body ?? '');
        define('uuid', () => randomUUID());
        define('btoa', text => Buffer.from(String(text), 'latin1').toString('base64'));
        define('atob', text => Buffer.from(String(text), 'base64').toString('latin1'));
        define('dynamic', key => new VariableResolver().get(String(key)));
        define('cookie', name => {
            try { return context.cookies?.get(context.request.url, String(name))?.value; } catch { return undefined; }
        });
        define('timer', (id, ms, repeat) => {
            const fire = () => {
                if (!repeat) this.operations.delete(id);
                this.fire(id);
            };
            const timer = repeat ? setInterval(fire, ms) : setTimeout(fire, ms);
            this.operations.set(id, () => clearTimeout(timer));
        });
        define('clearTimer', id => {
            this.operations.get(id)?.();
            this.operations.delete(id);
        });
        define('send', (id, target) => {
            this.operations.set(id, () => {});
            this.send(target).then(payload => {
                if (this.operations.delete(id)) this.fire(id, payload);
            });
        });

        const init = vm.newString(JSON.stringify({
            info: context.info,
            scopes: Object.fromEntries(Object.entries(context.scopes).map(([name, scope]) => [name, Object.entries(scope || {})])),
            request: {
                url: context.request.url,
                method: context.request.method,
                headers: context.request.headers,
                body: context.request.body,
            },
            response: context.response && { ...context.response, body: undefined },
        }));
        const prelude = this.unwrap(vm.evalCode(GUEST_PRELUDE, 'prelude.js'));
        this.guest = this.unwrap(vm.callFunction(prelude, vm.undefined, host, init));
        prelude.dispose();
        init.dispose();
        host.dispose();
    }

    private fire(id: number, payload?: string): void {
        this.enterGuest(() => {
            const idHandle = this.vm.newNumber(id);
            const payloadHandle = payload === undefined ? this.vm.undefined : this.vm.newString(payload);
            try {
                this.callGuest('fire', idHandle, payloadHandle).dispose();
            } finally {
                idHandle.dispose();
                payloadHandle.dispose();
            }
        });
    }

    private async send(target: string): Promise<string> {
        try {
            const response = await this.options.sendRequest(parseSendRequest(JSON.parse(target)));
            return JSON.stringify({ response });
        } catch (err: any) {
            return JSON.stringify({ error: err.message || String(err) });
        }
    }

    private log(level: any, argsJson: any): void {
        if (this.logs.length > MAX_LOG_ENTRIES) return;
        const full = this.logs.length === MAX_LOG_ENTRIES;
        const args: string[] = full ? ['Console output limit reached'] : JSON.parse(argsJson);
        this.logs.push({
            level: full || !['log', 'info', 'warn', 'error'].includes(level) ? 'warn' : level,
            args: args.map(a => String(a).slice(0, MAX_LOG_LENGTH)),
            timestamp: Date.now(),
        });
    }

    // ── Results ──────────────────────────────────────────────────

    /** Read the results back. The script controls them, so every field is checked. */
    private collect(): Omit<RuntimeScriptResult, 'executionTimeMs'> {
        let raw: any = {};
        if (this.guest) {
            try {
                this.collecting = true;
                this.sliceStart = performance.now();
                this.runtime.setMemoryLimit(MEMORY_LIMIT * 2);
                const handle = this.callGuest('result');
                raw = JSON.parse(this.vm.getString(handle)) || {};
                handle.dispose();
            } catch (err: any) {
                this.error ??= `Could not read script results: ${err.message}`;
            }
        }

        return {
            success: this.error === undefined,
            error: this.error,
            assertions: readAssertions(raw.assertions),
            consoleOutput: this.logs,
            mutations: raw.scopes ? diffScopes(this.context.scopes, raw.scopes) : undefined,
            requestOverrides: readRequest(this.context.request, raw.request),
            nextRequest: raw.nextRequest === null || typeof raw.nextRequest === 'string' ? raw.nextRequest : undefined,
        };
    }

    private dispose(): void {
        try {
            this.guest?.dispose();
            this.vm.dispose();
            this.runtime.dispose();
        } catch {
            // The script crashed its WebAssembly instance, which is discarded anyway
        }
    }
}

function readAssertions(value: any): RuntimeTestAssertion[] {
    if (!Array.isArray(value)) return [];
    return value.map(a => ({
        name: String(a?.name),
        passed: a?.passed === true,
        durationMs: Number(a?.durationMs) || 0,
        ...(a?.error !== undefined && { error: String(a.error) }),
        ...(a?.stack !== undefined && { stack: String(a.stack) }),
    }));
}

function diffScopes(before: VariableScopeMap, after: any): VariableMutations {
    const result: VariableMutations = { local: [], environment: [], collection: [], global: [] };
    for (const scope of WRITABLE_SCOPES) {
        const previous = new Map(Object.entries(before[scope] || {}));
        const entries: any[] = Array.isArray(after[scope]) ? after[scope] : [];
        const current = new Map<string, any>(entries.map(([key, value]) => [String(key), value]));
        current.delete('__proto__');
        for (const [key, value] of current) {
            if (!previous.has(key) || previous.get(key) !== value) result[scope].push({ operation: 'set', key, value });
        }
        for (const key of previous.keys()) {
            if (!current.has(key)) result[scope].push({ operation: 'unset', key });
        }
    }
    return result;
}

function readRequest(original: RequestConfig, value: any): Partial<RequestConfig> {
    const { url, method, body, headers } = original;
    if (!value || typeof value !== 'object') return { url, method, body, headers };
    return {
        url: typeof value.url === 'string' ? value.url : url,
        method: HTTP_METHODS.includes(value.method) ? value.method : method,
        body: value.body && typeof value.body === 'object'
            ? { ...body, ...(typeof value.body.raw === 'string' && { raw: value.body.raw }) }
            : body,
        headers: Array.isArray(value.headers)
            ? value.headers.map((h: any) => ({
                id: String(h?.id),
                key: String(h?.key ?? ''),
                value: String(h?.value ?? ''),
                enabled: h?.enabled !== false,
            }))
            : headers,
    };
}
