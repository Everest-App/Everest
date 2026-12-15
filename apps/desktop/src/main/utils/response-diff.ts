import type { FlowStepComparison, ResponseChange, ResponseData, ResponseChangeLevel } from '@everest/core';
import { REDACTED } from './redact';

/**
 * Comparison of two stored responses of the same flow step. Pure.
 * Works on redacted data only, so a result can be shown as it is.
 */

type Path = ResponseChange['path'];
type Report = (change: ResponseChange) => void;

export interface ComparableStep {
    response: ResponseData | null;
    bodyOmitted: boolean;
}

const MAX_CHANGES = 200;
const MAX_VALUE_LENGTH = 200;
/** Text kept before the first difference when long values are cut */
const CONTEXT_LENGTH = 40;

const LEVELS: ResponseChangeLevel[] = ['structure', 'value', 'expected'];
const VARYING_KEYS = new Set(['id', 'uuid', 'timestamp', 'date', 'time', 'nonce', 'etag', 'cursor']);
/** Case-sensitive, so "paid" and "format" do not match */
const VARYING_SUFFIX = /(?:Id|_id|At|_at|Date|_date|Time|_time)$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Compare a step with its baseline. `ignore` holds paths in the body; each covers everything below it. */
export function compareStep(
    baseline: ComparableStep | undefined, current: ComparableStep | undefined, ignore: Path[] = [],
): Omit<FlowStepComparison, 'stepId'> {
    const none = { changes: [], omitted: 0, ignored: 0 };
    const notCompared = (reason: FlowStepComparison['reason']) => ({ status: 'not-compared' as const, reason, ...none });

    if (!current) return notCompared('not-run');
    if (!baseline) return { status: 'new', ...none };
    const [before, after] = [baseline.response, current.response];
    if (!before || !after) return notCompared('no-response');

    const found: ResponseChange[] = [];
    let ignored = 0;
    compareMetadata(before, after, change => found.push(change));
    // The body of another status, such as an error, is not a changed schema
    if (before.status === after.status) {
        if (baseline.bodyOmitted || current.bodyOmitted) return notCompared('body-omitted');
        try {
            compareBodies(before, after, change => {
                if (ignore.some(path => path.every((part, i) => i < change.path.length && part === change.path[i]))) ignored++;
                else found.push(change);
            });
        } catch (error) {
            if (error instanceof RangeError) return notCompared('too-deep');
            throw error;
        }
    }

    const changes = LEVELS.flatMap(level => found.filter(c => c.level === level));
    return {
        status: changes[0]?.level === 'structure' ? 'changed' : 'same',
        changes: changes.slice(0, MAX_CHANGES),
        omitted: Math.max(0, changes.length - MAX_CHANGES),
        ignored,
    };
}

function compareMetadata(before: ResponseData, after: ResponseData, report: Report): void {
    const add = (kind: 'status' | 'content-type', old: string, current: string) => {
        if (old !== current) report({ level: 'structure', kind, path: [], before: cut(old), after: cut(current) });
    };
    add('status', String(before.status), String(after.status));
    add('content-type', mediaType(before), mediaType(after));
}

const mediaType = ({ contentType }: ResponseData) => String(contentType ?? '').split(';', 1)[0].trim().toLowerCase();

function compareBodies(before: ResponseData, after: ResponseData, report: Report): void {
    const [old, current] = [parseBody(before), parseBody(after)];
    if (old && current) return compareValues([], [old.value], [current.value], false, report);
    if (before.body === after.body || [before.body, after.body].some(isRedacted)) return;
    if (old || current) {
        report({
            level: 'structure', kind: 'type', path: [],
            before: old ? show(old.value) : cut(before.body), after: current ? show(current.value) : cut(after.body),
        });
    } else {
        const level = isVarying(undefined, before.body, after.body) ? 'expected' : 'value';
        report({ level, kind: 'text', path: [], ...cutPair(before.body, after.body) });
    }
}

/**
 * Compare the values found at one path. Outside arrays that is one value per side.
 * Below an array it is the value of every element, so their merged shapes are compared.
 * Object keys that are UUIDs differ between runs, so their values count as elements too.
 */
function compareValues(path: Path, before: unknown[], after: unknown[], inArray: boolean, report: Report): void {
    if (!before.some(isRedacted) && !after.some(isRedacted)) {
        const [oldTypes, types] = [typesOf(before), typesOf(after)];
        if (oldTypes.size > 0 && types.size > 0 && ![...types].some(type => oldTypes.has(type))) {
            const isValue = (value: unknown) => value !== null;
            report({ level: 'structure', kind: 'type', path, before: show(before.find(isValue)), after: show(after.find(isValue)) });
            return;
        }
        const [old, current] = [before[0], after[0]];
        if (!inArray && old !== current && (isScalar(old) || isScalar(current))) {
            report({ level: levelOf(path, old, current), kind: 'value', path, ...cutPair(text(old), text(current)) });
        }
    }

    const [oldObjects, objects] = [before.filter(isObject), after.filter(isObject)];
    if (oldObjects.length > 0 && objects.length > 0) {
        const [oldKeys, keys] = [valuesByKey(oldObjects), valuesByKey(objects)];
        const [oldEntries, entries] = [oldKeys.get(null) ?? [], keys.get(null) ?? []];
        compareElements(path, oldEntries, entries, inArray, report);
        oldKeys.delete(null);
        keys.delete(null);
        for (const [key, values] of oldKeys) {
            const next = keys.get(key);
            if (next) compareValues([...path, key], values, next, inArray, report);
            else report({ level: 'structure', kind: 'removed', path: [...path, key], before: show(values[0]) });
        }
        for (const [key, values] of keys) {
            if (!oldKeys.has(key)) report({ level: 'structure', kind: 'added', path: [...path, key], after: show(values[0]) });
        }
    }

    const [oldArrays, arrays] = [before.filter(Array.isArray), after.filter(Array.isArray)];
    if (oldArrays.length > 0 && arrays.length > 0) {
        compareElements(path, oldArrays.flat(), arrays.flat(), inArray, report);
    }
}

/** With no element on one side there is no shape to compare, only the length. */
function compareElements(
    path: Path, before: unknown[], after: unknown[], inArray: boolean, report: Report,
): void {
    if (!inArray && before.length !== after.length) {
        report({
            level: levelOf(path, before.length, after.length), kind: 'length', path,
            before: String(before.length), after: String(after.length),
        });
    }
    if (before.length > 0 && after.length > 0) compareValues([...path, null], before, after, true, report);
}

// ── Values ───────────────────────────────────────────────────────

const isScalar = (value: unknown) => value === null || typeof value !== 'object';
const isObject = (value: unknown): value is Record<string, unknown> => !isScalar(value) && !Array.isArray(value);
const isRedacted = (value: unknown) => typeof value === 'string' && value.includes(REDACTED);

/** JSON types in use, without null. */
function typesOf(values: unknown[]): Set<string> {
    const types = new Set<string>();
    for (const value of values) {
        if (value !== null) types.add(Array.isArray(value) ? 'array' : typeof value === 'bigint' ? 'number' : typeof value);
    }
    return types;
}

/** Values of all objects by key. UUID keys share the key null. */
function valuesByKey(objects: Record<string, unknown>[]): Map<string | null, unknown[]> {
    const byKey = new Map<string | null, unknown[]>();
    for (const object of objects) {
        for (const [name, value] of Object.entries(object)) {
            const key = UUID.test(name) ? null : name;
            const values = byKey.get(key);
            if (values) values.push(value);
            else byKey.set(key, [value]);
        }
    }
    return byKey;
}

const levelOf = (path: Path, before: unknown, after: unknown): ResponseChangeLevel =>
    (isVarying(path.at(-1), before, after) ? 'expected' : 'value');

/** True for a difference that is normal between two runs. */
function isVarying(key: string | null | undefined, before: unknown, after: unknown): boolean {
    if (typeof key === 'string' && (VARYING_KEYS.has(key) || VARYING_SUFFIX.test(key))) return true;
    const both = (test: (value: string) => boolean) => [before, after].every(value => typeof value === 'string' && test(value));
    return both(value => UUID.test(value)) || both(value => ISO_DATE.test(value) && !Number.isNaN(Date.parse(value)));
}

/** Integers too large for a number become BigInt, so that their digits are compared. */
function parseBody({ body, contentType }: ResponseData): { value: unknown } | undefined {
    try {
        const value = JSON.parse(body, (_key, node, context?: { source?: string }) =>
            (typeof node === 'number' && !Number.isSafeInteger(node) && /^-?\d+$/.test(context?.source ?? '')
                ? BigInt(context!.source!) : node));
        // Plain text such as 123 is only JSON when the response says so
        return !isScalar(value) || /json/i.test(contentType ?? '') ? { value } : undefined;
    } catch (error) {
        if (error instanceof SyntaxError) return undefined;
        throw error;
    }
}

// ── Text ─────────────────────────────────────────────────────────

/** JSON text, so that 42 and "42" look different. Large integers keep their digits. */
const text = (value: unknown): string =>
    JSON.stringify(value, (_key, node) => (typeof node === 'bigint' ? (JSON as any).rawJSON(String(node)) : node));

const cut = (value: string) => (value.length > MAX_VALUE_LENGTH ? `${value.slice(0, MAX_VALUE_LENGTH - 1)}…` : value);
const show = (value: unknown) => cut(text(value));

/** Cut two long values near their first difference, because their start can be the same. */
function cutPair(before: string, after: string): { before: string; after: string } {
    let same = 0;
    while (same < before.length && before[same] === after[same]) same++;
    const start = Math.max(before.length, after.length) > MAX_VALUE_LENGTH ? Math.max(0, same - CONTEXT_LENGTH) : 0;
    const part = (value: string) => cut(start > 0 ? `…${value.slice(start)}` : value);
    return { before: part(before), after: part(after) };
}
