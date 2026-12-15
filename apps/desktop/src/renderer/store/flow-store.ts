import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import { CollectionItem, Flow, FlowCommand, FlowComparison, FlowDefinition, FlowRunMode, FlowRunStatus, FlowStepResult, RequestConfig, RunnerState } from '@everest/core';
import { useEnvironmentStore } from './environment-store';
import { useRunnerStore } from './runner-store';
import { useTabStore } from './tab-store';

/** Last run of a flow. It stays available while the panel is closed. */
export interface FlowRunView {
    state: RunnerState;
    /** By step ID; a step that has not started has no entry */
    results: Record<string, FlowStepResult>;
    /** Set when the run has ended and was saved */
    runId?: string;
    /** Set when the run has ended; made from stored, redacted runs only */
    comparison?: FlowComparison;
}

interface FlowStore {
    flows: Flow[];
    loaded: boolean;
    openFlowId: string | null;
    runs: Record<string, FlowRunView>;
    /** Environment chosen per flow; null means none. A flow without an entry uses the active environment. */
    environmentIds: Record<string, string | null>;
    error: string | null;
    /** Counts the requests that closed the flow panel, so that the layout can show the request editor */
    requestsOpened: number;

    fetchFlows: () => Promise<void>;
    createFlow: (name: string) => Promise<void>;
    renameFlow: (id: string, name: string) => Promise<void>;
    updateDefinition: (id: string, definition: FlowDefinition) => Promise<void>;
    deleteFlow: (id: string) => Promise<void>;
    openFlow: (id: string) => void;
    closeFlow: () => void;
    /** Open a request in a tab, and close the flow panel that would cover it. */
    openRequest: (request: RequestConfig, name?: string, collectionId?: string, itemId?: string) => void;
    /** Open a saved request in a tab that updates exactly this collection item when it is saved. */
    editRequest: (item: CollectionItem & { request: RequestConfig }) => void;
    runFlow: (id: string, mode: FlowRunMode) => Promise<void>;
    controlFlow: (id: string, command: FlowCommand) => Promise<void>;
    setEnvironment: (id: string, environmentId: string | null) => void;
    /** Compare the ended run of a flow with its baseline again. */
    loadComparison: (id: string) => Promise<void>;
    acceptBaseline: (id: string) => Promise<void>;
    clearError: () => void;
}

export const isActive = (run?: FlowRunView): boolean => run?.state === 'running' || run?.state === 'paused';

/** Environment a flow runs with: its own choice while that exists, otherwise the active one. */
export function environmentOf(
    flowId: string,
    { environmentIds }: Pick<FlowStore, 'environmentIds'>,
    { environments, activeEnvironmentId }: { environments: { id: string }[]; activeEnvironmentId: string | null },
): string | null {
    const chosen = environmentIds[flowId];
    return chosen === null || environments.some(e => e.id === chosen) ? chosen : activeEnvironmentId;
}

/** Electron puts the channel name in front of the message. */
const messageOf = (error: any): string =>
    String(error?.message ?? error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');

export const useFlowStore = create<FlowStore>((set, get) => {
    const setRun = (id: string, change: (run: FlowRunView) => FlowRunView) =>
        set(state => ({ runs: { ...state.runs, [id]: change(state.runs[id] ?? { state: 'idle', results: {} }) } }));

    /** Show the change at once, and return to the stored flows when it is rejected. */
    const save = async (id: string, change: Partial<Pick<Flow, 'name' | 'definition'>>) => {
        const current = get().flows.find(f => f.id === id);
        if (!current) return;
        const { name, definition } = { ...current, ...change };
        set(state => ({ error: null, flows: state.flows.map(f => (f.id === id ? { ...f, name, definition } : f)) }));
        try {
            await window.api.updateFlow({ id, name, definition });
        } catch (error) {
            await get().fetchFlows();
            set({ error: messageOf(error) });
        }
    };

    return {
        flows: [],
        loaded: false,
        openFlowId: null,
        runs: {},
        environmentIds: {},
        error: null,
        requestsOpened: 0,

        fetchFlows: async () => {
            try {
                set({ flows: await window.api.getFlows(), loaded: true });
            } catch (error) {
                set({ error: messageOf(error) });
            }
        },

        createFlow: async (name) => {
            try {
                const flow = await window.api.createFlow(name);
                set(state => ({ flows: [...state.flows, flow] }));
                get().openFlow(flow.id);
            } catch (error) {
                set({ error: messageOf(error) });
            }
        },

        renameFlow: (id, name) => save(id, { name }),
        updateDefinition: async (id, definition) => {
            await save(id, { definition });
            // Steps and ignored paths are part of the comparison
            if (get().runs[id]?.comparison) await get().loadComparison(id);
        },

        deleteFlow: async (id) => {
            try {
                await window.api.deleteFlow(id);
                set(state => {
                    const { [id]: _deleted, ...runs } = state.runs;
                    return {
                        runs,
                        flows: state.flows.filter(f => f.id !== id),
                        openFlowId: state.openFlowId === id ? null : state.openFlowId,
                    };
                });
            } catch (error) {
                set({ error: messageOf(error) });
            }
        },

        openFlow: (id) => {
            if (useRunnerStore.getState().isOpen) useRunnerStore.getState().closeRunner();
            set({ openFlowId: id, error: null });
        },

        closeFlow: () => set({ openFlowId: null, error: null }),

        openRequest: (request, name, collectionId, itemId) => {
            useTabStore.getState().loadRequest(request, name, collectionId, itemId);
            if (get().openFlowId) set(state => ({ openFlowId: null, error: null, requestsOpened: state.requestsOpened + 1 }));
        },

        editRequest: ({ id, name, collectionId, request }) => {
            const { tabs } = useTabStore.getState();
            const linked = tabs.find(tab => tab.savedToCollection?.itemId === id);
            // loadRequest focuses any tab with the same request ID. History entries and duplicated collections
            // share that ID, so without a linked tab a new ID prevents saving other content to this item.
            const shared = !linked && tabs.some(tab => tab.request.id === request.id);
            get().openRequest(linked?.request ?? (shared ? { ...request, id: uuidv4() } : request), name, collectionId, id);
            if (linked) useTabStore.getState().setActiveTab(linked.id);
        },

        runFlow: async (id, mode) => {
            set({ error: null });
            setRun(id, () => ({ state: 'running', results: {} }));
            try {
                const environmentId = environmentOf(id, get(), useEnvironmentStore.getState()) ?? undefined;
                const { state, steps } = await window.api.runFlow(id, { mode, environmentId });
                // The flow can be deleted while it runs
                if (get().flows.some(f => f.id === id)) {
                    setRun(id, run => ({ ...run, state, results: Object.fromEntries(steps.map(s => [s.stepId, s])) }));
                }
            } catch (error) {
                const message = messageOf(error);
                // After a window reload the main process may still run the flow. Keep it cancellable.
                setRun(id, run => ({ ...run, state: /already running/.test(message) ? 'running' : 'idle' }));
                set({ error: message });
            }
        },

        controlFlow: async (id, command) => {
            try {
                await window.api.controlFlow(id, command);
            } catch (error) {
                set({ error: messageOf(error) });
            }
        },

        setEnvironment: (id, environmentId) =>
            set(state => ({ environmentIds: { ...state.environmentIds, [id]: environmentId } })),

        loadComparison: async (id) => {
            const run = get().runs[id];
            if (!run || isActive(run)) return;
            try {
                const comparison = await window.api.compareFlowRun(id, run.runId);
                // The flow can be deleted or started again in the meantime
                const current = get().runs[id];
                if (current && !isActive(current) && current.runId === run.runId) setRun(id, r => ({ ...r, comparison }));
            } catch (error) {
                set({ error: messageOf(error) });
            }
        },

        acceptBaseline: async (id) => {
            try {
                await window.api.acceptFlowBaseline(id, get().runs[id]?.runId);
            } catch (error) {
                set({ error: messageOf(error) });
            }
            // Also shows why a run was refused, such as one deleted with the history
            await get().loadComparison(id);
        },

        clearError: () => set({ error: null }),
    };
});

/** Listen to flow events for as long as the app is open, because runs continue when the panel is closed. */
export function subscribeToFlowEvents(): () => void {
    const update = (flowId: string, change: (run: FlowRunView) => FlowRunView) =>
        useFlowStore.setState(({ runs }) => ({
            runs: { ...runs, [flowId]: change(runs[flowId] ?? { state: 'running', results: {} }) },
        }));
    window.api.onFlowStepResult(({ flowId, result }) =>
        update(flowId, run => ({ ...run, results: { ...run.results, [result.stepId]: result } })));
    window.api.onFlowState(({ flowId, state, runId }: FlowRunStatus) => {
        update(flowId, run => ({ ...run, state, runId }));
        useFlowStore.getState().loadComparison(flowId);
    });
    return () => {
        window.api.removeFlowStepResultListener();
        window.api.removeFlowStateListener();
    };
}
