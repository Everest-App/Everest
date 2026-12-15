import { AuthConfig, KeyValuePair, RequestConfig, ResponseData } from '@everest/core';

/**
 * Secret redaction for stored requests and responses. Pure: inputs are never mutated.
 *
 * Key names are never changed, only values. A password of "password" would
 * otherwise rename the JSON key that holds it and break the stored structure.
 */
export const REDACTED = '[REDACTED]';

/** Shorter secrets are hidden in sensitive fields only, so they cannot corrupt unrelated text. */
const MIN_SECRET_LENGTH = 6;

const SENSITIVE_HEADERS = new Set([
    'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-access-token',
]);
const SENSITIVE_KEYS = new Set([
    'password', 'passwd', 'secret', 'clientsecret', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'apikey', 'authorization',
    'session', 'sessionid', 'sessiontoken', 'jwt',
]);
const SENSITIVE_AUTH: Array<[keyof AuthConfig, string]> = [
    ['bearer', 'token'], ['basic', 'password'], ['apiKey', 'value'], ['oauth2', 'clientSecret'], ['oauth2', 'token'],
];
/** Identifiers and enums. They must stay usable after redaction. */
const STRUCTURAL_FIELDS = new Set(['id', 'key', 'type', 'method', 'addTo', 'grantType']);

const TEMPLATE = /\{\{[^{}]+\}\}/;
/** Marks a template that stands outside quotes in a JSON body, such as {"pin": {{pin}}}. */
const UNQUOTED = '\0';

export interface Exchange {
    request?: RequestConfig;
    response?: ResponseData;
}

export interface Redactor {
    text(value: string): string;
    body(value: string): string;
    /** With `original`, sensitive fields that held a {{variable}} get that text back instead of the marker. */
    request(request: RequestConfig, original?: RequestConfig): RequestConfig;
    response(response: ResponseData): ResponseData;
}

export const isSensitiveHeader = (name: unknown) => SENSITIVE_HEADERS.has(String(name).trim().toLowerCase());
export const isSensitiveKey = (key: unknown) => SENSITIVE_KEYS.has(String(key).toLowerCase().replace(/[-_]/g, ''));

/** Visit every value found in a sensitive field. Header values come with the header name. */
function visitSensitive({ request, response }: Exchange, visit: (value: unknown, header?: string) => void): void {
    const visitBody = (body: unknown) => {
        if (typeof body !== 'string') return;
        rewriteJson(body, (raw, sensitive) => {
            if (sensitive) visit(raw[0] === '"' ? JSON.parse(raw) : raw);
            return undefined;
        });
    };
    const visitHeader = (name: string, value: unknown) => {
        if (isSensitiveHeader(name)) (Array.isArray(value) ? value : [value]).forEach(item => visit(item, name));
    };
    const visitRows = (rows?: KeyValuePair[]) => rows?.forEach(r => { if (isSensitiveKey(r.key)) visit(r.value); });

    if (request) {
        rewriteUrl(request.url, (value, sensitive) => {
            if (sensitive) { visit(value); visit(decode(value)); }
            return value;
        });
        request.headers?.forEach(h => visitHeader(h.key, h.value));
        [request.params, request.body?.formData, request.body?.urlencoded].forEach(visitRows);
        visitBody(request.body?.raw);
        for (const [scheme, field] of SENSITIVE_AUTH) visit((request.auth?.[scheme] as any)?.[field]);
    }
    if (response) {
        Object.entries(response.headers ?? {}).forEach(([name, value]) => visitHeader(name, value));
        visitBody(response.body);
    }
}

/** Collect secret variable values plus every value found in a sensitive field. */
export function collectSecrets(exchanges: Exchange[], variableValues: Iterable<string> = []): Set<string> {
    const secrets = new Set<string>();
    const add = (value: unknown) => {
        const text = value === null || value === undefined ? '' : String(value);
        // An unresolved {{variable}} is a name, not a secret
        if (text && text !== REDACTED && !/^\{\{[^{}]+\}\}$/.test(text)) secrets.add(text);
    };

    for (const value of variableValues) add(value);
    for (const exchange of exchanges) {
        visitSensitive(exchange, (value, header) => {
            add(value);
            if (header) headerCredentials(header, String(value ?? '')).forEach(add);
        });
        const basic = exchange.request?.auth?.basic;
        if (basic?.password) add(toBase64(`${basic.username}:${basic.password}`));
    }
    return secrets;
}

/** Names of the {{variables}} that an unresolved request uses in its sensitive fields. */
export function credentialVariables(template: RequestConfig): Set<string> {
    const names = new Set<string>();
    const raw = template.body?.raw;
    const request = typeof raw === 'string' ? { ...template, body: { ...template.body, raw: quoteTemplates(raw) } } : template;
    visitSensitive({ request }, value => {
        for (const [, name] of String(value ?? '').matchAll(/\{\{([\w.-]+)\}\}/g)) names.add(name);
    });
    return names;
}

export function createRedactor(secrets: Iterable<string>): Redactor {
    const known = new Set([...secrets].filter(s => s.length >= MIN_SECRET_LENGTH));
    const needles = [...new Set([...known].flatMap(writtenForms))].sort((a, b) => b.length - a.length);
    // Secrets that span URL parts must be replaced before the URL is split
    const urlNeedles = needles.filter(n => /[?&=#]/.test(n));

    const text = (value: string) => replaceAll(value, needles);

    /** Replacement for the value of a sensitive field. */
    const hide = (value: unknown, original?: unknown): any => {
        if (typeof original === 'string' && TEMPLATE.test(original)) return original;
        return value === '' || value === null || value === undefined ? value : REDACTED;
    };

    /** Replace known secrets in every string below `value`. */
    const scrub = (value: any): any => {
        if (typeof value === 'string') return text(value);
        if (Array.isArray(value)) return value.map(scrub);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, STRUCTURAL_FIELDS.has(k) ? v : scrub(v)]));
    };

    const body = (value: string, original?: string): string => {
        const rewritten = rewriteJson(value, (raw, sensitive, template) => {
            if (raw[0] !== '"') return sensitive || known.has(raw) ? quote(hide(raw, template)) : undefined;
            const decoded = JSON.parse(raw);
            if (sensitive) return quote(hide(decoded, template));
            const next = text(decoded);
            return next === decoded ? undefined : JSON.stringify(next);
        }, original === undefined ? undefined : parseTemplate(original));
        return rewritten ?? text(value);
    };

    const url = (value: string, original?: string): string => {
        const templates = urlTemplates(original);
        return rewriteUrl(replaceAll(value, urlNeedles), (part, sensitive, name) =>
            sensitive ? hide(part, templates.get(name)) : text(part));
    };

    const rows = (list: KeyValuePair[], isSensitive: (key: unknown) => boolean, originals?: KeyValuePair[]) => {
        const byId = new Map(originals?.map(r => [r.id, r.value]));
        return list.map(r => (isSensitive(r.key) ? { ...scrub(r), value: hide(r.value, byId.get(r.id)) } : scrub(r)));
    };

    const auth = (value: AuthConfig, original?: AuthConfig): AuthConfig => {
        const out = scrub(value);
        for (const [scheme, field] of SENSITIVE_AUTH) {
            const source = value[scheme] as any;
            if (source && field in source) out[scheme][field] = hide(source[field], (original?.[scheme] as any)?.[field]);
        }
        return out;
    };

    return {
        text,
        body: value => body(value),
        request: (req, original) => {
            const out: RequestConfig = scrub(req);
            if (typeof req.url === 'string') out.url = url(req.url, original?.url);
            if (req.headers) out.headers = rows(req.headers, isSensitiveHeader, original?.headers);
            if (req.params) out.params = rows(req.params, isSensitiveKey, original?.params);
            if (req.auth) out.auth = auth(req.auth, original?.auth);
            if (typeof req.body?.raw === 'string') out.body.raw = body(req.body.raw, original?.body?.raw);
            if (req.body?.formData) out.body.formData = rows(req.body.formData, isSensitiveKey, original?.body?.formData);
            if (req.body?.urlencoded) out.body.urlencoded = rows(req.body.urlencoded, isSensitiveKey, original?.body?.urlencoded);
            return out;
        },
        response: res => ({
            ...scrub(res),
            headers: Object.fromEntries(Object.entries(res.headers ?? {}).map(([name, value]: [string, any]) => {
                if (!isSensitiveHeader(name)) return [name, scrub(value)];
                return [name, Array.isArray(value) ? value.map(v => hide(v)) : hide(value)];
            })),
            body: typeof res.body === 'string' ? body(res.body) : scrub(res.body),
        }),
    };
}

// ── Text ─────────────────────────────────────────────────────────

/** JSON token for the value of a sensitive field. */
const quote = (value: string) => (value.startsWith(UNQUOTED) ? value.slice(1) : JSON.stringify(value));

function replaceAll(value: string, needles: string[]): string {
    if (typeof value !== 'string') return value;
    return needles.reduce((out, needle) => (out.includes(needle) ? out.split(needle).join(REDACTED) : out), value);
}

function decode(value: string): string {
    try { return decodeURIComponent(value); } catch { return value; }
}

// Web APIs instead of Buffer, because the renderer uses this module too
const toBase64 = (text: string) => btoa(Array.from(new TextEncoder().encode(text), byte => String.fromCharCode(byte)).join(''));

function fromBase64(encoded: string): string {
    try {
        return new TextDecoder().decode(Uint8Array.from(atob(encoded), char => char.charCodeAt(0)));
    } catch {
        return '';
    }
}

/** A secret as it can appear in text: plain, URL-encoded, form-encoded and JSON-escaped. */
function writtenForms(secret: string): string[] {
    const forms = [secret, new URLSearchParams([['', secret]]).toString().slice(1), JSON.stringify(secret).slice(1, -1)];
    // encodeURIComponent throws on lone surrogates
    try { forms.push(encodeURIComponent(secret)); } catch { /* the other forms still apply */ }
    return forms;
}

/** Secrets inside a sensitive header: the credential without its scheme, and cookie values. */
function headerCredentials(name: string, value: string): string[] {
    const header = name.trim().toLowerCase();
    if (header === 'cookie' || header === 'set-cookie') {
        // The parts after the first one in Set-Cookie are attributes such as Path and Expires
        const pairs = header === 'cookie' ? value.split(';') : value.split(';', 1);
        return pairs.filter(p => p.includes('=')).map(p => p.slice(p.indexOf('=') + 1).trim());
    }
    const [, scheme, credential] = /^(\S+)\s+(.+)$/.exec(value) ?? [];
    if (!header.endsWith('authorization') || !credential) return [];
    if (scheme.toLowerCase() !== 'basic') return [credential];
    const decoded = fromBase64(credential);
    return decoded.includes(':') ? [credential, decoded.slice(decoded.indexOf(':') + 1)] : [credential];
}

// ── URLs ─────────────────────────────────────────────────────────

/**
 * Pass each part of a URL through `visit` and join the results. Works on the
 * string, because a stored URL can hold {{variables}} that URL would re-encode.
 * `name` identifies a sensitive part: the password, or the nth use of a query key.
 */
function rewriteUrl(url: string, visit: (part: string, sensitive: boolean, name: string) => string): string {
    if (typeof url !== 'string') return url;
    const [, beforeHash, hash] = /^([^#]*)(#[\s\S]*)?$/.exec(url)!;
    const queryStart = beforeHash.indexOf('?');
    const base = queryStart === -1 ? beforeHash : beforeHash.slice(0, queryStart);

    const userinfo = /^([a-z][a-z0-9+.-]*:\/\/)?([^/:@]*):([^/]*)@/i.exec(base);
    let out = userinfo
        ? `${userinfo[1] ?? ''}${visit(userinfo[2], false, '')}:${visit(userinfo[3], true, 'userinfo')}@${visit(base.slice(userinfo[0].length), false, '')}`
        : visit(base, false, '');

    if (queryStart !== -1) {
        const seen = new Map<string, number>();
        out += '?' + beforeHash.slice(queryStart + 1).split('&').map(pair => {
            const eq = pair.indexOf('=');
            if (eq === -1) return visit(pair, false, '');
            const key = decode(pair.slice(0, eq));
            const count = seen.get(key) ?? 0;
            seen.set(key, count + 1);
            return `${pair.slice(0, eq)}=${visit(pair.slice(eq + 1), isSensitiveKey(key), `query:${count}:${key}`)}`;
        }).join('&');
    }
    return out + (hash ? visit(hash, false, '') : '');
}

/** Sensitive parts of the original URL that hold a {{variable}}, by part name. */
function urlTemplates(original?: string): Map<string, string> {
    const templates = new Map<string, string>();
    if (original) {
        rewriteUrl(original, (part, sensitive, name) => {
            // The editor may have percent-encoded the braces
            const template = TEMPLATE.test(part) ? part : decode(part);
            if (sensitive && TEMPLATE.test(template)) templates.set(name, template);
            return part;
        });
    }
    return templates;
}

// ── JSON ─────────────────────────────────────────────────────────

/**
 * Rewrite string and number values of a JSON object or array in place, and
 * return null when the text is neither. Working on the text keeps formatting
 * and large numbers exact, and the explicit stack survives deep nesting.
 * `visit` gets the raw token and returns its replacement, or undefined to keep it.
 * Everything below a sensitive key is sensitive.
 */
function rewriteJson(
    json: string,
    visit: (raw: string, sensitive: boolean, template: unknown) => string | undefined,
    template?: unknown,
): string | null {
    try {
        const root = JSON.parse(json);
        if (root === null || typeof root !== 'object') return null;
    } catch {
        return null;
    }

    interface Frame { isArray: boolean; key: string | number; atKey: boolean; sensitive: boolean; template: unknown }
    const stack: Frame[] = [];
    let out = '';
    let copied = 0;
    let i = 0;

    while (i < json.length) {
        const char = json[i];
        const frame = stack[stack.length - 1];

        if (' \t\r\n'.includes(char)) { i++; continue; }
        if (char === ':') { frame.atKey = false; i++; continue; }
        if (char === '}' || char === ']') { stack.pop(); i++; continue; }
        if (char === ',') {
            if (frame.isArray) (frame.key as number)++;
            else frame.atKey = true;
            i++;
            continue;
        }

        const sensitive = !!frame && (frame.sensitive || (!frame.isArray && isSensitiveKey(frame.key)));
        const childTemplate = frame ? childOf(frame.template, frame.key) : template;
        if (char === '{' || char === '[') {
            const isArray = char === '[';
            stack.push({ isArray, key: isArray ? 0 : '', atKey: !isArray, sensitive, template: childTemplate });
            i++;
            continue;
        }

        const start = i;
        if (char === '"') {
            i++;
            while (json[i] !== '"') i += json[i] === '\\' ? 2 : 1;
            i++;
        } else {
            while (i < json.length && !',]} \t\r\n'.includes(json[i])) i++;
        }
        const raw = json.slice(start, i);

        if (frame.atKey) {
            frame.key = JSON.parse(raw);
        } else if (raw !== 'null' && raw !== 'true' && raw !== 'false') {
            const replacement = visit(raw, sensitive, childTemplate);
            if (replacement !== undefined) {
                out += json.slice(copied, start) + replacement;
                copied = i;
            }
        }
    }
    return out + json.slice(copied);
}

function childOf(parent: unknown, key: string | number): unknown {
    return parent && typeof parent === 'object' && Object.prototype.hasOwnProperty.call(parent, key) ? (parent as any)[key] : undefined;
}

/** Put {{variables}} that stand outside quotes into marked strings, so the body can be read as JSON. */
function quoteTemplates(json: string): string {
    return json.replace(/"(?:[^"\\]|\\.)*"|\{\{[^{}]+\}\}/g, token => (token[0] === '"' ? token : JSON.stringify(UNQUOTED + token)));
}

/** Parse the JSON body as typed in the editor, where {{variables}} may stand outside quotes. */
function parseTemplate(original: string): unknown {
    try {
        return JSON.parse(original);
    } catch {
        try {
            return JSON.parse(quoteTemplates(original));
        } catch {
            return undefined;
        }
    }
}
