import { v4 as uuidv4 } from 'uuid';
import { Collection, CollectionItem, FlowComparison, FlowDefinition, FlowExtraction, FlowStep, FlowStepResult, RequestConfig, Variable } from '@everest/core';
// Pure modules of the main process, shared so that the UI and the stored runs agree
import { credentialVariables, isSensitiveHeader, isSensitiveKey } from '../../../main/utils/redact';
import { flattenItems } from '../../utils/search-utils';

// ─── Definition ──────────────────────────────────────────────────

/** Steps in execution order. Stored definitions have no cycles. */
export function orderedSteps(definition: FlowDefinition): FlowStep[] {
    const byId = new Map(definition.steps.map(s => [s.id, s]));
    const ordered: FlowStep[] = [];
    let id = definition.start;
    while (id !== null && byId.has(id) && ordered.length < definition.steps.length) {
        const step: FlowStep = byId.get(id)!;
        ordered.push(step);
        id = step.next;
    }
    return ordered;
}

/** Link steps in the given order. */
function linkSteps(steps: FlowStep[]): FlowDefinition {
    return {
        version: 1,
        start: steps[0]?.id ?? null,
        steps: steps.map((step, i) => ({ ...step, next: steps[i + 1]?.id ?? null })),
    };
}

export function addStep(definition: FlowDefinition, itemId: string): FlowDefinition {
    return linkSteps([...orderedSteps(definition), { id: uuidv4(), itemId, next: null, extract: [] }]);
}

export function removeStep(definition: FlowDefinition, stepId: string): FlowDefinition {
    return linkSteps(orderedSteps(definition).filter(s => s.id !== stepId));
}

/** Move a step so that it ends up at `index`. */
export function moveStep(definition: FlowDefinition, stepId: string, index: number): FlowDefinition {
    const steps = orderedSteps(definition);
    const step = steps.find(s => s.id === stepId);
    if (!step) return definition;
    const rest = steps.filter(s => s !== step);
    rest.splice(index, 0, step);
    return linkSteps(rest);
}

export function setExtractions(definition: FlowDefinition, stepId: string, extract: FlowExtraction[]): FlowDefinition {
    return { ...definition, steps: definition.steps.map(s => (s.id === stepId ? { ...s, extract } : s)) };
}

export function setIgnoredPaths(definition: FlowDefinition, stepId: string, ignore: NonNullable<FlowStep['ignore']>): FlowDefinition {
    const unique = [...new Map(ignore.map(path => [JSON.stringify(path), path])).values()];
    return { ...definition, steps: definition.steps.map(s => (s.id === stepId ? { ...s, ignore: unique } : s)) };
}

/** The step that Next sends. */
export function nextStep(definition: FlowDefinition, results: Record<string, FlowStepResult>): FlowStep | undefined {
    return orderedSteps(definition).find(s => !results[s.id]);
}

// ─── Requests ────────────────────────────────────────────────────

export interface RequestEntry {
    item: CollectionItem & { request: RequestConfig };
    collection: Collection;
}

/** Every saved request by item ID. */
export function indexRequests(collections: Collection[]): Map<string, RequestEntry> {
    const index = new Map<string, RequestEntry>();
    for (const collection of collections) {
        for (const item of flattenItems(collection.items)) {
            if (item.type === 'request' && item.request) index.set(item.id, { item: item as RequestEntry['item'], collection });
        }
    }
    return index;
}

// ─── Variables ───────────────────────────────────────────────────

export const VARIABLE_NAME = /^[A-Za-z_][\w.-]*$/;

export const enabledNames = (variables: Variable[] = []): string[] => variables.filter(v => v.enabled && v.key).map(v => v.key);

/** The last key of the path, made into a valid variable name. */
export function suggestVariableName(path: readonly (string | number)[]): string {
    const key = path.filter(p => typeof p === 'string').at(-1) ?? 'value';
    const name = key.replace(/[^\w.-]/g, '_');
    return /^[A-Za-z_]/.test(name) ? name : `_${name}`;
}

/** Names of the {{variables}} a request sends. Scripts, disabled rows and unused auth or body types do not count. */
export function usedVariables(request: RequestConfig): Set<string> {
    const enabled = (rows?: { enabled: boolean }[]) => rows?.filter(r => r.enabled);
    const { body, auth } = request;
    const sentBody = body?.type === 'form-data' ? enabled(body.formData)
        : body?.type === 'x-www-form-urlencoded' ? enabled(body.urlencoded)
            : body?.type === 'none' ? undefined : body?.raw;
    const sentAuth = auth?.type === 'api-key' ? auth.apiKey : auth?.type === 'none' ? undefined : auth?.[auth.type];
    const sent = JSON.stringify([request.url, enabled(request.params), enabled(request.headers), sentBody, sentAuth]);
    // Dynamic variables such as {{$guid}} do not match
    return new Set([...sent.matchAll(/\{\{([\w.-]+)\}\}/g)].map(match => match[1]));
}

/** True when the value is hidden in stored runs: marked, read from a sensitive key, or used as a credential. */
export function isSecretExtraction(extraction: Omit<FlowExtraction, 'id'>, requests: RequestConfig[]): boolean {
    const key = extraction.path.filter(p => typeof p === 'string').at(-1) ?? '';
    return !!extraction.secret
        || (extraction.source === 'header' ? isSensitiveHeader(key) : isSensitiveKey(key))
        || requests.some(request => credentialVariables(request).has(extraction.variable));
}

// ─── Display ─────────────────────────────────────────────────────

/** Parse a body for the JSON tree. Integers too large for a number become BigInt, so no digit changes. */
export function parseForDisplay(body: string): { isJson: boolean; value?: any } {
    try {
        const value = JSON.parse(body, (_key, node, context?: { source?: string }) =>
            (typeof node === 'number' && !Number.isSafeInteger(node) && /^-?\d+$/.test(context?.source ?? '')
                ? BigInt(context!.source!) : node));
        return { isJson: value !== null && typeof value === 'object', value };
    } catch {
        return { isJson: false };
    }
}

export function formatPath({ source, path }: Pick<FlowExtraction, 'source' | 'path'>): string {
    if (source === 'header') return String(path[0]);
    return joinPath(path) || '$';
}

/** Path of a change, where [*] is any array element. Empty for the whole body. */
export const formatChangePath = (path: (string | null)[]): string => joinPath(path);

function joinPath(path: (string | number | null)[]): string {
    return path.map((p, i) => {
        if (p === null) return '[*]';
        if (typeof p === 'number') return `[${p}]`;
        if (!/^[A-Za-z_$][\w$-]*$/.test(p)) return `[${JSON.stringify(p)}]`;
        return i === 0 ? p : `.${p}`;
    }).join('');
}

// ─── Baseline ────────────────────────────────────────────────────

/** Text key and values of the line that summarizes a comparison. */
export function describeComparison({ state, baseline, steps }: FlowComparison): [key: string, values?: Record<string, string | number>] {
    if (state !== 'compared' || !baseline) return [`flows.baseline.${state}`];
    const date = formatDate(baseline.startedAt);
    const total = steps.length;
    const changed = steps.filter(s => s.status === 'changed').length;
    if (changed > 0) return ['flows.baseline.changed', { changed, total, date }];
    const compared = steps.filter(s => s.status === 'same').length;
    return compared === total ? ['flows.baseline.same', { date }] : ['flows.baseline.samePartly', { compared, total, date }];
}

/** Such as "12 Dec 14:30", with the year when it is not the current one. */
function formatDate(timestamp: number): string {
    const date = new Date(timestamp);
    const year = date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric';
    const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year });
    return `${day} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}
