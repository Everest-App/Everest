import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@everest/core';
import { RequestConfig, RuntimeScriptResult, ScriptResult, SendRequestResult } from '@everest/core';
import { saveToHistory } from '../services/history-service';
import { getSecretValues } from '../services/run-service';
import { getCollectionById, getItemWithAncestors } from '../services/collection-service';
import { getGlobalScope } from '../services/environment-service';
import { RuntimeEngine } from '../runtime/runtime-engine';
import { RequestExecutor } from '../runtime/request-executor';
import { RuntimeVariableResolver } from '../runtime/variable-resolver';
import { TestResultEngine } from '../runtime/test-result-engine';
import { EnvironmentManager } from '../runtime/environment-manager';
import { CollectionVariableManager } from '../runtime/collection-variable-manager';
import { IterationDataManager } from '../runtime/iteration-data-manager';

const sharedExecutor = new RequestExecutor();

// In-flight requests keyed by request ID. Tabs can send concurrently, so
// REQUEST_CANCEL must abort the request it names and leave the others running.
const inFlight = new Map<string, AbortController>();

export function registerRequestHandlers(): void {
    ipcMain.handle(IPC_CHANNELS.REQUEST_SEND, async (_event, config: RequestConfig, environmentId?: string, collectionItemId?: string): Promise<SendRequestResult> => {
        const controller = new AbortController();
        inFlight.set(config.id, controller);
        try {
            // Find the collection item and ancestor scripts if applicable
            let item: any = { id: `item-${Date.now()}`, name: config.url, request: config };
            let collectionId = '';
            let collectionPreReq = '';
            let collectionTest = '';
            let folderPreReq = '';
            let folderTest = '';

            if (collectionItemId) {
                const fetched = getItemWithAncestors(collectionItemId);
                if (fetched) {
                    item = fetched.item;
                    item.request = config; // Override with the edited config from the UI
                    collectionId = fetched.collectionId;
                    collectionPreReq = fetched.collectionPreRequest;
                    collectionTest = fetched.collectionTest;
                    folderPreReq = fetched.folderPreRequest;
                    folderTest = fetched.folderTest;
                }
            }

            const collectionVariables = () => (collectionId ? getCollectionById(collectionId)?.variables : undefined);
            // Scripts can change secret variables, so the values from before the request count too
            const initialSecrets = getSecretValues(environmentId, collectionVariables());

            // Setup the Runtime engine — inject the shared executor so cancel works
            const envManager = new EnvironmentManager(environmentId || null, true);
            const colManager = new CollectionVariableManager(collectionId || '', true);
            const iterManager = new IterationDataManager();
            const varResolver = new RuntimeVariableResolver(envManager, colManager, iterManager, getGlobalScope());
            const testResultEngine = new TestResultEngine();
            const engine = new RuntimeEngine(varResolver, testResultEngine, sharedExecutor);

            // Execute the request
            const result = await engine.executeRequest(item, {
                iteration: 0,
                iterationCount: 1,
                cookieJar: createEphemeralCookieJar(),
                abortSignal: controller.signal,
                collectionPreRequest: collectionPreReq,
                folderPreRequest: folderPreReq,
                collectionTest: collectionTest,
                folderTest: folderTest
            });

            // Flush persisting variables
            await envManager.flushToDatabase();
            await colManager.flushToDatabase();

            // The engine records transport failures instead of throwing. Surface them,
            // otherwise the UI receives an empty result and shows nothing.
            if (!result.response) {
                throw new Error((result.error || 'No response received').replace(/^Error: /, ''));
            }

            try {
                saveToHistory(result.request, result.response, {
                    original: config,
                    secretValues: [...initialSecrets, ...getSecretValues(environmentId, collectionVariables(), [result])],
                    collectionItemId,
                });
            } catch (error: any) {
                // The request itself succeeded, so the caller still gets its response
                console.error('[IPC] Failed to save history:', error.message);
            }

            return {
                response: result.response,
                preRequestResult: toScriptResult(result.preRequestResult),
                testResult: toScriptResult(result.testScriptResult)
            };
        } catch (error: any) {
            // Re-throw so the renderer can handle cancelled vs real errors
            console.error('[IPC] Request error:', error.message);
            throw error;
        } finally {
            if (inFlight.get(config.id) === controller) inFlight.delete(config.id);
        }
    });

    // Cancel one in-flight request, or all of them when no ID is given
    ipcMain.handle(IPC_CHANNELS.REQUEST_CANCEL, async (_event, requestId?: string) => {
        if (requestId) {
            inFlight.get(requestId)?.abort();
        } else {
            for (const controller of inFlight.values()) controller.abort();
        }
    });
}

/** The renderer shows console output as text lines with a level prefix. */
function toScriptResult(result?: RuntimeScriptResult): ScriptResult | undefined {
    return result && {
        success: result.success,
        error: result.error,
        assertions: result.assertions,
        consoleOutput: result.consoleOutput.map(({ level, args }) =>
            (level === 'log' ? '' : `[${level.toUpperCase()}] `) + args.join(' ')),
    };
}

function createEphemeralCookieJar() {
    return {
        get: () => undefined,
        getAll: () => [],
        set: () => {},
        clear: () => {}
    };
}
