import './../features/support/db-mock';
import { initTestDb, getTestDb, ipcHandlers } from '../features/support/db-mock';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

// Loaded with require so the mock above applies (ES imports are hoisted)
const { compareStep } = require('../src/main/utils/response-diff');
const { RequestExecutor } = require('../src/main/runtime/request-executor');
const collections = require('../src/main/services/collection-service');
const environments = require('../src/main/services/environment-service');
const runs = require('../src/main/services/run-service');
const flows = require('../src/main/services/flow-service');
const { registerFlowHandlers } = require('../src/main/ipc/flow.ipc');
const { IPC_CHANNELS } = require('@everest/core');
const { moveStep, addStep } = require('../src/renderer/components/flows/flow-utils');

// ── Part 1: comparison ───────────────────────────────────────────

const stored = (body: any, { status = 200, contentType = 'application/json', bodyOmitted = false } = {}) => ({
    bodyOmitted,
    response: {
        status, statusText: '', headers: {}, size: 0, time: 0, contentType,
        body: typeof body === 'string' ? body : JSON.stringify(body),
    },
});
const compare = (old: any, current: any, ignore?: any) => compareStep(stored(old), stored(current), ignore);
/** Changes as "level kind path", with [] for any array element. */
const summary = ({ changes }: any): string[] => changes.map((c: any) =>
    [c.level, c.kind, c.path.map((p: any) => p ?? '[]').join('.')].join(' ').trim());
const diff = (old: any, current: any) => summary(compare(old, current));

test('diff: equal bodies have no changes, whatever their formatting and key order', () => {
    const result = compareStep(stored('{"a":1,"b":[1,2]}'), stored('{ "b": [1, 2], "a": 1.0 }'));
    assert.deepEqual(result, { status: 'same', changes: [], omitted: 0, ignored: 0 });
});

test('diff: a changed JSON type is one structure change with both values', () => {
    const result = compare({ user: { id: 42 } }, { user: { id: '42' } });
    assert.equal(result.status, 'changed');
    assert.deepEqual(result.changes, [{ level: 'structure', kind: 'type', path: ['user', 'id'], before: '42', after: '"42"' }]);
    assert.deepEqual(diff({ a: {} }, { a: [] }), ['structure type a']);
    assert.deepEqual(diff({ a: 1 }, [1]), ['structure type']);
});

test('diff: a renamed key is one removal and one addition', () => {
    const result = compare({ name: 'x', n: 1 }, { fullName: 'x', n: 1 });
    assert.deepEqual(summary(result), ['structure removed name', 'structure added fullName']);
    assert.deepEqual([result.changes[0].before, result.changes[0].after, result.changes[1].before, result.changes[1].after],
        ['"x"', undefined, undefined, '"x"']);
});

test('diff: a change in every element of a list is reported once', () => {
    const list = (key: string) => ({ users: Array.from({ length: 100 }, (_, i) => ({ id: i, [key]: `n${i}` })) });
    assert.deepEqual(diff(list('name'), list('fullName')), ['structure removed users.[].name', 'structure added users.[].fullName']);
});

test('diff: null to or from another type is a value change', () => {
    assert.deepEqual(diff({ a: null, b: 'x', c: null }, { a: 'x', b: null, c: { d: 1 } }), ['value value a', 'value value b', 'value value c']);
    const { changes, status } = compare({ a: null }, { a: 'x' });
    assert.deepEqual([status, changes[0].before, changes[0].after], ['same', 'null', '"x"']);
});

test('diff: scalar and length changes are values and leave the step the same', () => {
    const result = compare({ a: 1, b: true, c: 'x', l: [1] }, { a: 2, b: false, c: 'y', l: [1, 2] });
    assert.deepEqual(summary(result), ['value value a', 'value value b', 'value value c', 'value length l']);
    assert.deepEqual([result.status, result.changes[3].before, result.changes[3].after], ['same', '1', '2']);
});

test('diff: large integers are compared and shown by their digits', () => {
    const { changes } = compare('{"total":9007199254740993}', '{"total":9007199254740992}');
    assert.deepEqual(changes, [{ level: 'value', kind: 'value', path: ['total'], before: '9007199254740993', after: '9007199254740992' }]);
    assert.deepEqual(diff('{"total":9007199254740993}', '{"total":9007199254740993}'), []);
    assert.deepEqual(diff('{"total":1}', '{"total":9007199254740993}'), ['value value total']);
    const added = compare('{}', '{"o":{"total":9007199254740993}}').changes[0];
    assert.equal(added.after, '{"total":9007199254740993}');
});

test('diff: normal differences between runs are expected', () => {
    const levelOf = (key: string, old: any, current: any) => compare({ [key]: old }, { [key]: current }).changes[0].level;
    for (const key of ['id', 'uuid', 'timestamp', 'date', 'time', 'nonce', 'etag', 'cursor',
        'userId', 'user_id', 'createdAt', 'created_at', 'dueDate', 'due_date', 'startTime', 'start_time']) {
        assert.equal(levelOf(key, 1, 2), 'expected', key);
    }
    for (const key of ['paid', 'format', 'valid', 'update', 'runtime', 'flat', 'ids', 'total']) {
        assert.equal(levelOf(key, 1, 2), 'value', key);
    }
    assert.equal(levelOf('ref', randomUUID(), randomUUID()), 'expected');
    assert.equal(levelOf('ref', randomUUID(), 'x'), 'value');
    assert.equal(levelOf('when', '2026-01-02', '2026-01-03'), 'expected');
    assert.equal(levelOf('when', '2026-01-02T10:00:00Z', '2026-01-03T10:00:00.123+02:00'), 'expected');
    assert.equal(levelOf('when', '2026-01-02', '2026-99-99'), 'value');
    assert.equal(levelOf('when', '2026-01-02', 'soon'), 'value');
    assert.equal(levelOf('deletedAt', null, '2026-01-02'), 'expected');
    assert.equal(levelOf('id', 1, '1'), 'structure');
});

test('diff: arrays compare the merged shape of their elements', () => {
    // An optional key and mixed types that both sides share are not changes
    assert.deepEqual(diff([{ a: 1 }, { a: 2, b: 1 }], [{ a: 3, b: 2 }, { a: 4 }]), []);
    assert.deepEqual(diff([1, 'x'], ['y', 'z']), []);
    assert.deepEqual(diff([{ a: 1 }], [{ a: null }]), []);
    assert.deepEqual(diff([null], [{ a: 1 }]), []);
    assert.deepEqual(diff([1, 2], ['1', '2']), ['structure type []']);
    assert.deepEqual(diff([{ a: 1 }], [{ a: 'x' }, { a: null }]), ['structure type [].a', 'value length']);
    assert.deepEqual(diff([{ t: [{ k: 1 }] }, { t: [] }], [{ t: [] }, { t: [{ z: 1 }, { z: 1 }] }]), ['structure removed [].t.[].k', 'structure added [].t.[].z']);
});

test('diff: an empty array reports only its length', () => {
    assert.deepEqual(diff({ l: [] }, { l: [{ a: 1 }] }), ['value length l']);
    assert.deepEqual(diff({ l: [{ a: 1 }] }, { l: [] }), ['value length l']);
    assert.deepEqual(diff([{ l: [] }], [{ l: [{ a: 1 }] }]), []);
});

test('diff: object keys that are UUIDs are compared like array elements', () => {
    const byId = (count: number, user: any) => ({ users: Object.fromEntries(Array.from({ length: count }, () => [randomUUID(), user])) });
    assert.deepEqual(diff(byId(2, { name: 'a' }), byId(2, { name: 'b' })), []);
    assert.deepEqual(diff(byId(1, { name: 'a' }), byId(3, { name: 'b' })), ['value length users']);
    assert.deepEqual(diff(byId(0, {}), byId(2, { name: 'b' })), ['value length users']);
    assert.deepEqual(diff(byId(9, { name: 'a' }), byId(9, { fullName: 'a' })), ['structure removed users.[].name', 'structure added users.[].fullName']);
    assert.deepEqual(diff([byId(1, 1)], [byId(2, '1')]), ['structure type [].users.[]']);
    // Other keys of the same object are still compared by name
    assert.deepEqual(diff({ [randomUUID()]: 1, total: 1 }, { [randomUUID()]: 1, total: '1' }), ['structure type total']);
    assert.equal(compare(byId(1, { name: 'a' }), byId(1, {}), [['users', null, 'name']]).status, 'same');
});

test('diff: redacted values are skipped, but their keys still count', () => {
    assert.deepEqual(diff({ token: '[REDACTED]', by: 'x [REDACTED]', n: '[REDACTED]' }, { token: 'new', by: 'y', n: 5 }), []);
    assert.deepEqual(diff([{ t: '[REDACTED]' }], [{ t: 1 }]), []);
    assert.deepEqual(diff({ token: '[REDACTED]' }, { pin: '[REDACTED]' }), ['structure removed token', 'structure added pin']);
    assert.deepEqual(diff('hi [REDACTED]', 'hello'), []);
});

test('diff: a status change reports status and content type, not the error body', () => {
    const result = compareStep(stored({ user: 1 }), stored({ error: 'x' }, { status: 500, contentType: 'application/problem+json' }));
    assert.deepEqual(result.changes, [
        { level: 'structure', kind: 'status', path: [], before: '200', after: '500' },
        { level: 'structure', kind: 'content-type', path: [], before: 'application/json', after: 'application/problem+json' },
    ]);
    assert.equal(result.status, 'changed');
});

test('diff: content type parameters and letter case are ignored', () => {
    const type = (contentType: string) => stored({}, { contentType });
    assert.deepEqual(summary(compareStep(type('application/json'), type('Application/JSON; charset=utf-8'))), []);
    assert.deepEqual(summary(compareStep(type('application/json'), type('text/html'))), ['structure content-type']);
});

test('diff: text is compared as text, and JSON that stops being JSON is a type change', () => {
    const text = (body: string) => stored(body, { contentType: 'text/plain' });
    assert.deepEqual(compareStep(text('a'), text('b')).changes, [{ level: 'value', kind: 'text', path: [], before: 'a', after: 'b' }]);
    assert.deepEqual(summary(compareStep(text('123'), text('abc'))), ['value text']);
    assert.deepEqual(diff({ a: 1 }, 'oops'), ['structure type']);
});

test('diff: values are cut to 200 characters and still show the difference', () => {
    const long = 'x'.repeat(5000);
    const { changes } = compare({ a: `${long}1`, b: 0 }, { a: `${long}2`, b: 0, c: long });
    for (const c of changes) for (const v of [c.before, c.after]) assert.ok(!v || v.length <= 200, `${v?.length}`);
    const value = changes.find((c: any) => c.kind === 'value');
    assert.notEqual(value.before, value.after);
});

test('diff: changes are sorted by level and capped at 200', () => {
    const body = (n: number, extra: any) => ({ id: n, ...Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, n])), ...extra });
    const result = compare(body(1, {}), body(2, { z: 1 }));
    assert.deepEqual([result.changes.length, result.omitted, result.changes[0].kind, result.status], [200, 52, 'added', 'changed']);
    assert.deepEqual(diff({ id: 1, v: 1 }, { id: 2, v: 2, z: 1 }), ['structure added z', 'value value v', 'expected value id']);
});

test('diff: an ignored path covers everything below it and nothing beside it', () => {
    const old = { data: { users: [{ name: 'a' }], usersTotal: 1 } };
    const current = { data: { users: [{ fullName: 'a' }, {}], usersTotal: '1' } };
    const result = compare(old, current, [['data', 'users']]);
    assert.deepEqual(summary(result), ['structure type data.usersTotal']);
    assert.equal(result.ignored, 3);
    const nested = compare(old, current, [['data', 'users', null, 'name'], ['data', 'usersTotal']]);
    assert.deepEqual(summary(nested), ['structure added data.users.[].fullName', 'value length data.users']);
    assert.equal(compare(old, current, [['data']]).status, 'same');
    // "null" is a key, null is any element
    assert.equal(compare([1], ['1'], [['null']]).status, 'changed');
});

test('diff: ignoring the whole body does not hide a status change', () => {
    const result = compareStep(stored({}), stored({}, { status: 500 }), [[]]);
    assert.deepEqual([result.status, result.ignored], ['changed', 0]);
    assert.deepEqual(compare({ a: 1 }, { b: 1 }, [[]]), { status: 'same', changes: [], omitted: 0, ignored: 2 });
});

test('diff: steps that cannot be compared say why', () => {
    const reason = (old: any, current: any) => { const { status, reason: why } = compareStep(old, current); return [status, why]; };
    assert.deepEqual(reason(stored({}), undefined), ['not-compared', 'not-run']);
    assert.deepEqual(reason(undefined, stored({})), ['new', undefined]);
    assert.deepEqual(reason(stored({}), { response: null, bodyOmitted: false }), ['not-compared', 'no-response']);
    assert.deepEqual(reason(stored('', { bodyOmitted: true }), stored({})), ['not-compared', 'body-omitted']);
    assert.deepEqual(reason(stored({}), stored('', { bodyOmitted: true })), ['not-compared', 'body-omitted']);
    // The body is not needed to see that the status changed
    assert.deepEqual(reason(stored({}), stored('', { bodyOmitted: true, status: 500 })), ['changed', undefined]);
});

test('diff: very deep and very wide bodies neither throw nor hang', () => {
    const deep = (inner: string) => '['.repeat(200_000) + inner + ']'.repeat(200_000);
    assert.equal(compare(deep('1'), deep('"x"')).reason, 'too-deep');
    const wide = (prefix: string) => Array.from({ length: 30_000 }, (_, i) => ({ [`${prefix}${i}`]: 1 }));
    const started = Date.now();
    assert.equal(compare(wide('a'), wide('b')).omitted, 60_000 - 200);
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(diff('{"__proto__":1}', '{"__proto__":"x"}'), ['structure type __proto__']);
});

// ── Part 2: baselines ────────────────────────────────────────────

let server: http.Server;
let base = '';
/** Replies by path */
let replies: Record<string, (req: http.IncomingMessage) => { status?: number; body: any; headers?: any }> = {};
let onRequest = () => {};
const TOKEN = 'CANARY-baseline-token';

before(async () => {
    server = http.createServer((req, res) => {
        req.resume();
        onRequest();
        const { status = 200, body, headers } = replies[req.url!]?.(req) ?? { body: {} };
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { RequestExecutor.destroyAgents(); server.closeAllConnections(); server.close(); });
beforeEach(async () => { await initTestDb(); replies = {}; onRequest = () => {}; });

const addRequest = (path: string, overrides: any = {}): string => {
    const col = collections.createCollection('C');
    const request = { id: 'r', method: 'GET', url: base + path, params: [], headers: [], body: { type: 'none' }, auth: { type: 'none' }, ...overrides };
    return collections.addCollectionItem(col.id, null, { name: path, type: 'request', parentId: null, request }).id;
};
/** Save a flow with steps s1, s2... */
const saveFlow = (...steps: [string, any[]?][]) => flows.updateFlow({
    id: flows.createFlow('Flow').id, name: 'Flow',
    definition: {
        version: 1, start: 's1',
        steps: steps.map(([itemId, extract = []], i) => ({ id: `s${i + 1}`, itemId, next: i + 1 < steps.length ? `s${i + 2}` : null, extract })),
    },
});
const run = (flow: any, environmentId?: string) => flows.runFlow(flow.id, { mode: 'all', environmentId });
const compareRun = (flow: any, { runId }: any) => flows.compareWithBaseline(flow.id, runId);
/** Run the flow and compare: [comparison state, step statuses] */
const check = async (flow: any, environmentId?: string) => {
    const comparison = compareRun(flow, await run(flow, environmentId));
    return [comparison.state, ...comparison.steps.map((s: any) => s.status)];
};
const baselines = () => getTestDb().exec('SELECT flow_id, environment_id, run_id FROM flow_baselines ORDER BY environment_id')[0]?.values ?? [];

test('baseline: normal differences never raise an alert in 20 runs', async () => {
    let n = 0;
    replies['/orders'] = () => ({
        body: {
            id: ++n, requestId: randomUUID(), createdAt: new Date(1.7e12 + n * 1e6).toISOString(), ref: randomUUID(),
            items: Array.from({ length: (n * 3) % 5 + 1 }, (_, i) => ({ id: n * 10 + i, uuid: randomUUID(), at: Date.now() + i, tags: i % 2 ? [] : ['x'] })),
        },
    });
    const flow = saveFlow([addRequest('/orders')], [addRequest('/orders')]);
    assert.deepEqual(await check(flow), ['is-baseline']);
    for (let i = 0; i < 20; i++) assert.deepEqual(await check(flow), ['compared', 'same', 'same'], `run ${i}`);
});

test('baseline: a change stays visible in later healthy runs until it is accepted', async () => {
    let id: unknown = 42;
    replies['/user'] = () => ({ body: { user: { id } } });
    const flow = saveFlow([addRequest('/user')]);
    const first = await run(flow);
    id = '42';
    let last: any;
    for (let i = 0; i < 4; i++) {
        last = await run(flow);
        const comparison = compareRun(flow, last);
        assert.deepEqual([last.state, runs.getRun(last.runId).healthy, comparison.baseline.runId, comparison.canAccept], ['completed', true, first.runId, true]);
        assert.deepEqual(summary(comparison.steps[0]), ['structure type user.id']);
    }
    assert.deepEqual(flows.acceptBaseline(flow.id, last.runId), { accepted: true });
    const accepted = compareRun(flow, last);
    assert.deepEqual([accepted.state, accepted.canAccept], ['is-baseline', false]);
    assert.deepEqual(await check(flow), ['compared', 'same']);
});

test('baseline: only a saved healthy run of the same flow can be accepted', async () => {
    let status = 200;
    replies['/a'] = () => ({ status, body: {} });
    const flow = saveFlow([addRequest('/a')]);
    const other = saveFlow([addRequest('/b')]);
    const first = await run(flow);
    const foreign = await run(other);
    status = 500;
    const failed = await run(flow);
    status = 200;
    onRequest = () => flows.controlFlow(flow.id, 'cancel');
    const cancelled = await run(flow);

    assert.deepEqual([failed.state, cancelled.state], ['error', 'cancelled']);
    assert.deepEqual(flows.acceptBaseline(flow.id, failed.runId), { accepted: false, reason: 'not-healthy' });
    assert.deepEqual(flows.acceptBaseline(flow.id, cancelled.runId), { accepted: false, reason: 'not-healthy' });
    assert.deepEqual(flows.acceptBaseline(flow.id, foreign.runId), { accepted: false, reason: 'other-flow' });
    assert.deepEqual(flows.acceptBaseline(flow.id, 'gone'), { accepted: false, reason: 'run-not-saved' });
    assert.deepEqual(flows.acceptBaseline(flow.id, undefined), { accepted: false, reason: 'run-not-saved' });
    assert.equal(compareRun(flow, first).state, 'is-baseline');
    assert.equal(compareRun(flow, failed).canAccept, false);
});

test('baseline: an unhealthy run never becomes the baseline', async () => {
    replies['/a'] = () => ({ status: 500, body: {} });
    const flow = saveFlow([addRequest('/a')]);
    const comparison = compareRun(flow, await run(flow));
    assert.deepEqual(comparison, { state: 'no-baseline', canAccept: false, steps: [] });
    replies['/a'] = () => ({ body: {} });
    assert.deepEqual(await check(flow), ['is-baseline']);
});

test('baseline: a status change is reported without the error body', async () => {
    let failing = false;
    replies['/a'] = () => (failing ? { status: 500, body: { error: 'x' } } : { body: { user: 1 } });
    const flow = saveFlow([addRequest('/a')], [addRequest('/b')]);
    await run(flow);
    failing = true;
    const { steps } = compareRun(flow, await run(flow));
    assert.deepEqual(summary(steps[0]), ['structure status']);
    assert.deepEqual([steps[1].status, steps[1].reason], ['not-compared', 'not-run']);
});

test('baseline: it survives 60 later runs, and retention still applies to the others', async () => {
    const flow = saveFlow([addRequest('/a')]);
    const first = await run(flow);
    let last: any;
    for (let i = 0; i < 60; i++) last = await run(flow);
    assert.ok(runs.getRun(first.runId));
    assert.equal(runs.listRuns('flow', flow.id, 100).length, 51);
    assert.equal(compareRun(flow, last).state, 'compared');
});

test('baseline: environments keep separate baselines, and none is its own group', async () => {
    let body: any = { v: 1 };
    replies['/a'] = () => ({ body });
    const flow = saveFlow([addRequest('/a')]);
    const [one, two] = [environments.createEnvironment('one').id, environments.createEnvironment('two').id];
    const none = await run(flow);
    const first = await run(flow, one);
    body = { v: 'x' };
    assert.deepEqual(await check(flow, two), ['is-baseline']);
    const changed = await run(flow, one);
    assert.equal(compareRun(flow, changed).steps[0].status, 'changed');
    flows.acceptBaseline(flow.id, changed.runId);
    assert.deepEqual(await check(flow, one), ['compared', 'same']);
    assert.deepEqual(await check(flow), ['compared', 'changed']);
    assert.equal(compareRun(flow, none).state, 'is-baseline');
    assert.equal(compareRun(flow, first).state, 'compared');
    assert.equal(baselines().length, 3);
});

test('baseline: steps match by ID after reordering, and an added step is new', async () => {
    replies['/a'] = () => ({ body: { a: 1 } });
    replies['/b'] = () => ({ body: { b: 1 } });
    let flow = saveFlow([addRequest('/a')], [addRequest('/b')]);
    await run(flow);
    flow = flows.updateFlow({ ...flow, definition: moveStep(flow.definition, 's2', 0) });
    const reordered = compareRun(flow, await run(flow));
    assert.deepEqual(reordered.steps.map((s: any) => [s.stepId, s.status]), [['s2', 'same'], ['s1', 'same']]);
    flow = flows.updateFlow({ ...flow, definition: addStep(flow.definition, addRequest('/c')) });
    assert.deepEqual(await check(flow), ['compared', 'same', 'same', 'new']);
});

test('baseline: ignored paths are validated, stored and applied to an existing run', async () => {
    let body: any = { data: { users: [{ a: 1 }], usersTotal: 1 } };
    replies['/a'] = () => ({ body });
    const flow = saveFlow([addRequest('/a')]);
    await run(flow);
    body = { data: { users: [{ b: 1 }], usersTotal: 1 } };
    const result = await run(flow);
    const withIgnore = (ignore: any) => flows.updateFlow({
        ...flow, definition: { ...flow.definition, steps: [{ ...flow.definition.steps[0], ignore }] },
    });
    assert.equal(compareRun(flow, result).steps[0].status, 'changed');
    assert.deepEqual(withIgnore([['data', 'users', null], ['data', 'users', null]]).definition.steps[0].ignore, [['data', 'users', null]]);
    const step = compareRun(flow, result).steps[0];
    assert.deepEqual([step.status, step.ignored, step.changes], ['same', 2, []]);
    assert.ok(!('ignore' in withIgnore([]).definition.steps[0]));
    for (const invalid of ['data', [1], [['a', 1]], [[undefined]], {}]) assert.throws(() => withIgnore(invalid), /ignored path/i);
});

test('baseline: secrets do not appear in a comparison', async () => {
    let n = 0;
    replies['/login'] = () => ({ body: { credentialValue: `${TOKEN}-${++n}`, v: n } });
    replies['/me'] = req => ({ body: n > 1 ? { by: req.headers.authorization, echo: req.headers.authorization } : { by: 'x' } });
    const bearer = { auth: { type: 'bearer', bearer: { token: '{{t}}' } } };
    const flow = saveFlow(
        [addRequest('/login'), [{ id: 'x', variable: 't', source: 'body', path: ['credentialValue'] }]], [addRequest('/me', bearer)]);
    await run(flow);
    const comparison = compareRun(flow, await run(flow));
    assert.deepEqual(summary(comparison.steps[0]), ['value value v']);
    assert.deepEqual(summary(comparison.steps[1]), ['structure added echo']);
    assert.ok(!JSON.stringify(comparison).includes('CANARY'), JSON.stringify(comparison));
});

test('baseline: an unsaved run and a missing baseline run are states, not errors', async () => {
    const flow = saveFlow([addRequest('/a')]);
    const first = await run(flow);
    assert.deepEqual(flows.compareWithBaseline(flow.id, undefined), { state: 'run-not-saved', canAccept: false, steps: [] });
    const second = await run(flow);
    getTestDb().run('DELETE FROM runs WHERE id = ?', [first.runId]);
    const comparison = compareRun(flow, second);
    assert.deepEqual([comparison.state, comparison.canAccept, comparison.steps], ['baseline-missing', true, []]);
    assert.deepEqual(flows.acceptBaseline(flow.id, second.runId), { accepted: true });
    assert.equal(compareRun(flow, second).state, 'is-baseline');
});

test('baseline: a failure to set it does not change the run', async t => {
    const log = t.mock.method(console, 'error', () => {});
    getTestDb().run("CREATE TRIGGER broken BEFORE INSERT ON flow_baselines BEGIN SELECT RAISE(ABORT, 'broken'); END");
    const flow = saveFlow([addRequest('/a')]);
    const result = await run(flow);
    assert.equal(result.state, 'completed');
    assert.equal(runs.getRun(result.runId).healthy, true);
    assert.equal(compareRun(flow, result).state, 'no-baseline');
    assert.equal(log.mock.callCount(), 1);
});

test('baseline: deleting a flow or all runs deletes the baselines', async () => {
    const [one, two] = [saveFlow([addRequest('/a')]), saveFlow([addRequest('/b')])];
    await run(one);
    await run(two);
    await flows.deleteFlow(one.id);
    assert.deepEqual(baselines().map(([flowId]: any) => flowId), [two.id]);
    runs.deleteAllRuns();
    assert.deepEqual(baselines(), []);
});

test('baseline: the IPC handlers compare and accept', async () => {
    registerFlowHandlers();
    const flow = saveFlow([addRequest('/a')]);
    await run(flow);
    const { runId } = await run(flow);
    assert.equal((await ipcHandlers[IPC_CHANNELS.FLOWS_COMPARE]({}, flow.id, runId)).state, 'compared');
    assert.deepEqual(await ipcHandlers[IPC_CHANNELS.FLOWS_ACCEPT_BASELINE]({}, flow.id, runId), { accepted: true });
    assert.equal((await ipcHandlers[IPC_CHANNELS.FLOWS_COMPARE]({}, flow.id, runId)).state, 'is-baseline');
});

// ── Part 3: renderer logic ───────────────────────────────────────

const { useFlowStore, subscribeToFlowEvents } = require('../src/renderer/store/flow-store');
const { describeComparison, formatChangePath, setIgnoredPaths } = require('../src/renderer/components/flows/flow-utils');

/** Replace window.api and return the functions that send main process events. */
const fakeApi = (t: any, api: any) => {
    const previous = (globalThis as any).window;
    let state: any;
    (globalThis as any).window = { api: {
        onFlowStepResult: () => {}, onFlowState: (cb: any) => { state = cb; }, updateFlow: async () => {}, ...api,
    } };
    t.after(() => { (globalThis as any).window = previous; });
    useFlowStore.setState({ flows: [{ id: 'f', name: 'F', definition: { version: 1, start: null, steps: [] } }], runs: {}, error: null });
    subscribeToFlowEvents();
    return { state };
};
const settle = () => new Promise(resolve => setImmediate(resolve));
const view = () => useFlowStore.getState().runs.f;

test('ui: the comparison loads when a run ends, and again after the flow is edited', async t => {
    const calls: any[] = [];
    const { state } = fakeApi(t, { compareFlowRun: async (...args: any[]) => { calls.push(args); return { state: 'compared', n: calls.length }; } });
    state({ flowId: 'f', state: 'running' });
    await settle();
    assert.deepEqual(calls, []);
    state({ flowId: 'f', state: 'completed', runId: 'r1' });
    await settle();
    assert.deepEqual([calls, view().comparison.n], [[['f', 'r1']], 1]);
    await useFlowStore.getState().updateDefinition('f', { version: 1, start: null, steps: [] });
    assert.deepEqual([calls.length, view().comparison.n], [2, 2]);
});

test('ui: a run that was not saved is compared without a run ID', async t => {
    const { state } = fakeApi(t, { compareFlowRun: async (_flow: string, runId?: string) => ({ state: runId ? 'compared' : 'run-not-saved' }) });
    state({ flowId: 'f', state: 'completed' });
    await settle();
    assert.equal(view().comparison.state, 'run-not-saved');
});

test('ui: a late comparison is not shown for the next run', async t => {
    let finish = (_: any) => {};
    const { state } = fakeApi(t, { compareFlowRun: () => new Promise(resolve => { finish = resolve; }), runFlow: () => new Promise(() => {}) });
    state({ flowId: 'f', state: 'completed', runId: 'r1' });
    useFlowStore.getState().runFlow('f', 'all');
    finish({ state: 'compared' });
    await settle();
    assert.deepEqual(view(), { state: 'running', results: {} });
});

test('ui: accepting a baseline reloads the comparison, also when it was refused', async t => {
    const accepted: any[] = [];
    const { state } = fakeApi(t, {
        compareFlowRun: async () => ({ state: accepted.length ? 'is-baseline' : 'compared' }),
        acceptFlowBaseline: async (...args: any[]) => { accepted.push(args); return { accepted: false, reason: 'run-not-saved' }; },
    });
    state({ flowId: 'f', state: 'completed', runId: 'r1' });
    await settle();
    await useFlowStore.getState().acceptBaseline('f');
    assert.deepEqual([accepted, view().comparison.state], [[['f', 'r1']], 'is-baseline']);
});

test('ui: the summary line covers every comparison state', () => {
    const startedAt = new Date(new Date().getFullYear(), 11, 12, 14, 30).getTime();
    const compared = (...statuses: string[]) => describeComparison({
        state: 'compared', baseline: { runId: 'b', startedAt }, canAccept: true, steps: statuses.map(status => ({ status })),
    });
    assert.deepEqual(compared('changed', 'same', 'changed', 'new'), ['flows.baseline.changed', { changed: 2, total: 4, date: '12 Dec 14:30' }]);
    assert.deepEqual(compared('same', 'same'), ['flows.baseline.same', { date: '12 Dec 14:30' }]);
    // Steps that were not compared must not look unchanged
    assert.deepEqual(compared('same', 'not-compared', 'new'), ['flows.baseline.samePartly', { compared: 1, total: 3, date: '12 Dec 14:30' }]);
    for (const state of ['is-baseline', 'no-baseline', 'baseline-missing', 'run-not-saved']) {
        assert.deepEqual(describeComparison({ state, canAccept: false, steps: [] }), [`flows.baseline.${state}`]);
    }
});

test('ui: change paths are readable and ignored paths belong to one step', () => {
    assert.equal(formatChangePath(['data', 'users', null, 'full name']), 'data.users[*]["full name"]');
    assert.equal(formatChangePath([null, 'id']), '[*].id');
    assert.equal(formatChangePath(['*']), '["*"]');
    assert.equal(formatChangePath([]), '');
    const steps = [{ id: 's1' }, { id: 's2', ignore: [['x']] }];
    assert.deepEqual(setIgnoredPaths({ version: 1, start: 's1', steps } as any, 's1', [['a', null]]).steps, [{ id: 's1', ignore: [['a', null]] }, steps[1]]);
    // A double click adds the same path twice
    assert.deepEqual(setIgnoredPaths({ version: 1, start: 's1', steps } as any, 's1', [['a'], ['a']]).steps[0].ignore, [['a']]);
});
