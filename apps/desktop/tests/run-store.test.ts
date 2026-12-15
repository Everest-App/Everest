/**
 * Run store: secret redaction, run persistence and history wiring.
 * Run with: npm run test:unit (from apps/desktop)
 */
import '../features/support/db-mock';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Loaded with require so the electron/database mocks above are already installed.
const { REDACTED, collectSecrets, createRedactor } = require('../src/main/utils/redact');

const row = (key: string, value: string, id = key) => ({ id, key, value, enabled: true });
const request = (overrides: any = {}) => ({
    id: 'r1', method: 'GET', url: 'http://api.test/', params: [], headers: [],
    body: { type: 'none' }, auth: { type: 'none' }, ...overrides,
});
const response = (body: string, overrides: any = {}) => ({
    status: 200, statusText: 'OK', headers: {}, body, size: body.length, time: 5, contentType: 'application/json', ...overrides,
});
const freeze = (value: any): any => {
    if (value && typeof value === 'object') Object.values(value).forEach(freeze);
    return Object.freeze(value);
};
/** Same keys, array lengths, nulls and booleans; strings and numbers may differ. */
const skeleton = (value: any): any => {
    if (Array.isArray(value)) return value.map(skeleton);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, skeleton(v)]));
    return value === null || typeof value === 'boolean' ? value : 'leaf';
};
const redactBody = (body: string, secrets: string[] = []) =>
    createRedactor(collectSecrets([{ response: response(body) }], secrets)).body(body);

// ── Part 1: redaction ────────────────────────────────────────────

test('redact: every sensitive auth field, header and row becomes the marker', () => {
    const req = freeze(request({
        auth: {
            type: 'oauth2', bearer: { token: 'CANARY-bearer' }, basic: { username: 'bob', password: 'CANARY-basic' },
            apiKey: { key: 'X-Key', value: 'CANARY-apikey', addTo: 'header' },
            oauth2: { grantType: 'client_credentials', accessTokenUrl: 'http://auth.test', clientId: 'cid', clientSecret: 'CANARY-client', token: 'CANARY-oauth' },
        },
        headers: ['Authorization', 'PROXY-Authorization', 'cookie', 'X-Api-Key', 'x-auth-token', 'X-Access-Token']
            .map(name => row(name, `CANARY-${name}`)).concat(row('Accept', 'text/html')),
        params: [row('api_key', 'CANARY-param'), row('page', '2')],
        body: { type: 'form-data', formData: [row('Client-Secret', 'CANARY-form')], urlencoded: [row('refresh_token', 'CANARY-url')] },
    }));
    const out = createRedactor(collectSecrets([{ request: req }])).request(req);

    assert.ok(!JSON.stringify(out).includes('CANARY'));
    assert.deepEqual(skeleton(out), skeleton(req));
    assert.equal(out.auth.bearer.token, REDACTED);
    assert.equal(out.auth.basic.username, 'bob');
    assert.equal(out.auth.type, 'oauth2');
    assert.equal(out.headers.at(-1).value, 'text/html');
    assert.equal(out.params[1].value, '2');
});

test('redact: response headers match any case and set-cookie may be an array', () => {
    const res = freeze(response('', {
        headers: { 'Set-Cookie': ['sid=CANARY-sid; Path=/', 'other=CANARY-other'], 'X-API-KEY': 'CANARY-key', 'x-echo': 'sid is CANARY-sid', etag: 'abc' },
    }));
    const out = createRedactor(collectSecrets([{ response: res }])).response(res);
    assert.deepEqual(out.headers, { 'Set-Cookie': [REDACTED, REDACTED], 'X-API-KEY': REDACTED, 'x-echo': `sid is ${REDACTED}`, etag: 'abc' });
});

test('redact: JSON keeps keys, array lengths, null and booleans', () => {
    const body = JSON.stringify({
        user: { password: 'CANARY-1', 'Access-Token': 987654321, id_token: null, secret: true },
        list: [{ token: 'CANARY-2' }, { token: 'CANARY-3' }, 7], authorization: ['CANARY-4', 'CANARY-5'], passwordHint: 'dog',
    });
    const out = redactBody(body);
    assert.ok(!/CANARY|987654321/.test(out));
    assert.deepEqual(skeleton(JSON.parse(out)), skeleton(JSON.parse(body)));
    assert.equal(JSON.parse(out).user['Access-Token'], REDACTED);
    assert.equal(JSON.parse(out).passwordHint, 'dog');
});

test('redact: a secret equal to a key name leaves every key in place', () => {
    const body = '{"password":"password","note":"my password"}';
    assert.deepEqual(JSON.parse(redactBody(body)), { password: REDACTED, note: `my ${REDACTED}` });
    const req = request({ url: 'http://api.test/?password=password', params: [row('password', 'password')] });
    const out = createRedactor(collectSecrets([{ request: req }])).request(req);
    assert.equal(out.url, `http://api.test/?password=${REDACTED}`);
    assert.equal(out.params[0].key, 'password');
});

test('redact: JSON without secrets is byte for byte identical, and other values keep their text', () => {
    const clean = '{ "id": 12345678901234567890,\n\t"n": 1.0, "s": "\\u00e9" }';
    assert.equal(redactBody(clean), clean);
    assert.equal(redactBody('{ "id": 12345678901234567890, "token": "CANARY" }'), `{ "id": 12345678901234567890, "token": "${REDACTED}" }`);
});

test('redact: invalid, primitive and deeply nested JSON never throw', () => {
    assert.equal(redactBody('{"token": "CANARY-x", ', ['CANARY-x']), `{"token": "${REDACTED}", `);
    for (const body of ['', '"CANARY-x"', '42', 'null', '<a/>']) assert.ok(!redactBody(body, ['CANARY-x']).includes('CANARY'));
    const deep = `${'[{"a":'.repeat(50_000)}{"token":"CANARY-deep"}${'}]'.repeat(50_000)}`;
    assert.ok(!redactBody(deep).includes('CANARY'));
    assert.doesNotThrow(() => createRedactor(['lone \ud800 surrogate']).text('x'));
});

test('redact: values of 6+ characters are replaced longest first, plain and encoded', () => {
    const { text } = createRedactor(['secret', 'secret-long', 'a b&c/d', 'short', 'line"quote']);
    assert.equal(text('secret-long secret'), `${REDACTED} ${REDACTED}`);
    assert.equal(text(`q=${encodeURIComponent('a b&c/d')} a b&c/d`), `q=${REDACTED} ${REDACTED}`);
    assert.equal(text('short stays'), 'short stays');
    assert.equal(text('{\\"v\\":\\"line\\"quote\\"}'), `{\\"v\\":\\"${REDACTED}\\"}`);
});

test('redact: short values are hidden inside sensitive fields only', () => {
    assert.deepEqual(JSON.parse(redactBody('{"token":"ab1","note":"ab1"}')), { token: REDACTED, note: 'ab1' });
});

test('redact: the credential inside an authorization header is a secret of its own', () => {
    const res = response('{"seen":"CANARY-inner"}');
    const req = request({ headers: [row('Authorization', 'Bearer CANARY-inner')] });
    assert.ok(!createRedactor(collectSecrets([{ request: req }])).body(res.body).includes('CANARY'));
    const basic = request({ auth: { type: 'basic', basic: { username: 'bob', password: 'CANARY-pw' } } });
    const encoded = Buffer.from('bob:CANARY-pw').toString('base64');
    assert.equal(createRedactor(collectSecrets([{ request: basic }])).text(`got ${encoded}`), `got ${REDACTED}`);
});

test('redact: URLs are edited as strings', () => {
    const url = (value: string, secrets: string[] = []) => {
        const req = request({ url: value });
        return createRedactor(collectSecrets([{ request: req }], secrets)).request(req).url;
    };
    assert.equal(url('{{base}}/a b/{{id}}?access_token=CANARY&q={{x}}#frag'), `{{base}}/a b/{{id}}?access_token=${REDACTED}&q={{x}}#frag`);
    assert.equal(url('https://bob:p%40ss@host.test:8080/x?plain'), `https://bob:${REDACTED}@host.test:8080/x?plain`);
    assert.equal(url('http://h.test/CANARY-path/x', ['CANARY-path']), `http://h.test/${REDACTED}/x`);
    assert.equal(url('http://h.test/hook?sig=CANARY&v=1', ['http://h.test/hook?sig=CANARY']), `${REDACTED}&v=1`);
});

test('redact: sensitive fields keep the original template text', () => {
    const original = freeze(request({
        url: 'http://u:{{pw}}@h.test/?token={{tok}}&token=literal1',
        headers: [row('X-Other', 'x', 'h0'), row('Authorization', 'Bearer {{tok}}', 'h1'), row('X-Api-Key', 'literal2', 'h2')],
        auth: { type: 'basic', basic: { username: '{{user}}', password: '{{password}}' } },
        body: { type: 'json', raw: '{"password":"{{pw}}","pin":1,"token":{{num}},"secret":"literal3"}' },
    }));
    const resolved = freeze(request({
        url: 'http://u:CANARY-pw@h.test/?token=CANARY-tok&token=literal1',
        headers: [original.headers[1], original.headers[0], original.headers[2]]
            .map((h: any) => ({ ...h, value: h.value.replace('{{tok}}', 'CANARY-tok') })),
        auth: { type: 'basic', basic: { username: 'bob', password: 'password' } },
        body: { type: 'json', raw: '{"password":"CANARY-pw","pin":1,"token":12345678,"secret":"literal3"}' },
    }));
    const out = createRedactor(collectSecrets([{ request: resolved }])).request(resolved, original);
    assert.equal(out.url, `http://u:{{pw}}@h.test/?token={{tok}}&token=${REDACTED}`);
    assert.deepEqual(out.headers.map((h: any) => h.value), ['Bearer {{tok}}', 'x', REDACTED]);
    assert.deepEqual(out.auth.basic, { username: 'bob', password: '{{password}}' });
    assert.equal(out.body.raw, `{"password":"{{pw}}","pin":1,"token":{{num}},"secret":"${REDACTED}"}`);
});
