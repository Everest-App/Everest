import { KeyValuePair, RequestConfig, HttpMethod } from '@everest/core';

let counter = 0;

function toPairs(entries: any): KeyValuePair[] {
    const list = Array.isArray(entries)
        ? entries
        : Object.entries(entries && typeof entries === 'object' ? entries : {}).map(([key, value]) => ({ key, value }));
    return list.filter((e: any) => e?.key).map((e: any, i: number) => ({
        id: `p${i}`,
        key: String(e.key),
        value: String(e.value ?? ''),
        enabled: !e.disabled,
    }));
}

function parseHeaders(header: any): KeyValuePair[] {
    if (typeof header !== 'string') return toPairs(header);
    return toPairs(header.split('\n').flatMap(line => {
        const colon = line.indexOf(':');
        return colon > 0 ? [{ key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }] : [];
    }));
}

function parseBody(body: any): RequestConfig['body'] {
    if (body === undefined || body === null) return { type: 'none' };
    if (typeof body === 'string') return { type: 'raw', raw: body };
    switch (body.mode) {
        case 'raw':
            return { type: 'raw', raw: typeof body.raw === 'string' ? body.raw : JSON.stringify(body.raw) };
        case 'urlencoded':
            return { type: 'x-www-form-urlencoded', urlencoded: toPairs(body.urlencoded) };
        case 'formdata':
            return { type: 'form-data', formData: toPairs(body.formdata) };
        case 'graphql':
            return { type: 'json', raw: JSON.stringify(body.graphql) };
        default:
            throw new Error(`pm.sendRequest does not support body mode "${body.mode}"`);
    }
}

/**
 * Convert the argument of pm.sendRequest (a URL or a Postman request object)
 * into a RequestConfig. The input comes from a user script and is untrusted.
 */
export function parseSendRequest(target: any): RequestConfig {
    const req = typeof target === 'string' ? { url: target } : target;
    const url = typeof req?.url === 'string' ? req.url : req?.url?.raw;
    if (typeof url !== 'string' || !url) throw new Error('pm.sendRequest needs a URL');

    return {
        id: `sub-req-${++counter}`,
        method: String(req.method || 'GET').toUpperCase() as HttpMethod,
        url,
        headers: parseHeaders(req.header ?? req.headers),
        params: [],
        auth: { type: 'none' },
        body: parseBody(req.body),
    };
}
