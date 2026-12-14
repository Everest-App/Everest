/**
 * JavaScript that runs INSIDE the QuickJS sandbox and defines everything a user
 * script can see: pm, console, timers, btoa/atob and crypto.randomUUID.
 *
 * It evaluates to a function (host, initJson) => { start, fire, result }.
 * `host` exposes only functions that take and return strings or numbers.
 *
 * Nothing here is a security boundary. A script can tamper with any of it, so
 * the host validates whatever comes back (see sandbox.ts).
 */
export const GUEST_PRELUDE = String.raw`(function (host, initJson) {
'use strict';
const init = JSON.parse(initJson);
const SCOPES = ['local', 'data', 'environment', 'collection', 'global'];
const RESPONSE = Symbol('response');

// ── Formatting ───────────────────────────────────────────────────

function describeError(e) {
    return e instanceof Error ? e.name + ': ' + e.message : String(e);
}
function format(value, indent) {
    if (value instanceof Error) return describeError(value);
    if (value instanceof RegExp) return String(value);
    if (typeof value === 'function') return '[function]';
    if (value && typeof value === 'object') {
        try { return JSON.stringify(value, null, indent); } catch (e) { return String(value); }
    }
    return String(value);
}

// ── Console ──────────────────────────────────────────────────────

const log = level => (...args) => host.log(level, JSON.stringify(args.map(a => format(a, 2))));
globalThis.console = { log: log('log'), info: log('info'), debug: log('log'), warn: log('warn'), error: log('error') };

// ── Host operations (timers, requests) ───────────────────────────

const callbacks = new Map();
let nextId = 1;

function schedule(fn, ms, args, repeat) {
    if (typeof fn !== 'function') throw new TypeError('Timer callback must be a function');
    const id = nextId++;
    callbacks.set(id, () => { if (!repeat) callbacks.delete(id); fn(...args); });
    host.timer(id, Math.max(0, Number(ms) || 0), repeat ? 1 : 0);
    return id;
}
const clear = id => { if (callbacks.delete(id)) host.clearTimer(id); };
globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms, args, false);
globalThis.setInterval = (fn, ms, ...args) => schedule(fn, ms, args, true);
globalThis.clearTimeout = clear;
globalThis.clearInterval = clear;

globalThis.btoa = value => host.btoa(String(value));
globalThis.atob = value => host.atob(String(value));
globalThis.crypto = { randomUUID: () => host.uuid() };

// ── Assertions (chai-compatible subset) ──────────────────────────

class AssertionError extends Error {
    get name() { return 'AssertionError'; }
}

function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (v instanceof Date) return 'date';
    if (v instanceof RegExp) return 'regexp';
    if (v instanceof Error) return 'error';
    if (v instanceof Promise) return 'promise';
    return typeof v;
}
function deepEqual(a, b) {
    if (Object.is(a, b) || a === b) return true;
    const type = typeOf(a);
    if (type !== typeOf(b) || a === null || typeof a !== 'object') return false;
    if (type === 'date') return a.getTime() === b.getTime();
    if (type === 'regexp') return String(a) === String(b);
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length
        && keys.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

const isResponse = v => v !== null && typeof v === 'object' && v[RESPONSE] === true;
const inRange = (from, to) => s => isResponse(s.value) && s.value.code >= from && s.value.code <= to;
const hasCode = code => inRange(code, code);

const NO_OP = new Set(['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'but', 'does', 'still', 'also']);

// Checked as soon as they are read: expect(x).to.be.true
const PROPERTY_CHECKS = {
    'true': [s => s.value === true, 'to be true'],
    'false': [s => s.value === false, 'to be false'],
    'null': [s => s.value === null, 'to be null'],
    'undefined': [s => s.value === undefined, 'to be undefined'],
    NaN: [s => Number.isNaN(s.value), 'to be NaN'],
    exist: [s => s.value !== null && s.value !== undefined, 'to exist'],
    ok: [s => (isResponse(s.value) ? inRange(200, 299)(s) : !!s.value), 'to be ok'],
    empty: [s => {
        const v = s.value;
        if (typeof v === 'string' || Array.isArray(v)) return v.length === 0;
        if (v instanceof Map || v instanceof Set) return v.size === 0;
        if (v === null || typeof v !== 'object') throw new AssertionError('.empty needs a string, array or object');
        return Object.keys(v).length === 0;
    }, 'to be empty'],
    json: [s => { try { s.value.json(); return true; } catch (e) { return false; } }, 'to be JSON'],
    success: [inRange(200, 299), 'to have a 2xx status'],
    redirection: [inRange(300, 399), 'to have a 3xx status'],
    error: [inRange(400, 599), 'to have a 4xx or 5xx status'],
    clientError: [inRange(400, 499), 'to have a 4xx status'],
    serverError: [inRange(500, 599), 'to have a 5xx status'],
    accepted: [hasCode(202), 'to have status 202'],
    badRequest: [hasCode(400), 'to have status 400'],
    unauthorized: [hasCode(401), 'to have status 401'],
    forbidden: [hasCode(403), 'to have status 403'],
    notFound: [hasCode(404), 'to have status 404'],
    rateLimited: [hasCode(429), 'to have status 429'],
};

const measured = s => (s.length ? s.value.length : s.value);
const same = (s, a, b) => (s.deep ? deepEqual(a, b) : a === b);
const typeCheck = type => s => [typeOf(s.value) === type, 'to be ' + (/^[aeiou]/.test(type) ? 'an ' : 'a ') + type];
const isOfType = (s, type) => typeCheck(String(type).toLowerCase())(s);

function includes(s, expected) {
    const v = s.value;
    let found = false;
    if (typeof v === 'string') found = v.includes(expected);
    else if (Array.isArray(v)) found = v.some(item => same(s, item, expected) || Object.is(item, expected));
    else if (v && typeof v === 'object') {
        found = expected && typeof expected === 'object'
            ? Object.keys(expected).every(k => k in v && same(s, v[k], expected[k]))
            : expected in v;
    }
    return [found, 'to include ' + format(expected)];
}
function lengthOf(s, n) {
    const length = s.value === null || s.value === undefined ? undefined : s.value.length;
    return [length === n, 'to have length ' + n + ' but got ' + length];
}

// Each returns [passed, description, nextValue?]
const METHODS = {
    equal: (s, e) => [same(s, s.value, e), 'to equal ' + format(e)],
    eql: (s, e) => [deepEqual(s.value, e), 'to deeply equal ' + format(e)],
    above: (s, n) => [measured(s) > n, 'to be above ' + n],
    below: (s, n) => [measured(s) < n, 'to be below ' + n],
    least: (s, n) => [measured(s) >= n, 'to be at least ' + n],
    most: (s, n) => [measured(s) <= n, 'to be at most ' + n],
    within: (s, a, b) => [measured(s) >= a && measured(s) <= b, 'to be within ' + a + '..' + b],
    closeTo: (s, e, d) => [Math.abs(s.value - e) <= d, 'to be close to ' + e + ' +/- ' + d],
    oneOf: (s, list) => [list.some(e => same(s, s.value, e)), 'to be one of ' + format(list)],
    match: (s, re) => [new RegExp(re).test(s.value), 'to match ' + re],
    string: (s, e) => (e === undefined ? typeCheck('string')(s) : [String(s.value).includes(e), 'to contain string ' + format(e)]),
    number: typeCheck('number'),
    object: typeCheck('object'),
    array: typeCheck('array'),
    instanceof: (s, type) => [s.value instanceof type, 'to be an instance of ' + type.name],
    satisfy: (s, fn) => [!!fn(s.value), 'to satisfy the given function'],
    property(s, name, expected) {
        const has = s.value !== null && s.value !== undefined && name in Object(s.value);
        const value = has ? s.value[name] : undefined;
        if (arguments.length < 3) return [has, 'to have property ' + format(name), value];
        return [has && same(s, value, expected), 'to have property ' + format(name) + ' of ' + format(expected), value];
    },
    keys(s, ...keys) {
        const wanted = keys.flat();
        const actual = Object.keys(s.value || {});
        const all = wanted.every(k => actual.includes(k));
        return [all && (s.contains || actual.length === wanted.length), 'to have keys ' + format(wanted)];
    },
    members(s, list) {
        const eq = s.deep ? deepEqual : Object.is;
        const left = [...s.value];
        const all = list.every(e => { const i = left.findIndex(v => eq(v, e)); if (i >= 0) left.splice(i, 1); return i >= 0; });
        return [all && (s.contains || left.length === 0), 'to have members ' + format(list)];
    },
    throw(s, expected) {
        try { s.value(); } catch (e) {
            const matches = expected === undefined || (typeof expected === 'function' ? e instanceof expected
                : expected instanceof RegExp ? expected.test(e.message) : String(e.message).includes(expected));
            return [matches, 'to throw ' + format(expected) + ' but got ' + describeError(e)];
        }
        return [false, 'to throw'];
    },
    status: (s, code) => [isResponse(s.value) && (s.value.code === code || s.value.status === code),
        'to have status ' + code + (isResponse(s.value) ? ' but got ' + s.value.code : '')],
    header(s, name, expected) {
        const has = isResponse(s.value) && s.value.headers.has(name);
        if (expected === undefined) return [has, 'to have header ' + format(name)];
        return [has && s.value.headers.get(name) === expected, 'to have header ' + format(name) + ' of ' + format(expected)];
    },
    body: (s, expected) => [isResponse(s.value) && (expected === undefined ? s.value.text().length > 0
        : expected instanceof RegExp ? expected.test(s.value.text()) : s.value.text() === expected), 'to have body ' + format(expected)],
    jsonBody(s, key, expected) {
        let body;
        try { body = s.value.json(); } catch (e) { return [false, 'to have a JSON body']; }
        if (key === undefined) return [true, 'to have a JSON body'];
        if (typeof key === 'object') return [deepEqual(body, key), 'to have JSON body ' + format(key)];
        const value = String(key).split('.').reduce((v, k) => (v === null || v === undefined ? undefined : v[k]), body);
        return [expected === undefined ? value !== undefined : deepEqual(value, expected), 'to have JSON body property ' + format(key)];
    },
};
const ALIASES = {
    equals: 'equal', eq: 'equal', eqls: 'eql', gt: 'above', greaterThan: 'above', lt: 'below', lessThan: 'below',
    gte: 'least', lte: 'most', approximately: 'closeTo', matches: 'match', key: 'keys', throws: 'throw', instanceOf: 'instanceof',
};
// Usable as a call or as a link: .include(x) / .include.members(x), .lengthOf(2) / .lengthOf.above(1)
const CHAINABLE = {
    a: [isOfType, {}], an: [isOfType, {}],
    include: [includes, { contains: true }], includes: [includes, { contains: true }],
    contain: [includes, { contains: true }], contains: [includes, { contains: true }],
    length: [lengthOf, { length: true }], lengthOf: [lengthOf, { length: true }],
};

const own = (table, key) => Object.prototype.hasOwnProperty.call(table, key);

function verify(s, passed, text) {
    if (passed === !!s.not) throw new AssertionError('expected ' + (isResponse(s.value) ? 'response' : format(s.value)) + (s.not ? ' not ' : ' ') + text);
}
function chain(s, onCall) {
    const proxy = new Proxy(onCall || (() => proxy), {
        get(_, key) {
            // "then" must stay undefined or awaiting an assertion would call it
            if (typeof key === 'symbol' || key === 'then' || key === 'toJSON') return undefined;
            if (NO_OP.has(key)) return proxy;
            if (key === 'not') return chain({ ...s, not: true });
            if (key === 'deep') return chain({ ...s, deep: true });
            if (own(PROPERTY_CHECKS, key)) {
                verify(s, PROPERTY_CHECKS[key][0](s), PROPERTY_CHECKS[key][1]);
                return chain(s);
            }
            const call = method => (...args) => {
                const [passed, text, ...next] = method(s, ...args);
                verify(s, passed, text);
                return chain(next.length && !s.not ? { value: next[0] } : s);
            };
            if (own(CHAINABLE, key)) return chain({ ...s, ...CHAINABLE[key][1] }, call(CHAINABLE[key][0]));
            const name = own(ALIASES, key) ? ALIASES[key] : key;
            if (own(METHODS, name)) return call(METHODS[name]);
            throw new Error('Invalid assertion: ' + key);
        },
    });
    return proxy;
}
const expect = value => chain({ value });

// ── Variables ────────────────────────────────────────────────────

const scopes = {};
for (const name of SCOPES) scopes[name] = new Map(init.scopes[name]);

function toText(value) {
    if (value === null || value === undefined) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
function readable(names) {
    const holder = key => names.find(n => scopes[n].has(String(key)));
    return {
        get: key => {
            if (names.length > 1 && String(key).startsWith('$')) return host.dynamic(String(key));
            const name = holder(key);
            return name && scopes[name].get(String(key));
        },
        has: key => holder(key) !== undefined,
        toObject: () => Object.assign({}, ...[...names].reverse().map(n => Object.fromEntries(scopes[n]))),
    };
}
function writable(name, names) {
    return {
        ...readable(names || [name]),
        set: (key, value) => { scopes[name].set(String(key), toText(value)); },
        unset: key => { scopes[name].delete(String(key)); },
        clear: () => scopes[name].clear(),
    };
}

// ── Request and response ─────────────────────────────────────────

const request = init.request;
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const requestHeaders = {
    all: () => request.headers.filter(h => h.enabled && h.key).map(h => ({ key: h.key, value: h.value })),
    has: name => requestHeaders.all().some(h => sameName(h.key, name)),
    get: name => { const h = requestHeaders.all().find(x => sameName(x.key, name)); return h && h.value; },
    add: (header, value) => {
        let key = header;
        if (header && typeof header === 'object') { key = header.key; value = header.value; }
        else if (value === undefined) {
            const colon = String(header).indexOf(':');
            if (colon <= 0) throw new Error('Header must look like "Name: value"');
            key = header.slice(0, colon).trim();
            value = header.slice(colon + 1).trim();
        }
        request.headers.push({ id: host.uuid(), key: String(key), value: toText(value), enabled: true });
    },
    remove: name => { request.headers = request.headers.filter(h => !sameName(h.key, name)); },
    upsert: header => {
        const existing = request.headers.find(h => h.enabled && sameName(h.key, header.key));
        if (existing) existing.value = toText(header.value);
        else requestHeaders.add(header);
    },
};

function buildResponse(data, readBody) {
    const entries = Object.entries(data.headers || {});
    const find = name => entries.find(([k]) => sameName(k, name));
    let parsed;
    let isParsed = false;
    const response = {
        [RESPONSE]: true,
        code: data.status,
        status: data.statusText,
        responseTime: data.time,
        responseSize: data.size,
        headers: {
            all: () => entries.map(([key, value]) => ({ key, value })),
            has: name => find(name) !== undefined,
            get: name => { const h = find(name); return h && h[1]; },
        },
        text: readBody,
        json: () => {
            if (!isParsed) {
                try { parsed = JSON.parse(readBody()); } catch (e) { throw new Error('Response body is not valid JSON'); }
                isParsed = true;
            }
            return parsed;
        },
    };
    Object.defineProperty(response, 'to', { get: () => expect(response) });
    return response;
}

// ── pm ───────────────────────────────────────────────────────────

const assertions = [];
let nextRequest;

function test(name, fn) {
    const started = Date.now();
    const assertion = { name: String(name), passed: true };
    assertions.push(assertion);
    const settle = error => {
        assertion.durationMs = Date.now() - started;
        if (error === undefined) return;
        assertion.passed = false;
        assertion.error = error instanceof Error ? error.message : String(error);
        assertion.stack = error instanceof Error ? error.stack : undefined;
    };
    try {
        const returned = fn();
        if (returned && typeof returned.then === 'function') {
            host.hold(1);
            returned.then(() => { settle(); host.hold(-1); }, e => { settle(e === undefined ? 'rejected' : e); host.hold(-1); });
        } else settle();
    } catch (e) { settle(e === undefined ? 'threw undefined' : e); }
}

function sendRequest(target, callback) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
        callbacks.set(id, payload => {
            callbacks.delete(id);
            const result = JSON.parse(payload);
            const error = result.error === undefined ? null : new Error(result.error);
            const response = error ? null : buildResponse(result.response, () => result.response.body);
            if (typeof callback === 'function') { resolve(response); callback(error, response); }
            else if (error) reject(error);
            else resolve(response);
        });
        host.send(id, JSON.stringify(target === undefined ? null : target));
    });
}

const pm = {
    info: init.info,
    test,
    expect,
    variables: writable('local', SCOPES),
    environment: writable('environment'),
    collectionVariables: writable('collection'),
    globals: writable('global'),
    iterationData: readable(['data']),
    execution: { setNextRequest: name => { nextRequest = name === null || name === undefined ? null : String(name); } },
    sendRequest,
    request: {
        get url() { return request.url; }, set url(v) { request.url = v; },
        get method() { return request.method; }, set method(v) { request.method = v; },
        get body() { return request.body; }, set body(v) { request.body = v; },
        headers: requestHeaders,
        addHeader: (...args) => requestHeaders.add(...args),
        removeHeader: name => requestHeaders.remove(name),
    },
    cookies: { get: name => host.cookie(String(name)), has: name => host.cookie(String(name)) !== undefined },
};
if (init.response) pm.response = buildResponse(init.response, () => host.body());
globalThis.pm = pm;

return {
    start: main => { main().then(() => host.done(), e => host.done(describeError(e))); },
    fire: (id, payload) => {
        const callback = callbacks.get(id);
        if (!callback) return;
        try { callback(payload); } catch (e) { host.done(describeError(e)); }
    },
    result: () => JSON.stringify({
        assertions,
        scopes: Object.fromEntries(SCOPES.map(n => [n, [...scopes[n]]])),
        nextRequest,
        request,
    }),
};
})`;
