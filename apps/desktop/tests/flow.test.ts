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
const runs = require('../src/main/services/run-service');
const { isStepHealthy } = runs;
const flows = require('../src/main/services/flow-service');
const { registerFlowHandlers } = require('../src/main/ipc/flow.ipc');
const { IPC_CHANNELS } = require('@everest/core');
const ui = require('../src/renderer/components/flows/flow-utils');
const { useFlowStore, environmentOf } = require('../src/renderer/store/flow-store');
const { useTabStore } = require('../src/renderer/store/tab-store');
const { useRunnerStore } = require('../src/renderer/store/runner-store');
const { useEnvironmentStore } = require('../src/renderer/store/environment-store');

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
            // "credentialValue" is not a sensitive key name, so only its use as a credential reveals it
            if (line === 'POST /login') return json(200, `{"data":{"credentialValue":"${TOKEN}"}}`, { 'Set-Cookie': 'sid=cookie-1' });
            if (line === 'POST /orders') return authorized ? json(201, `{"order":{"id":${ORDER_ID}},"by":"${TOKEN}"}`) : json(401, '{}');
            if (req.url === `/orders/${ORDER_ID}`) return authorized ? json(200, `{"id":${ORDER_ID}}`) : json(401, '{}');
            if (req.url === '/500') return json(500, '{"v":1}');
            if (req.url === '/slow') { onSlowRequest(); setTimeout(() => json(200, '{}'), 3000).unref(); return; }
            json(200, JSON.stringify({ url: req.url, n: seen.length, extra: 'CANARY-unused', headers: req.headers }));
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
        [auth('/login', { method: 'POST' }), [extraction(['data', 'credentialValue'], 'token')]],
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

// ── Part 3: service, storage and IPC ─────────────────────────────

const select = (sql: string) => getTestDb().exec(sql)[0]?.values ?? [];
const dump = () => JSON.stringify(['flows', 'runs', 'run_steps'].map(table => select(`SELECT * FROM ${table}`)));
const saveFlow = (definition: any, name = 'Flow') => flows.updateFlow({ id: flows.createFlow(name).id, name, definition });
/** Run a flow and wait for its first pause. */
const runToPause = async (flowId: string) => {
    let done: Promise<any>;
    await new Promise<void>((resolve, reject) => {
        done = flows.runFlow(flowId, { mode: 'step' }, { onState: (s: any) => { if (s.state === 'paused') resolve(); } });
        done.catch(reject);
    });
    return { done: done! };
};

test('service: flows are created, listed, updated and deleted', () => {
    const flow = flows.createFlow('  First ');
    assert.deepEqual([flow.name, flow.definition], ['First', { version: 1, start: null, steps: [] }]);
    const definition = define(['i1', [extraction(['a', 0], 'x')]], ['i2']);
    flows.updateFlow({ id: flow.id, name: 'Renamed', definition });
    const [stored] = flows.getAllFlows();
    assert.deepEqual([stored.name, stored.definition, flows.getAllFlows().length], ['Renamed', definition, 1]);
    assert.throws(() => flows.createFlow(' '), /name/);
    assert.throws(() => flows.updateFlow({ id: 'none', name: 'x', definition }), /not found/);
});

test('service: invalid definitions are rejected and the stored flow stays', () => {
    const flow = saveFlow(define(['i1'], ['i2']));
    const rejects = (change: (d: any, s1: any, s2: any) => void, pattern: RegExp) => {
        const definition: any = define(['i1', [extraction(['a'], 'x')]], ['i2']);
        change(definition, definition.steps[1], definition.steps[0]);
        assert.throws(() => flows.updateFlow({ ...flow, definition }), pattern);
    };
    rejects((_d, _s1, s2) => { s2.next = 's1'; }, /cycle/);
    rejects((_d, s1) => { s1.next = 's1'; }, /cycle/);
    rejects((_d, s1) => { s1.next = null; }, /unreachable/);
    rejects(d => { d.start = null; }, /unreachable/);
    rejects(d => { d.start = 'nope'; }, /start/);
    rejects((_d, _s1, s2) => { s2.next = 'nope'; }, /unknown/);
    rejects((_d, _s1, s2) => { s2.id = 's1'; }, /Duplicate/);
    rejects(d => { d.version = 2; }, /version/);
    for (const name of ['1x', 'a b', '', '$guid', '{{x}}']) rejects((_d, s1) => { s1.extract[0].variable = name; }, /variable name/);
    rejects((_d, s1) => { s1.extract[0].source = 'cookie'; }, /source/);
    rejects((_d, s1) => { s1.extract[0].path = [{}]; }, /path/);
    rejects((_d, s1) => { s1.extract[0] = { ...s1.extract[0], source: 'header', path: [] }; }, /path/);
    assert.deepEqual(flows.getAllFlows()[0].definition, flow.definition);
});

test('service: a definition never stores extracted values', () => {
    const definition: any = define(['i1', [{ ...extraction(['a'], 'x'), value: 'CANARY-value' }]]);
    definition.steps[0].response = 'CANARY-response';
    saveFlow(definition);
    assert.ok(!dump().includes('CANARY'));
});

test('service: no login canary is stored while live events stay real', async () => {
    const flow = saveFlow(orderFlow());
    const events: any[] = [];
    const states: any[] = [];
    const result = await flows.runFlow(flow.id, { mode: 'all' }, { onStep: (e: any) => events.push(e), onState: (s: any) => states.push(s) });

    assert.equal(result.state, 'completed');
    assert.deepEqual(lines(), ORDER_LINES);
    assert.ok(!dump().includes('CANARY'), dump());
    const stored = runs.getRun(result.runId);
    assert.deepEqual(
        [stored.targetType, stored.targetId, stored.collectionId, stored.name, stored.healthy, stored.totalSteps],
        ['flow', flow.id, null, 'Flow', true, 4]);
    // "credentialValue" and "by" are not sensitive names: the value was found through its use in a credential
    assert.deepEqual(JSON.parse(stored.steps[0].response.body), { data: { credentialValue: '[REDACTED]' } });

    assert.ok(events.every(e => e.flowId === flow.id));
    assert.ok(events.some(e => e.result.extracted.some((x: any) => x.value === TOKEN)));
    assert.ok(result.steps[0].response.body.includes(TOKEN));
    assert.deepEqual(states, [{ flowId: flow.id, state: 'running' }, { flowId: flow.id, state: 'completed', runId: result.runId }]);
});

/** Run login > 500 > `last`, with the login value extracted into t. The flow stops at step 2. */
const runStoppedFlow = async (last: any, extract = {}, login: any = {}) => {
    const c = collection('C');
    const flow = saveFlow(define(
        [c('/login', { method: 'POST', ...login }), [{ ...extraction(['data', 'credentialValue'], 't'), ...extract }]],
        [c('/500')],
        [c('/last', last)],
    ));
    const result = await flows.runFlow(flow.id, { mode: 'all' });
    assert.deepEqual([result.state, ...states(result)], ['error', 'passed', 'failed', 'not-run']);
    return result;
};

test('service: a value that a step would use as a credential is redacted even if that step never ran', async () => {
    await runStoppedFlow(bearer('{{t}}'));
    assert.ok(!dump().includes('CANARY'), dump());
    const rowOf = (key: string, value: string) => [{ id: 'h', key, value, enabled: true }];
    for (const last of [
        { headers: rowOf('Authorization', 'Bearer {{t}}') },
        { url: `${base}/last?access_token={{t}}` },
        { body: { type: 'json', raw: '{"a": 1, "password": {{t}}}' } },
        { body: { type: 'x-www-form-urlencoded', urlencoded: rowOf('refresh_token', 'x-{{t}}') } },
    ]) {
        await runStoppedFlow(last);
        assert.ok(!dump().includes('CANARY'), JSON.stringify(last));
    }
});

test('service: a value marked secret is redacted although no sensitive field uses it', async () => {
    await runStoppedFlow({}, { secret: true });
    assert.ok(!dump().includes('CANARY'), dump());
    // A whole object is secret down to its values
    await runStoppedFlow({}, { secret: true, path: ['data'] });
    assert.ok(!dump().includes('CANARY'), dump());
    const [flow] = flows.getAllFlows();
    assert.equal(flow.definition.steps.find((s: any) => s.id === 's1').extract[0].secret, true);
    const order = saveFlow(define([collection('D')(`/orders/${ORDER_ID}`, { ...bearer(TOKEN) }), [{ ...extraction([], 'all'), secret: true }]]));
    const stored = runs.getRun((await flows.runFlow(order.id, { mode: 'all' })).runId);
    assert.deepEqual(JSON.parse(stored.steps[0].response.body), { id: '[REDACTED]' });
});

test('service: marking an extraction as secret while paused covers the value already read', async () => {
    const c = collection('C');
    const flow = saveFlow(define([c('/login', { method: 'POST' }), [extraction(['data', 'credentialValue'], 't')]], [c('/two')]));
    const { done } = await runToPause(flow.id);
    const edited = structuredClone(flow.definition);
    edited.steps.find((s: any) => s.id === 's1').extract[0].secret = true;
    flows.updateFlow({ ...flow, definition: edited });
    flows.controlFlow(flow.id, 'cancel');
    await done;
    assert.ok(!dump().includes('CANARY'), dump());
});

test('service: an extracted ID stays readable', async () => {
    const result = await flows.runFlow(saveFlow(orderFlow()).id, { mode: 'all' });
    const { steps } = runs.getRun(result.runId);
    assert.ok(steps[1].response.body.includes(`{"id":${ORDER_ID}}`));
    assert.equal(steps[2].url, `${base}/orders/${ORDER_ID}`);
    // also when a value is extracted but no credential and no mark makes it secret
    await runStoppedFlow({ url: `${base}/{{t}}` });
    assert.ok(dump().includes(TOKEN));
});

test('service: an extracted value is redacted when it is only part of a credential', async () => {
    const c = collection('C');
    const flow = saveFlow(define(
        [c('/one'), [extraction(['extra'], 'part')]],
        [c('/two', { headers: [{ id: 'h', key: 'X-Api-Key', value: 'prefix-{{part}}-suffix', enabled: true }] })],
    ));
    await flows.runFlow(flow.id, { mode: 'all' });
    assert.ok(!dump().includes('CANARY'), dump());
});

test('service: secret variables of every used collection and folder script changes are redacted', async () => {
    const secret = { secret: true };
    const a = collection('A', [variable('sa', 'CANARY-collection-a', secret)]);
    const b = collection('B', [variable('sb', 'CANARY-collection-b', secret), variable('sc', 'old', secret)],
        [`pm.collectionVariables.set('sc', ['CANARY', 'script'].join('-'))`]);
    const flow = saveFlow(define([a('/a/{{sa}}')], [b('/b/{{sb}}/{{sc}}')]));
    const result = await flows.runFlow(flow.id, { mode: 'all' });
    assert.ok(lines()[1].endsWith('/CANARY-script'));
    assert.equal(runs.getRun(result.runId).totalSteps, 2);
    const stored = select('SELECT url, response_json FROM run_steps').flat().join();
    assert.ok(!/CANARY-(collection|script)/.test(stored), stored);
});

test('service: flow variables do not change the environment, collections or globals', async () => {
    const env = environments.createEnvironment('e');
    environments.updateEnvironment({ ...env, variables: [variable('token', 'env')] });
    environments.setGlobalVariables([variable('token', 'global')]);
    const c = collection('C', [variable('token', 'col')]);
    const snapshot = () => JSON.stringify([environments.getAllEnvironments(), environments.getGlobalVariables(), collections.getAllCollections()]);
    const testScript = `pm.environment.set('token', 'new'); pm.globals.set('token', 'new'); pm.collectionVariables.set('token', 'new')`;
    const flow = saveFlow(define([c('/one', { testScript }), [extraction(['n'], 'token')]], [c('/{{token}}')]));
    const before = snapshot();
    const result = await flows.runFlow(flow.id, { mode: 'all', environmentId: env.id });
    assert.equal(result.state, 'completed');
    assert.equal(lines()[1], 'GET /1');
    assert.equal(snapshot(), before);
    assert.equal(runs.getLastHealthyRun('flow', flow.id, env.id).id, result.runId);
});

test('service: failed and cancelled runs are saved as not healthy', async () => {
    const c = collection('C');
    const failing = saveFlow(define([c('/500')], [c('/two')]));
    const failed = runs.getRun((await flows.runFlow(failing.id, { mode: 'all' })).runId);
    assert.deepEqual([failed.state, failed.healthy, failed.totalSteps, failed.failedSteps], ['error', false, 1, 1]);

    const flow = saveFlow(define([c('/one')], [c('/slow')], [c('/three')]));
    const paused = await runToPause(flow.id);
    flows.controlFlow(flow.id, 'cancel');
    const whilePaused = runs.getRun((await paused.done).runId);
    assert.deepEqual([whilePaused.state, whilePaused.healthy, whilePaused.totalSteps], ['cancelled', false, 1]);

    onSlowRequest = () => flows.controlFlow(flow.id, 'cancel');
    const duringRequest = runs.getRun((await flows.runFlow(flow.id, { mode: 'all' })).runId);
    assert.deepEqual([duringRequest.state, duringRequest.healthy, duringRequest.totalSteps], ['cancelled', false, 2]);
});

test('service: stored steps keep their flow step ID when one request is used twice and the steps are reordered', async () => {
    const c = collection('C');
    const same = c('/same');
    const flow = saveFlow(define([same], [c('/other')], [same]));
    const storedSteps = async () => runs.getRun((await flows.runFlow(flow.id, { mode: 'all' })).runId)
        .steps.map((s: any) => [s.stepId, s.itemName]);
    assert.deepEqual(await storedSteps(), [['s1', '/same'], ['s2', '/other'], ['s3', '/same']]);

    flows.updateFlow({ ...flow, definition: ui.moveStep(flow.definition, 's3', 0) });
    assert.deepEqual(await storedSteps(), [['s3', '/same'], ['s1', '/same'], ['s2', '/other']]);
});

test('service: one active run per flow, with steps locked and extractions editable', async () => {
    const c = collection('C');
    const flow = saveFlow(define([c('/one')], [c('/{{late}}')]));
    const { done } = await runToPause(flow.id);
    await assert.rejects(flows.runFlow(flow.id, { mode: 'all' }), /already running/);

    const reordered = structuredClone(flow.definition);
    Object.assign(reordered, { start: 's2' });
    reordered.steps.find((s: any) => s.id === 's2').next = 's1';
    reordered.steps.find((s: any) => s.id === 's1').next = null;
    assert.throws(() => flows.updateFlow({ ...flow, definition: reordered }), /while the flow is running/);

    const edited = structuredClone(flow.definition);
    edited.steps.find((s: any) => s.id === 's1').extract = [extraction(['n'], 'late')];
    flows.updateFlow({ ...flow, definition: edited });
    flows.controlFlow(flow.id, 'next');
    assert.equal((await done).state, 'completed');
    assert.deepEqual(lines(), ['GET /one', 'GET /1']);
    assert.equal((await flows.runFlow(flow.id, { mode: 'all' })).state, 'completed');
});

test('service: deleting a flow deletes its runs, also while it is running', async () => {
    const c = collection('C');
    const kept = saveFlow(define([c('/one')]), 'kept');
    await flows.runFlow(kept.id, { mode: 'all' });
    const flow = saveFlow(define([c('/one')], [c('/two')]));
    await flows.runFlow(flow.id, { mode: 'all' });
    const { done } = await runToPause(flow.id);
    await flows.deleteFlow(flow.id);
    assert.equal((await done).state, 'cancelled');
    assert.deepEqual(flows.getAllFlows().map((f: any) => f.name), ['kept']);
    assert.deepEqual(select('SELECT target_id FROM runs'), [[kept.id]]);
    assert.equal(select('SELECT COUNT(*) FROM run_steps')[0][0], 1);
});

test('service: a missing request rejects the run and the flow can run again later', async () => {
    const flow = saveFlow(define(['gone']));
    for (let i = 0; i < 2; i++) await assert.rejects(flows.runFlow(flow.id, { mode: 'all' }), /Step 1/);
    assert.deepEqual(select('SELECT id FROM runs'), []);
});

test('service: a failed save still resolves the run without runId', async t => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (...args: any[]) => { logged.push(args.join(' ')); });
    const flow = saveFlow(define([collection('C')('/one')]));
    const db: any = getTestDb();
    const original = db.run;
    db.run = function (sql: string, ...args: any[]) {
        if (/INSERT INTO run_steps/.test(sql)) throw new Error('disk full');
        return original.call(this, sql, ...args);
    };
    const result = await flows.runFlow(flow.id, { mode: 'all' });
    assert.deepEqual([result.state, 'runId' in result, logged.length], ['completed', false, 1]);
});

test('ipc: flow channels work end to end', async () => {
    registerFlowHandlers();
    const invoke = (channel: string, ...args: any[]) => ipcHandlers[IPC_CHANNELS[channel]]({}, ...args);
    const flow = await invoke('FLOWS_CREATE', 'Via IPC');
    await invoke('FLOWS_UPDATE', { ...flow, definition: define([collection('C')('/one')]) });
    assert.equal((await invoke('FLOWS_RUN', flow.id, { mode: 'all' })).state, 'completed');
    await invoke('FLOWS_CONTROL', flow.id, 'cancel'); // no active run: nothing happens
    await invoke('FLOWS_DELETE', flow.id);
    assert.deepEqual(await invoke('FLOWS_GET_ALL'), []);
});

// ── Part 4: UI logic ─────────────────────────────────────────────

test('ui: steps are added, moved and removed through their links', () => {
    const ids = (d: any) => ui.orderedSteps(d).map((s: any) => s.id);
    const definition = define(['i1'], ['i2'], ['i3']);
    assert.deepEqual(ids(definition), ['s1', 's2', 's3']);
    assert.deepEqual(ids(ui.moveStep(definition, 's3', 0)), ['s3', 's1', 's2']);
    assert.deepEqual(ids(ui.moveStep(definition, 's1', 99)), ['s2', 's3', 's1']);
    assert.deepEqual(ids(ui.removeStep(definition, 's2')), ['s1', 's3']);
    const added = ui.addStep(ui.addStep({ version: 1, start: null, steps: [] }, 'i1'), 'i1');
    assert.equal(new Set(ids(added)).size, 2);
    // Every result is a definition the service accepts
    for (const d of [ui.moveStep(definition, 's3', 0), ui.removeStep(definition, 's1'), added]) saveFlow(d);
    assert.deepEqual(ui.removeStep(define(['i1']), 's1'), { version: 1, start: null, steps: [] });
});

test('ui: suggested variable names come from the last key and are valid', () => {
    for (const [path, name] of [
        [['data', 'id'], 'id'], [['items', 0], 'items'], [['a', 0, 'order id'], 'order_id'], [['1st'], '_1st'], [[0], 'value'], [['$x'], '_x'], [['X-Order'], 'X-Order'],
    ] as const) assert.equal(ui.suggestVariableName(path), name);
});

test('ui: used variables come from active fields only', () => {
    const used = ui.usedVariables(request({
        url: '{{base}}/{{$guid}}/{{id}}', preRequestScript: '{{script}}',
        headers: [{ id: '1', key: 'A', value: '{{on}}', enabled: true }, { id: '2', key: 'B', value: '{{off}}', enabled: false }],
        auth: { type: 'bearer', bearer: { token: '{{tok}}' }, basic: { username: '{{stale}}', password: '' } },
        body: { type: 'json', raw: '{"a":{{raw}}}', formData: [{ id: '3', key: 'x', value: '{{form}}', enabled: true }] },
    }));
    assert.deepEqual([...used].sort(), ['base', 'id', 'on', 'raw', 'tok']);
});

test('ui: secret extractions are found by mark, key and use as a credential', () => {
    const secret = (e: any, requests: any[] = []) => ui.isSecretExtraction(e, requests);
    assert.equal(secret(extraction(['order', 'id'], 'orderId')), false);
    assert.equal(secret({ ...extraction(['x']), secret: true }), true);
    assert.equal(secret(extraction(['data', 'access_token', 0])), true);
    assert.equal(secret(extraction(['Set-Cookie'], 'v', 'header')), true);
    assert.equal(secret(extraction(['x'], 't'), [request(bearer('{{t}}'))]), true);
    assert.equal(secret(extraction(['x'], 't'), [request({ url: '{{t}}' })]), false);
});

test('ui: large integers are shown with every digit', () => {
    assert.equal(String(ui.parseForDisplay(`{"id":${ORDER_ID}}`).value.id), ORDER_ID);
    assert.equal(ui.parseForDisplay('<html>').isJson, false);
});

test('ui: the step that Next sends is the first one without a result', () => {
    const definition = define(['i1'], ['i2']);
    assert.equal(ui.nextStep(definition, {}).id, 's1');
    assert.equal(ui.nextStep(definition, { s1: { state: 'passed' } }).id, 's2');
    assert.equal(ui.nextStep(definition, { s1: { state: 'passed' }, s2: { state: 'passed' } }), undefined);
});

test('ui: the environment of a flow defaults to the active one and never changes it', async t => {
    const runWith: any[] = [];
    const global = globalThis as any;
    const previous = global.window;
    global.window = { api: { runFlow: async (flowId: string, options: any) => { runWith.push([flowId, options.environmentId]); return { flowId, state: 'completed', steps: [] }; } } };
    t.after(() => { global.window = previous; });
    useEnvironmentStore.setState({ environments: [{ id: 'dev' }, { id: 'staging' }], activeEnvironmentId: 'dev' });
    const flow = useFlowStore.getState();
    const active = () => useEnvironmentStore.getState().activeEnvironmentId;

    await flow.runFlow('f1', 'all');
    flow.setEnvironment('f1', 'staging');
    assert.equal(active(), 'dev');
    await flow.runFlow('f1', 'all');
    await flow.runFlow('f2', 'all');
    flow.setEnvironment('f1', null);
    await flow.runFlow('f1', 'all');
    assert.deepEqual(runWith, [['f1', 'dev'], ['f1', 'staging'], ['f2', 'dev'], ['f1', undefined]]);
    assert.equal(active(), 'dev');

    // A deleted choice falls back to the active environment
    flow.setEnvironment('f1', 'staging');
    useEnvironmentStore.setState({ environments: [{ id: 'dev' }] });
    assert.equal(environmentOf('f1', useFlowStore.getState(), useEnvironmentStore.getState()), 'dev');
});

// ── Opening requests from a flow ──

const savedItem = (id: string, request: any = {}, collectionId = 'c1') => ({
    id, collectionId, name: `Item ${id}`, type: 'request',
    request: { id: `req-${id}`, method: 'GET', url: `http://saved/${id}`, params: [], headers: [], body: { type: 'none' }, auth: { type: 'none' }, ...request },
});
const activeTab = () => useTabStore.getState().tabs.find((tab: any) => tab.id === useTabStore.getState().activeTabId);
const openPausedFlow = () => {
    const runs = { f1: { state: 'paused', results: { s1: { stepId: 's1', state: 'passed' } } } };
    useFlowStore.setState({ flows: [{ id: 'f1', name: 'Flow' }], openFlowId: 'f1', runs });
    return runs;
};

test('ui: opening a request closes the flow panel and keeps the paused run', () => {
    const runs = openPausedFlow();
    const item = savedItem('a');
    useFlowStore.getState().openRequest(item.request, item.name, item.collectionId, item.id);
    assert.equal(useFlowStore.getState().openFlowId, null);
    assert.deepEqual(useFlowStore.getState().runs, runs);
    assert.equal(activeTab().request.url, 'http://saved/a');
    assert.deepEqual(activeTab().savedToCollection, { collectionId: 'c1', itemId: 'a' });
});

test('ui: opening a request leaves an open runner panel alone', () => {
    useFlowStore.setState({ openFlowId: null });
    useRunnerStore.setState({ isOpen: true });
    useFlowStore.getState().openRequest(savedItem('b').request);
    assert.equal(useRunnerStore.getState().isOpen, true);
    useRunnerStore.setState({ isOpen: false });
});

test('ui: editing the request of a step returns to its tab with unsaved changes', () => {
    openPausedFlow();
    const item = savedItem('c');
    useFlowStore.getState().editRequest(item);
    const { id } = activeTab();
    useTabStore.getState().updateUrl('http://unsaved/c');
    useTabStore.getState().addTab();

    useFlowStore.setState({ openFlowId: 'f1' });
    useFlowStore.getState().editRequest(item);
    assert.equal(useFlowStore.getState().openFlowId, null);
    assert.equal(activeTab().id, id);
    assert.equal(activeTab().request.url, 'http://unsaved/c');
});

test('ui: editing a request never links a tab that holds other content', () => {
    // A history entry has the request ID of the saved request, but its secrets are redacted
    const item = savedItem('d');
    useTabStore.getState().loadRequest({ ...item.request, url: 'http://history/[REDACTED]' });
    const historyTab = activeTab();
    useFlowStore.getState().editRequest(item);
    assert.equal(activeTab().request.url, 'http://saved/d');
    assert.deepEqual(activeTab().savedToCollection, { collectionId: 'c1', itemId: 'd' });
    assert.equal(useTabStore.getState().tabs.find((tab: any) => tab.id === historyTab.id).savedToCollection, undefined);

    // Requests in a duplicated collection share the request ID of the original
    const copy = savedItem('d-copy', { id: item.request.id }, 'c2');
    useFlowStore.getState().editRequest(copy);
    assert.equal(activeTab().request.url, 'http://saved/d-copy');
    assert.deepEqual(activeTab().savedToCollection, { collectionId: 'c2', itemId: 'd-copy' });
});
