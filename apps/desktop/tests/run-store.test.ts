/**
 * Run store: secret redaction, run persistence and history wiring.
 * Run with: npm run test:unit (from apps/desktop)
 */
import { initTestDb, getTestDb, ipcHandlers } from '../features/support/db-mock';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import initSqlJs from 'sql.js';

// Loaded with require so the electron/database mocks above are already installed.
const { IPC_CHANNELS } = require('@everest/core');
const { REDACTED, collectSecrets, createRedactor } = require('../src/main/utils/redact');
const runs = require('../src/main/services/run-service');
const { createEnvironment, updateEnvironment, setGlobalVariables } = require('../src/main/services/environment-service');
const collections = require('../src/main/services/collection-service');
const { runCollection, cancelRun } = require('../src/main/services/runner-service');
const { registerRequestHandlers } = require('../src/main/ipc/request.ipc');
const { registerHistoryHandlers } = require('../src/main/ipc/history.ipc');
const { RequestExecutor } = require('../src/main/runtime/request-executor');

let server: http.Server;
let base = '';
let onSlowRequest = () => {};

before(async () => {
    server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const json = (status: number, value: any) => {
                res.writeHead(status, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=CANARY-cookie; Path=/' });
                res.end(JSON.stringify(value));
            };
            if (req.url === '/login') return json(200, { user: 'bob', accessToken: 'CANARY-login', roles: ['a', 'b'] });
            if (req.url === '/500') return json(500, {});
            if (req.url === '/401') return json(401, {});
            if (req.url === '/slow') { onSlowRequest(); setTimeout(() => json(200, {}), 2000).unref(); return; }
            json(200, { seenUrl: req.url, seenHeaders: Object.values(req.headers), seenBody: body });
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    registerRequestHandlers();
    registerHistoryHandlers();
});
after(() => { RequestExecutor.destroyAgents(); server.closeAllConnections(); server.close(); });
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

test('redact: session and JWT keys are sensitive, similar names are not', () => {
    const body = JSON.stringify({ session: 'CANARY-1', session_id: 'CANARY-2', 'Session-Token': 'CANARY-3', JWT: 'CANARY-4', sessions: 'open', jwtIssuer: 'me' });
    assert.deepEqual(JSON.parse(redactBody(body)), {
        session: REDACTED, session_id: REDACTED, 'Session-Token': REDACTED, JWT: REDACTED, sessions: 'open', jwtIssuer: 'me',
    });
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
    const unicode = Buffer.from('bób:pässwörd').toString('base64');
    const typed = request({ auth: { type: 'basic', basic: { username: 'bób', password: 'pässwörd' } } });
    assert.ok(collectSecrets([{ request: typed }]).has(unicode));
    assert.ok(collectSecrets([{ request: request({ headers: [row('Authorization', `Basic ${unicode}`)] }) }]).has('pässwörd'));
    assert.doesNotThrow(() => collectSecrets([{ request: request({ headers: [row('Authorization', 'Basic ***')] }) }]));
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

test('migration: 007 keeps existing run steps, without a step ID', async () => {
    const dir = path.join(__dirname, '../src/main/storage/migrations');
    const db = new (await initSqlJs()).Database();
    for (const file of fs.readdirSync(dir).sort()) {
        if (file === '007-run-step-id.sql') {
            db.run(`INSERT INTO run_steps (id, run_id, seq, item_id, item_name, iteration, method, url, duration_ms, passed, healthy, request_json, assertions_json)
                    VALUES ('rs1', 'r1', 0, 'i1', 'Item', 0, 'GET', 'u', 5, 1, 1, '{}', '[]')`);
        }
        db.run(fs.readFileSync(path.join(dir, file), 'utf-8'));
    }
    assert.deepEqual(db.exec('SELECT id, item_id, step_id FROM run_steps')[0].values, [['rs1', 'i1', null]]);
    db.close();
});

// ── Part 3: wiring ───────────────────────────────────────────────

const send = (config: any, environmentId?: string, itemId?: string) =>
    ipcHandlers[IPC_CHANNELS.REQUEST_SEND]({}, config, environmentId, itemId);
const history = () => ipcHandlers[IPC_CHANNELS.HISTORY_GET_ALL]({});
const secretVariable = (key: string, value: string) => ({ id: key, key, value, enabled: true, secret: true });
const seedEnvironment = (...variables: any[]) => {
    const env = createEnvironment('e');
    updateEnvironment({ ...env, variables });
    return env.id;
};
/** Create a collection with one folder F that holds the given requests. */
const seed = (requests: any[]) => {
    const col = collections.createCollection('Col');
    const folder = collections.addCollectionItem(col.id, null, { name: 'F', type: 'folder', parentId: null });
    requests.forEach((r, i) => collections.addCollectionItem(col.id, folder.id, {
        name: r.name ?? `R${i}`, type: 'request', parentId: folder.id, request: request({ id: `q${i}`, url: `${base}/echo`, ...r }),
    }));
    return { collection: collections.getCollectionById(col.id), folderId: folder.id };
};
const run = (collection: any, config: any = {}) =>
    runCollection(collection, { collectionId: collection.id, iterations: 1, delayMs: 0, stopOnError: false, ...config });
/** One request per kind of credential. */
const credentialRequests = () => [
    { auth: { type: 'bearer', bearer: { token: 'CANARY-bearer' } } },
    { auth: { type: 'basic', basic: { username: 'bob', password: 'CANARY-basic' } } },
    { auth: { type: 'api-key', apiKey: { key: 'k', value: 'CANARY-apikey', addTo: 'query' } } },
    { url: `${base}/echo?api_key=CANARY-query`, params: [row('api_key', 'CANARY-query')] },
    { url: `${base}/{{path}}`, headers: [row('X-Custom', '{{path}}')] },
    { url: `${base}/login`, method: 'POST', body: { type: 'json', raw: '{"password":"CANARY-password"}' } },
];

test('wiring: no canary reaches the database after sends and a run', async () => {
    const environmentId = seedEnvironment(secretVariable('path', 'CANARY-variable'));
    const { collection } = seed(credentialRequests());
    const basic = Buffer.from('bob:CANARY-basic').toString('base64');

    const live = [];
    for (const r of credentialRequests()) live.push(await send(request({ url: `${base}/echo`, ...r }), environmentId));
    const result = await run(collection, { environmentId });

    assert.deepEqual([count('history'), count('runs'), count('run_steps')], [6, 1, 6]);
    assert.ok(!dump().includes('CANARY') && !dump().includes(basic), dump());
    assert.deepEqual([result.totalRequests, result.totalPassed], [6, 6]);

    // The caller still sees real data
    for (const body of [live[5].response.body, result.results[5].response.body]) {
        assert.deepEqual(JSON.parse(body), { user: 'bob', accessToken: 'CANARY-login', roles: ['a', 'b'] });
    }
    assert.ok(live[0].response.body.includes('Bearer CANARY-bearer'));
    assert.ok(live[2].response.body.includes('k=CANARY-apikey'));
    assert.equal(result.results[0].request.auth.bearer.token, 'CANARY-bearer');
    // and the stored body keeps its shape
    assert.deepEqual(JSON.parse(runs.getRun(result.runId).steps[5].response.body), { user: 'bob', accessToken: REDACTED, roles: ['a', 'b'] });
});

test('wiring: a token from step 1 is redacted where step 2 echoes it', async () => {
    const { collection } = seed([
        { url: `${base}/login`, testScript: `pm.variables.set('t', pm.response.json().accessToken)` },
        { url: `${base}/echo`, headers: [row('X-Custom', '{{t}}')] },
    ]);
    const result = await run(collection);
    assert.ok(result.results[1].response.body.includes('CANARY-login'));
    assert.ok(!dump().includes('CANARY'));
    assert.ok(JSON.parse(runs.getRun(result.runId).steps[1].response.body).seenHeaders.includes(REDACTED));
});

test('wiring: history keeps {{token}} and the collection item, and stores literal secrets as the marker', async () => {
    const environmentId = seedEnvironment(secretVariable('token', 'CANARY-token'));
    const { collection } = seed([{}]);
    const itemId = collection.items[0].children[0].id;
    await send(request({
        url: `${base}/echo?token={{token}}`, headers: [row('Authorization', 'Bearer {{token}}'), row('X-Api-Key', 'CANARY-literal')],
    }), environmentId, itemId);

    const [entry] = await history();
    assert.deepEqual(entry.request.headers.map((h: any) => h.value), ['Bearer {{token}}', REDACTED]);
    assert.equal(entry.request.url, `${base}/echo?token={{token}}`);
    assert.deepEqual(select('SELECT url, collection_item_id FROM history'), [[entry.request.url, itemId]]);
    assert.ok(!dump().includes('CANARY'));
});

test('wiring: a secret changed by the request script is redacted with its old and new value', async () => {
    const environmentId = seedEnvironment(secretVariable('s', 'CANARY-old'));
    await send(request({
        url: `${base}/{{s}}`, headers: [row('X-Custom', 'CANARY-old')], preRequestScript: `pm.environment.set('s', ['CANARY', 'new'].join('-'))`,
    }), environmentId);
    assert.equal(count('history'), 1);
    assert.ok(!/CANARY-(old|new)/.test(dump()), dump());
});

test('wiring: a value that a run script stores in a secret variable is redacted', async () => {
    const environmentId = seedEnvironment(secretVariable('s', ''));
    const { collection } = seed([
        { testScript: `pm.environment.set('s', ['CANARY', 'runtime'].join('-'))` },
        { url: `${base}/{{s}}` },
    ]);
    const result = await run(collection, { environmentId });
    assert.ok(result.results[1].request.url.endsWith('/CANARY-runtime'));
    assert.ok(!dump().includes('CANARY-runtime'), dump());
    assert.equal(count('run_steps'), 2);
});

test('wiring: a history failure does not hide the response', async () => {
    const db: any = getTestDb();
    const original = db.run;
    db.run = function (sql: string, ...args: any[]) {
        if (/INSERT INTO history/.test(sql)) throw new Error('disk full');
        return original.call(this, sql, ...args);
    };
    const result = await send(request({ url: `${base}/login` }));
    assert.equal(result.response.status, 200);
    assert.equal(count('history'), 0);
});

test('wiring: a looped request creates one step per execution', async () => {
    const { collection } = seed([
        { name: 'A' },
        { name: 'B', testScript: `const n = Number(pm.variables.get('n') || 0) + 1; pm.variables.set('n', n); pm.execution.setNextRequest(n < 3 ? 'B' : null)` },
    ]);
    const stored = runs.getRun((await run(collection)).runId);
    assert.deepEqual(stored.steps.map((s: any) => [s.seq, s.itemName]), [[0, 'A'], [1, 'B'], [2, 'B'], [3, 'B']]);
    assert.ok(stored.steps.every((s: any) => s.stepId === null));
    assert.equal(stored.healthy, true);
});

test('wiring: health of a 500 without assertions and a 401 with a passing one', async () => {
    const healthOf = async (r: any) => runs.getRun((await run(seed([r]).collection)).runId).healthy;
    assert.equal(await healthOf({ url: `${base}/500` }), false);
    assert.equal(await healthOf({ url: `${base}/401`, testScript: `pm.test('is 401', () => pm.response.to.have.status(401))` }), true);
});

test('wiring: folder runs are stored under the folder', async () => {
    const { collection, folderId } = seed([{}]);
    const { runId } = await run(collection, { folderId });
    const stored = runs.getRun(runId);
    assert.deepEqual([stored.targetType, stored.targetId, stored.collectionId, stored.name], ['folder', folderId, collection.id, 'F']);
    assert.equal(stored.steps[0].stepId, null);
    assert.equal(runs.getLastHealthyRun('folder', folderId, null).id, runId);
});

test('wiring: stop-on-error and cancelled runs are stored and not healthy', async () => {
    const failing = seed([{ testScript: `pm.test('no', () => { throw new Error('x') })` }, {}]).collection;
    const stopped = runs.getRun((await run(failing, { stopOnError: true })).runId);
    assert.deepEqual([stopped.state, stopped.healthy, stopped.totalSteps], ['error', false, 1]);

    const slow = seed([{}, { url: `${base}/slow` }, {}]).collection;
    onSlowRequest = () => cancelRun(slow.id);
    const result = await run(slow);
    const cancelled = runs.getRun(result.runId);
    assert.equal(result.aborted, true);
    assert.deepEqual([cancelled.state, cancelled.healthy, cancelled.totalSteps, cancelled.failedSteps], ['cancelled', false, 2, 1]);
});

test('wiring: a failed save still resolves the run, without runId or request data in the log', async t => {
    const logged: any[] = [];
    t.mock.method(console, 'error', (...args: any[]) => { logged.push(args.join(' ')); });
    const { collection } = seed([{ url: `${base}/login` }, {}]);
    failInsert(2);
    const result = await run(collection);
    assert.equal(result.totalPassed, 2);
    assert.ok(!('runId' in result));
    assert.deepEqual([count('runs'), count('run_steps')], [0, 0]);
    assert.equal(logged.length, 1);
    assert.ok(!/CANARY|127\.0\.0\.1/.test(logged[0]));
});

test('wiring: clearing history also deletes runs', async () => {
    await send(request({ url: `${base}/echo` }));
    await run(seed([{}]).collection);
    await ipcHandlers[IPC_CHANNELS.HISTORY_CLEAR]({});
    assert.deepEqual([count('history'), count('runs'), count('run_steps')], [0, 0, 0]);
});
