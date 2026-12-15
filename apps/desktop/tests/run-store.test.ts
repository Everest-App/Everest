/**
 * Run store: secret redaction, run persistence and history wiring.
 * Run with: npm run test:unit (from apps/desktop)
 */
import { initTestDb, getTestDb } from '../features/support/db-mock';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import initSqlJs from 'sql.js';

// Loaded with require so the electron/database mocks above are already installed.
const { REDACTED, collectSecrets, createRedactor } = require('../src/main/utils/redact');
const runs = require('../src/main/services/run-service');
const { createEnvironment, updateEnvironment, setGlobalVariables } = require('../src/main/services/environment-service');

beforeEach(() => initTestDb());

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

// ── Part 2: storage ──────────────────────────────────────────────

const select = (sql: string) => getTestDb().exec(sql)[0]?.values ?? [];
const count = (table: string) => select(`SELECT COUNT(*) FROM ${table}`)[0][0];
const dump = () => JSON.stringify(['runs', 'run_steps', 'history'].map(table => select(`SELECT * FROM ${table}`)));
const orphans = () => select('SELECT COUNT(*) FROM run_steps WHERE run_id NOT IN (SELECT id FROM runs)')[0][0];

const step = (overrides: any = {}) => ({
    itemId: 'i1', itemName: 'Item', iteration: 0, request: request(), response: response('{"ok":true}'),
    testResults: [], passed: true, duration: 5, ...overrides,
});
const failedStep = () => step({ response: response('', { status: 500 }) });
const runInput = (overrides: any = {}) => ({
    targetType: 'collection', targetId: 'c1', collectionId: 'c1', environmentId: null, name: 'Run', state: 'completed',
    iterations: 1, startedAt: 1000, completedAt: 1100, durationMs: 100, steps: [step()], ...overrides,
});
/** Make the nth insert into run_steps fail. */
const failInsert = (nth: number) => {
    const db: any = getTestDb();
    const run = db.run;
    let seen = 0;
    db.run = function (sql: string, ...args: any[]) {
        if (/INSERT INTO run_steps/.test(sql) && ++seen === nth) throw new Error('disk full');
        return run.call(this, sql, ...args);
    };
};

test('runs: a run is stored with its steps and reads back', () => {
    const id = runs.saveRun(runInput({
        steps: [
            step({ request: request({ method: 'POST', preRequestScript: 'SCRIPT', testScript: 'SCRIPT' }), consoleOutput: ['CONSOLE'], csvVariables: { row: 'CSVROW' }, testResults: [{ name: 'ok', passed: true, stack: 'x' }] }),
            step({ response: undefined, passed: false, error: 'Error: refused' }),
        ],
    }));
    const run = runs.getRun(id);
    assert.deepEqual(
        [run.targetType, run.targetId, run.collectionId, run.environmentId, run.state, run.healthy, run.totalSteps, run.passedSteps, run.failedSteps, run.startedAt, run.completedAt, run.durationMs],
        ['collection', 'c1', 'c1', null, 'completed', false, 2, 1, 1, 1000, 1100, 100]);
    const [first, second] = run.steps;
    assert.deepEqual([first.seq, first.method, first.status, first.healthy, first.error, first.bodyOmitted], [0, 'POST', 200, true, null, false]);
    assert.deepEqual(first.assertions, [{ name: 'ok', passed: true }]);
    assert.equal(first.response.body, '{"ok":true}');
    assert.deepEqual([second.seq, second.status, second.response, second.healthy, second.error], [1, null, null, false, 'Error: refused']);
    assert.ok(!/SCRIPT|CONSOLE|CSVROW/.test(dump()));
    assert.equal(runs.getRun('missing'), null);
});

test('runs: a token is redacted in the step that returns it and in the step that echoes it', () => {
    const input = freeze(runInput({
        steps: [
            step({ response: response('{"echo":"CANARY-tok","accessToken":"CANARY-tok"}') }),
            step({
                request: request({ url: 'http://api.test/CANARY-tok' }), response: response('{"you_sent":["CANARY-tok"]}'), passed: false,
                error: 'bad CANARY-tok', testResults: [{ name: 'has CANARY-tok', passed: false, error: 'got CANARY-tok' }],
            }),
        ],
    }));
    const { steps } = runs.getRun(runs.saveRun(input));
    assert.ok(!dump().includes('CANARY'));
    assert.deepEqual(JSON.parse(steps[0].response.body), { echo: REDACTED, accessToken: REDACTED });
    assert.deepEqual(JSON.parse(steps[1].response.body), { you_sent: [REDACTED] });
    assert.deepEqual(steps[1].assertions, [{ name: `has ${REDACTED}`, passed: false, error: `got ${REDACTED}` }]);
});

test('runs: secret variable values come from enabled variables in every scope', () => {
    const variable = (key: string, value: string, extra = {}) => ({ id: key, key, value, enabled: true, secret: true, ...extra });
    const env = createEnvironment('e');
    updateEnvironment({ ...env, variables: [variable('a', 'env-secret'), variable('off', 'disabled-x', { enabled: false }), variable('plain', 'plain-x', { secret: false })] });
    setGlobalVariables([variable('g', 'global-secret')]);
    const values = runs.getSecretValues(env.id, [variable('c', 'pre-{{plain}}')]);
    assert.deepEqual(new Set(values), new Set(['env-secret', 'global-secret', 'pre-{{plain}}', 'pre-plain-x']));
    assert.deepEqual(runs.getSecretValues(null), ['global-secret']);
});

test('runs: health needs a completed state and an assertion or a 2xx/3xx status', () => {
    const healthy = (overrides: any) => runs.getRun(runs.saveRun(runInput(overrides))).healthy;
    const passing = [{ name: 'is 401', passed: true }];
    assert.equal(healthy({}), true);
    assert.equal(healthy({ steps: [failedStep()] }), false);
    assert.equal(healthy({ steps: [step({ response: response('', { status: 401 }), testResults: passing })] }), true);
    assert.equal(healthy({ steps: [step(), failedStep()] }), false);
    assert.equal(healthy({ steps: [] }), false);
    assert.equal(healthy({ state: 'cancelled' }), false);
    assert.equal(healthy({ state: 'error' }), false);
});

test('runs: a response body over 1 MiB is omitted and keeps its size', () => {
    const limit = 1024 * 1024;
    // Two bytes per character, so the limit is measured in bytes
    const over = 'é'.repeat(limit / 2) + 'x';
    const id = runs.saveRun(runInput({
        steps: [step({ response: response('x'.repeat(limit)) }), step({ response: response(over, { size: limit + 1 }) })],
    }));
    const { steps } = runs.getRun(id);
    assert.deepEqual(steps.map((s: any) => [s.bodyOmitted, s.response.body.length, s.response.size]), [[false, limit, limit], [true, 0, limit + 1]]);
});

test('runs: retention keeps the newest 50 plus the newest healthy run', () => {
    const healthyId = runs.saveRun(runInput({ startedAt: 1 }));
    runs.saveRun(runInput({ startedAt: 1, environmentId: 'other' }));
    runs.saveRun(runInput({ startedAt: 1, targetType: 'folder' }));
    for (let i = 0; i < 60; i++) runs.saveRun(runInput({ startedAt: 100 + i, steps: [failedStep(), failedStep()] }));

    const kept = select("SELECT id, started_at FROM runs WHERE target_type = 'collection' AND environment_id IS NULL ORDER BY started_at");
    assert.equal(kept.length, 51);
    assert.deepEqual([kept[0][0], kept[1][1], kept[50][1]], [healthyId, 110, 159]);
    assert.equal(runs.getLastHealthyRun('collection', 'c1', null).id, healthyId);
    assert.equal(runs.getLastHealthyRun('collection', 'c1', null).steps.length, 1);
    assert.equal(orphans(), 0);
    assert.equal(count('runs'), 53);
    assert.equal(count('run_steps'), 50 * 2 + 3);
});

test('runs: healthy runs are looked up per environment, newest first', () => {
    const a = runs.saveRun(runInput({ environmentId: 'a', startedAt: 1 }));
    const b = runs.saveRun(runInput({ environmentId: 'a', startedAt: 2 }));
    runs.saveRun(runInput({ environmentId: 'a', startedAt: 3, steps: [failedStep()] }));
    assert.equal(runs.getLastHealthyRun('collection', 'c1', 'a').id, b);
    assert.equal(runs.getLastHealthyRun('collection', 'c1', null), null);
    const listed = runs.listRuns('collection', 'c1', 5);
    assert.deepEqual(listed.map((r: any) => r.startedAt), [3, 2, 1]);
    assert.equal(listed[2].id, a);
    assert.equal(runs.listRuns('collection', 'c1', 1).length, 1);
    assert.deepEqual(runs.listRuns('folder', 'c1', 5), []);
});

test('runs: a failed save leaves no partial rows and later saves work', () => {
    const before = runs.saveRun(runInput());
    failInsert(2);
    assert.throws(() => runs.saveRun(runInput({ steps: [step(), step()] })), /disk full/);
    assert.deepEqual([count('runs'), count('run_steps')], [1, 1]);
    runs.saveRun(runInput());
    assert.equal(count('runs'), 2);
    assert.ok(runs.getRun(before));
});

test('runs: deleteAllRuns removes runs and steps', () => {
    runs.saveRun(runInput());
    runs.deleteAllRuns();
    assert.deepEqual([count('runs'), count('run_steps')], [0, 0]);
});

test('migration: 005 keeps existing history rows unchanged', async () => {
    const dir = path.join(__dirname, '../src/main/storage/migrations');
    const db = new (await initSqlJs()).Database();
    for (const file of fs.readdirSync(dir).sort()) {
        if (file === '005-runs.sql') {
            db.run("INSERT INTO history (id, timestamp, method, url, request_json, response_json, status, duration_ms) VALUES ('h1', 1, 'GET', 'u', '{}', '{}', 200, 5)");
        }
        db.run(fs.readFileSync(path.join(dir, file), 'utf-8'));
    }
    assert.deepEqual(db.exec('SELECT id, url, collection_item_id FROM history')[0].values, [['h1', 'u', null]]);
    db.close();
});
