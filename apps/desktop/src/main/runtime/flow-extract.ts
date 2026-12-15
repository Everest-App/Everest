import type { ResponseData } from '@everest/core';

type Path = (string | number)[];

export interface Extraction {
    variable: string;
    source: 'body' | 'header';
    path: Path;
}

/** Stands in for a number that this runtime can only read rounded. */
class RoundedNumber {}

/** Read one value from a response as variable text. Throws an error that names the variable and the path. */
export function extractValue(response: ResponseData, extraction: Extraction): string {
    const fail = (reason: string): never => {
        const path = extraction.source === 'header' ? `header ${extraction.path[0]}` : formatPath(extraction.path);
        throw new Error(`Cannot extract "${extraction.variable}" from ${path}: ${reason}`);
    };

    if (extraction.source === 'header') {
        const name = String(extraction.path[0]).toLowerCase();
        const header: unknown = Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];
        if (header === undefined || header === null) return fail('header not found');
        // Set-Cookie is a list even when the response has one cookie
        if (Array.isArray(header)) return header.length === 1 ? String(header[0]) : JSON.stringify(header);
        return String(header);
    }

    let value: any;
    try {
        value = parseExact(response.body);
    } catch {
        return fail('the response body is not valid JSON');
    }

    for (const segment of extraction.path) {
        const found = Array.isArray(value)
            ? typeof segment === 'number' && segment in value
            : isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, segment);
        if (!found) return fail('path not found');
        value = value[segment];
    }

    if (value === null) return fail('the value is null');
    if (typeof value === 'string') return value;
    if (hasRoundedNumber(value)) return fail('this runtime cannot read a large integer without losing precision');
    // Raw JSON numbers are written with their original digits
    return JSON.stringify(value);
}

/** Show a path as code: data.items[0]["a.b"] */
function formatPath(path: Path): string {
    if (path.length === 0) return 'the whole body';
    return path.map((segment, i) => {
        if (typeof segment === 'number') return `[${segment}]`;
        if (!/^[A-Za-z_$][\w$-]*$/.test(segment)) return `[${JSON.stringify(segment)}]`;
        return i === 0 ? segment : `.${segment}`;
    }).join('');
}

/** JSON.parse, except that numbers a double cannot hold keep their source text. */
function parseExact(text: string): unknown {
    const { rawJSON } = JSON as any;
    return JSON.parse(text, (_key, value, context?: { source?: string }) => {
        if (typeof value !== 'number' || Number.isSafeInteger(value) || (Number.isFinite(value) && !Number.isInteger(value))) return value;
        return rawJSON && context?.source ? rawJSON(context.source) : new RoundedNumber();
    });
}

function isPlainObject(value: unknown): boolean {
    return typeof value === 'object' && value !== null
        && !(value instanceof RoundedNumber) && !(JSON as any).isRawJSON?.(value);
}

function hasRoundedNumber(value: unknown): boolean {
    if (value instanceof RoundedNumber) return true;
    return typeof value === 'object' && value !== null && Object.values(value).some(hasRoundedNumber);
}
