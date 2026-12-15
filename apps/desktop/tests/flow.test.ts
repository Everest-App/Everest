/**
 * Linear flows: extraction, engine, storage and wiring.
 * Run with: npm run test:unit (from apps/desktop)
 */
import { initTestDb, getTestDb, ipcHandlers } from '../features/support/db-mock';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

// Loaded with require so the electron/database mocks above are already installed.
const { extractValue } = require('../src/main/runtime/flow-extract');
const { FlowRunner } = require('../src/main/runtime/flow-runner');
const { EnvironmentManager } = require('../src/main/runtime/environment-manager');
const { CollectionVariableManager } = require('../src/main/runtime/collection-variable-manager');
const { RequestExecutor } = require('../src/main/runtime/request-executor');
const collections = require('../src/main/services/collection-service');
const environments = require('../src/main/services/environment-service');
const { isStepHealthy } = require('../src/main/services/run-service');

let server: http.Server;
let base = '';
/** Every request the server received, such as "GET /orders/1" */
let seen: { line: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
let onSlowRequest = () => {};
const ORDER_ID = '9007199254740993';
const TOKEN = 'CANARY-login-token';

before(async () => {
    server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const line = `${req.method} ${req.url}`;
            seen.push({ line, headers: req.headers, body });
            const json = (status: number, value: string, headers = {}) => {
                res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
                res.end(value);
            };
            const authorized = req.headers.authorization === `Bearer ${TOKEN}`;
            // "session" is not a sensitive key name, so only its use as a credential reveals it
            if (line === 'POST /login') return json(200, `{"data":{"session":"${TOKEN}"}}`, { 'Set-Cookie': 'sid=cookie-1' });
            if (line === 'POST /orders') return authorized ? json(201, `{"order":{"id":${ORDER_ID}},"by":"${TOKEN}"}`) : json(401, '{}');
            if (req.url === `/orders/${ORDER_ID}`) return authorized ? json(200, `{"id":${ORDER_ID}}`) : json(401, '{}');
            if (req.url === '/500') return json(500, '{"v":1}');
            if (req.url === '/slow') { onSlowRequest(); setTimeout(() => json(200, '{}'), 3000).unref(); return; }
            json(200, JSON.stringify({ url: req.url, n: seen.length, jwt: 'CANARY-unused', headers: req.headers }));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { RequestExecutor.destroyAgents(); server.closeAllConnections(); server.close(); });
beforeEach(async () => { await initTestDb(); seen = []; onSlowRequest = () => {}; });

const lines = () => seen.map(s => s.line);
const variable = (key: string, value: string, extra = {}) => ({ id: key, key, value, enabled: true, ...extra });
const request = (overrides: any = {}) => ({
    id: 'r', method: 'GET', url: `${base}/echo`, params: [], headers: [], body: { type: 'none' }, auth: { type: 'none' }, ...overrides,
});
/** Create a collection and return a function that adds a request and returns its item ID. */
const collection = (name: string, variables: any[] = [], scripts: [string?, string?] = []) => {
    const col = collections.createCollection(name, '', ...scripts);
    collections.setCollectionVariables(col.id, variables);
    const add = (path: string, overrides: any = {}, parentId: string | null = null): string =>
        collections.addCollectionItem(col.id, parentId, { name: path, type: 'request', parentId, request: request({ url: base + path, ...overrides }) }).id;
    return Object.assign(add, { id: col.id as string });
};
/** Definition from [itemId, extractions] pairs, with steps s1, s2... stored in reverse to prove that array order is ignored. */
const define = (...steps: [string, any[]?][]) => ({
    version: 1, start: steps.length ? 's1' : null,
    steps: steps.map(([itemId, extract = []], i) => ({
        id: `s${i + 1}`, itemId, next: i + 1 < steps.length ? `s${i + 2}` : null, extract,
    })).reverse(),
});
const bearer = (token: string) => ({ auth: { type: 'bearer', bearer: { token } } });
const services = (environmentId: string | null = null) => ({
    getItem: collections.getItemWithAncestors,
    isHealthy: isStepHealthy,
    environment: new EnvironmentManager(environmentId, false),
    globals: environments.getGlobalScope(),
    collectionVariables: (id: string) => new CollectionVariableManager(id, false),
});
const states = (result: any) => result.steps.map((s: any) => s.state);
const start = (definition: any, mode = 'all', environmentId?: string) => {
    const paused: (() => void)[] = [];
    const log: string[] = [];
    const runner = new FlowRunner(definition, mode, services(environmentId), {
        onStep: (s: any) => log.push(`${s.stepId}:${s.state}`),
        onState: (state: string) => { log.push(state); if (state === 'paused') paused.splice(0).forEach(f => f()); },
    });
    return { runner, log, done: runner.run(), untilPaused: () => new Promise<void>(resolve => paused.push(resolve)) };
};
/** Login, create, get and delete an order with requests from two collections and no scripts. */
const orderFlow = () => {
    const auth = collection('Auth');
    const shop = collection('Shop');
    return define(
        [auth('/login', { method: 'POST' }), [extraction(['data', 'session'], 'token')]],
        [shop('/orders', { method: 'POST', ...bearer('{{token}}') }), [extraction(['order', 'id'], 'orderId')]],
        [shop('/orders/{{orderId}}', bearer('{{token}}'))],
        [auth('/orders/{{orderId}}', { method: 'DELETE', headers: [{ id: 'h', key: 'Authorization', value: 'Bearer {{token}}', enabled: true }] })],
    );
};
const ORDER_LINES = ['POST /login', 'POST /orders', `GET /orders/${ORDER_ID}`, `DELETE /orders/${ORDER_ID}`];

// ── Part 1: extraction ───────────────────────────────────────────

const extraction = (path: any[], variable = 'v', source = 'body') => ({ id: `x-${variable}`, variable, source, path });
const reply = (body: any, headers: any = {}) => ({
    status: 200, statusText: 'OK', headers, body: typeof body === 'string' ? body : JSON.stringify(body), size: 0, time: 0, contentType: '',
});
const pick = (body: any, ...path: any[]) => extractValue(reply(body), extraction(path));

test('extract: strings pass unchanged, other values become text or JSON', () => {
    const body = { s: ' a"b ', empty: '', n: 1.5, zero: 0, t: false, list: [{ id: 7 }], o: { k: [1, null] } };
    assert.equal(pick(body, 's'), ' a"b ');
    assert.equal(pick(body, 'empty'), '');
    assert.equal(pick(body, 'n'), '1.5');
    assert.equal(pick(body, 'zero'), '0');
    assert.equal(pick(body, 't'), 'false');
    assert.equal(pick(body, 'list', 0, 'id'), '7');
    assert.equal(pick(body, 'o'), '{"k":[1,null]}');
    assert.equal(pick('[10,20]', 1), '20');
});

test('extract: path segments are literal keys', () => {
    assert.equal(pick({ 'a.b': { '0': 'x' }, a: { b: 'wrong' } }, 'a.b', '0'), 'x');
    assert.equal(pick('{"__proto__":"own"}', '__proto__'), 'own');
});

test('extract: a missing path, null or non-JSON body names the variable and the path', () => {
    const fails = (body: any, path: any[], pattern: RegExp) =>
        assert.throws(() => extractValue(reply(body), extraction(path, 'orderId')), (e: Error) => {
            assert.match(e.message, /orderId/);
            assert.match(e.message, pattern);
            return true;
        });
    fails({ data: [] }, ['data', 0, 'a.b'], /data\[0\]\["a\.b"\]/);
    fails({ data: { id: null } }, ['data', 'id'], /data\.id.*null/);
    fails('<html>', ['data', 'id'], /data\.id.*not valid JSON/);
    for (const path of [['toString'], ['s', 'length'], ['list', 'length'], ['list', -1]]) fails({ s: 'abc', list: [1] }, path, /not found/);
});

test('extract: header names are case-insensitive', () => {
    const header = (name: string) => extractValue(reply('', { 'X-Order': '42', 'set-cookie': ['a=1'] }), extraction([name], 'orderId', 'header'));
    assert.equal(header('x-order'), '42');
    assert.equal(header('Set-Cookie'), 'a=1');
    assert.throws(() => header('X-None'), /orderId.*X-None/);
});

test('extract: large integers keep every digit, also inside objects', () => {
    const body = '{"id":9007199254740993,"neg":-9007199254740993,"o":{"ids":[12345678901234567890]}}';
    assert.equal(pick(body, 'id'), '9007199254740993');
    assert.equal(pick(body, 'neg'), '-9007199254740993');
    assert.equal(pick(body, 'o'), '{"ids":[12345678901234567890]}');
    assert.throws(() => pick(body, 'id', 'rawJSON'), /not found/);
});

test('extract: without source text support a large integer is an error, not a rounded number', () => {
    const json = JSON as any;
    const { rawJSON } = json;
    json.rawJSON = undefined;
    try {
        const body = '{"id":9007199254740993,"o":{"ids":[9007199254740993]},"small":5}';
        assert.throws(() => pick(body, 'id'), /v.*id.*precision/);
        assert.throws(() => pick(body, 'o'), /precision/);
        assert.equal(pick(body, 'small'), '5');
    } finally {
        json.rawJSON = rawJSON;
    }
});

// ── Part 2: engine ───────────────────────────────────────────────

test('engine: an order flow across two collections passes values without scripts', async () => {
    const { done, log } = start(orderFlow());
    const result = await done;
    assert.equal(result.state, 'completed');
    assert.deepEqual(states(result), ['passed', 'passed', 'passed', 'passed']);
    assert.deepEqual(lines(), ORDER_LINES);
    assert.deepEqual(result.steps[1].extracted.map((e: any) => [e.variable, e.value]), [['orderId', ORDER_ID]]);
    assert.deepEqual(log.slice(0, 3), ['running', 's1:running', 's1:passed']);
    // The cookie jar is shared too
    assert.equal(seen[3].headers.cookie, 'sid=cookie-1');
});

test('engine: each step uses the variables and inherited scripts of its own collection', async () => {
    const env = environments.createEnvironment('e');
    environments.updateEnvironment({ ...env, variables: [variable('env', 'E')] });
    environments.setGlobalVariables([variable('glob', 'G')]);
    const a = collection('A', [variable('who', 'a'), variable('n', '0')], [`pm.collectionVariables.set('n', Number(pm.collectionVariables.get('n')) + 1)`]);
    const b = collection('B', [variable('who', 'b')], [undefined, `pm.test('from B', () => {})`]);
    const folder = collections.addCollectionItem(b.id, null, { name: 'F', type: 'folder', parentId: null, preRequestScript: `pm.variables.set('folder', 'f')` });
    const path = '/{{who}}/{{n}}/{{env}}/{{glob}}/{{folder}}';
    const result = await start(define([a(path)], [b(path, {}, folder.id)], [a(path)]), 'all', env.id).done;
    // Collection changes last for the run; local variables such as "folder" carry over to later steps
    assert.deepEqual(lines().map(decodeURIComponent), ['GET /a/1/E/G/{{folder}}', 'GET /b/{{n}}/E/G/f', 'GET /a/2/E/G/f']);
    assert.deepEqual(result.steps.map((s: any) => s.testResults.length), [0, 1, 0]);
});

test('engine: script changes to flow variables carry forward, including unsets', async () => {
    const c = collection('C');
    const result = await start(define(
        [c('/one'), [extraction(['url'], 'x'), extraction(['n'], 'y')]],
        [c('/two', { testScript: `pm.variables.set('x', 'changed'); pm.variables.unset('y')` })],
        [c('/{{x}}/{{y}}')],
    )).done;
    assert.equal(result.state, 'completed');
    assert.equal(decodeURIComponent(lines()[2]), 'GET /changed/{{y}}');
});

test('engine: a missing path fails the step and later steps do not run', async () => {
    const c = collection('C');
    const result = await start(define([c('/one'), [extraction(['data', 'id'], 'orderId')]], [c('/two')], [c('/three')])).done;
    assert.equal(result.state, 'error');
    assert.deepEqual(states(result), ['failed', 'not-run', 'not-run']);
    assert.match(result.steps[0].error, /orderId.*data\.id/);
    assert.deepEqual(lines(), ['GET /one']);
});

test('engine: a 500 without assertions stops the flow, a 500 with a passing one does not', async () => {
    const c = collection('C');
    const stopped = await start(define([c('/500')], [c('/two')])).done;
    assert.deepEqual([stopped.state, ...states(stopped)], ['error', 'failed', 'not-run']);
    assert.match(stopped.steps[0].error, /500/);
    const asserted = c('/500', { testScript: `pm.test('is 500', () => pm.response.to.have.status(500))` });
    assert.equal((await start(define([asserted], [c('/two')])).done).state, 'completed');
});

test('engine: step mode sends one request per next and sees extractions added while paused', async () => {
    const c = collection('C');
    const definition = define([c('/one')], [c('/{{late}}')], [c('/three')], [c('/four')]);
    const { runner, done, untilPaused } = start(definition, 'step');
    await untilPaused();
    assert.deepEqual(lines(), ['GET /one']);

    const edited = structuredClone(definition);
    edited.steps.find((s: any) => s.id === 's1')!.extract = [extraction(['n'], 'late')];
    runner.updateDefinition(edited);
    let paused = untilPaused();
    runner.next();
    runner.next(); // a double click must not skip a pause
    await paused;
    assert.deepEqual(lines(), ['GET /one', 'GET /1']);

    paused = untilPaused();
    runner.next();
    await paused;
    assert.equal(seen.length, 3);
    runner.next();
    const result = await done;
    assert.equal(result.state, 'completed');
    assert.deepEqual(result.steps[0].extracted.map((e: any) => [e.variable, e.value]), [['late', '1']]);
});

test('engine: unchanged extractions are applied once, changed ones again', async () => {
    const c = collection('C');
    const definition = define(
        [c('/one'), [extraction(['url'], 'x'), extraction(['url'], 'y')]],
        [c('/two', { testScript: `pm.variables.set('x', 'script'); pm.variables.set('y', 'script')` })],
        [c('/{{x}}/{{y}}')],
    );
    const { runner, done, untilPaused } = start(definition, 'step');
    await untilPaused();
    const paused = untilPaused();
    runner.next();
    await paused;
    const edited = structuredClone(definition);
    edited.steps.find((s: any) => s.id === 's1')!.extract[1].path = ['n'];
    runner.updateDefinition(edited);
    runner.runRest();
    await done;
    assert.equal(lines()[2], 'GET /script/1');
});

test('engine: an extraction added while paused that does not resolve fails its step', async () => {
    const c = collection('C');
    const definition = define([c('/one')], [c('/two')]);
    const { runner, done, untilPaused } = start(definition, 'step');
    await untilPaused();
    const edited = structuredClone(definition);
    edited.steps.find((s: any) => s.id === 's1')!.extract = [extraction(['nope'], 'late')];
    runner.updateDefinition(edited);
    runner.next();
    const result = await done;
    assert.deepEqual([result.state, ...states(result), seen.length], ['error', 'failed', 'not-run', 1]);
});

test('engine: runRest finishes without further pauses', async () => {
    const c = collection('C');
    const { runner, log, done, untilPaused } = start(define([c('/1')], [c('/2')], [c('/3')]), 'step');
    await untilPaused();
    runner.runRest();
    assert.equal((await done).state, 'completed');
    assert.equal(log.filter(l => l === 'paused').length, 1);
});

test('engine: cancel works while paused and during a request', async () => {
    const c = collection('C');
    const paused = start(define([c('/one')], [c('/two')]), 'step');
    await paused.untilPaused();
    paused.runner.cancel();
    const first = await paused.done;
    assert.deepEqual([first.state, ...states(first), seen.length], ['cancelled', 'passed', 'not-run', 1]);

    const active = start(define([c('/slow')], [c('/two')]));
    onSlowRequest = () => active.runner.cancel();
    const started = Date.now();
    const second = await active.done;
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual([second.state, ...states(second), seen.length], ['cancelled', 'failed', 'not-run', 2]);
});

test('engine: the same request used twice keeps separate results', async () => {
    const item = collection('C')('/same');
    const result = await start(define([item, [extraction(['n'], 'a')]], [item, [extraction(['n'], 'b')]])).done;
    assert.deepEqual(result.steps.map((s: any) => [s.stepId, s.extracted[0].value]), [['s1', '1'], ['s2', '2']]);
});

test('engine: setNextRequest is ignored with a console line', async () => {
    const c = collection('C');
    const result = await start(define([c('/one', { testScript: `pm.execution.setNextRequest(null)` })], [c('/two')])).done;
    assert.equal(result.state, 'completed');
    assert.ok(result.steps[0].consoleOutput.some((l: string) => /setNextRequest/.test(l)));
    assert.equal(result.steps[1].consoleOutput.length, 0);
});

test('engine: a missing request blocks the run before anything is sent', async () => {
    const c = collection('C');
    await assert.rejects(start(define([c('/one')], ['gone'])).done, /Step 2/);
    assert.equal(seen.length, 0);
});

test('engine: a request deleted while paused fails its step', async () => {
    const c = collection('C');
    const second = c('/two');
    const { runner, done, untilPaused } = start(define([c('/one')], [second]), 'step');
    await untilPaused();
    collections.deleteCollectionItem(second);
    runner.next();
    const result = await done;
    assert.deepEqual([result.state, ...states(result), seen.length], ['error', 'passed', 'failed', 1]);
});
