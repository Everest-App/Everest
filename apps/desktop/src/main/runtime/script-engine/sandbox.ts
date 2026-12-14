import * as vm from 'vm';
import { 
    RuntimeScriptContext, 
    RuntimeScriptResult, 
    VariableMutation 
} from '@everest/core';
import { PmApiBuilder } from './pm-api';
import { ConsoleCapture } from './console-capture';

export interface SandboxOptions {
    timeoutMs?: number;
    sendRequestHandler: (req: any, cb?: (err: any, res: any) => void) => any;
}

export class ScriptSandbox {
    private defaultTimeout = 5000;
    private static sharedContext: vm.Context | null = null;

    private getOrCreateBaseContext(): vm.Context {
        if (!ScriptSandbox.sharedContext) {
            const cryptoObj = {
                randomUUID: () => require('crypto').randomUUID()
            };
            const baseSandbox: any = {
                JSON,
                Date,
                Math,
                Array,
                Object,
                String,
                Number,
                Boolean,
                RegExp,
                Error,
                Map,
                Set,
                Symbol,
                btoa,
                atob,
                parseInt,
                parseFloat,
                encodeURIComponent,
                decodeURIComponent,
                crypto: cryptoObj,
                Promise,
                setTimeout,
                clearTimeout,
                setInterval,
                clearInterval,
                Buffer
            };
            ScriptSandbox.sharedContext = vm.createContext(baseSandbox);
        }
        return ScriptSandbox.sharedContext;
    }

    public async execute(
        script: string, 
        context: RuntimeScriptContext, 
        options: SandboxOptions
    ): Promise<RuntimeScriptResult> {
        if (!script || !script.trim()) {
            return {
                success: true,
                assertions: [],
                consoleOutput: [],
                executionTimeMs: 0
            };
        }

        const startTime = performance.now();
        const consoleCapture = new ConsoleCapture();
        const sandboxConsole = consoleCapture.createSandboxConsole();
        
        const pmBuilder = new PmApiBuilder(context, options.sendRequestHandler);
        const pm = pmBuilder.build();

        const vmContext = this.getOrCreateBaseContext();
        vmContext.pm = pm;
        vmContext.console = sandboxConsole;

        // Wrap script in an async IIFE to support await and isolate variables
        const wrappedScript = `
            (async function() {
                try {
                    ${script}
                } catch (err) {
                    throw err;
                }
            })();
        `;

        try {
            const vmScript = new vm.Script(wrappedScript);
            
            // Wait for the async IIFE to complete
            const promise = vmScript.runInContext(vmContext, {
                timeout: options.timeoutMs || this.defaultTimeout,
                displayErrors: true
            });
            
            await promise;

            const endTime = performance.now();
            const mutatedScopes = pmBuilder.getMutatedScopes();
            
            // Calculate diffs for variable mutations
            const mutations = this.calculateMutations(context.scopes, mutatedScopes);
            
            return {
                success: true,
                assertions: pmBuilder.getAssertions(),
                consoleOutput: consoleCapture.getEntries(),
                mutations,
                requestOverrides: pmBuilder.getRequestMutations(),
                executionTimeMs: endTime - startTime
            };

        } catch (error: any) {
            const endTime = performance.now();
            
            // Even on error, we might have partial assertions, console logs and variable changes
            return {
                success: false,
                error: error.message || String(error),
                assertions: pmBuilder.getAssertions(),
                consoleOutput: consoleCapture.getEntries(),
                mutations: this.calculateMutations(context.scopes, pmBuilder.getMutatedScopes()),
                executionTimeMs: endTime - startTime
            };
        }
    }

    private calculateMutations(original: any, mutated: any) {
        const result: any = {
            local: [],
            environment: [],
            collection: [],
            global: []
        };

        for (const scope of Object.keys(result)) {
            const origScope = original[scope] || {};
            const mutScope = mutated[scope] || {};

            // Find additions and updates
            for (const key of Object.keys(mutScope)) {
                if (origScope[key] !== mutScope[key]) {
                    result[scope].push({
                        operation: 'set',
                        key,
                        value: mutScope[key]
                    });
                }
            }

            // Find deletions
            for (const key of Object.keys(origScope)) {
                if (!(key in mutScope)) {
                    result[scope].push({
                        operation: 'unset',
                        key
                    });
                }
            }
        }

        return result;
    }
}
