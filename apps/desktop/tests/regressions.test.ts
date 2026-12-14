/**
 * Regression tests for defects reproduced in the main process and renderer stores.
 * Run with: npm run test:unit (from apps/desktop)
 */
import { initTestDb, getTestDb, ipcHandlers } from '../features/support/db-mock';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

// Loaded with require so the electron/database mocks above are already installed.
const { IPC_CHANNELS } = require('@everest/core');
const collections = require('../src/main/services/collection-service');
const { setGlobalVariables } = require('../src/main/services/environment-service');
const { importData, exportCollection } = require('../src/main/services/import-export-service');
const { RequestExecutor } = require('../src/main/runtime/request-executor');
const { CollectionRunner } = require('../src/main/runtime/collection-runner');
const { ScriptSandbox } = require('../src/main/runtime/script-engine/sandbox');
const { registerRequestHandlers } = require('../src/main/ipc/request.ipc');
const { useTabStore } = require('../src/renderer/store/tab-store');
const searchUtils = require('../src/renderer/utils/search-utils');

let server: http.Server;
let base = '';
const REFUSED = 'http://127.0.0.1:1/';

const request = (overrides: any = {}) => ({
    id: 'r1', method: 'GET', url: base, params: [], headers: [],
    body: { type: 'none' }, auth: { type: 'none' }, ...overrides,
});
const send = (config: any, environmentId?: string) =>
    ipcHandlers[IPC_CHANNELS.REQUEST_SEND]({}, config, environmentId);
const echo = async (config: any) => JSON.parse((await new RequestExecutor().execute(config)).body);

/** collection > F > G > deep, plus F > child */
function seedNested() {
    const col = collections.createCollection('nested');
    const f = collections.addCollectionItem(col.id, null, { name: 'F', type: 'folder', parentId: null });
    collections.addCollectionItem(col.id, f.id, { name: 'child', type: 'request', parentId: f.id, request: request({ id: 'child-req' }) });
    const g = collections.addCollectionItem(col.id, f.id, { name: 'G', type: 'folder', parentId: f.id });
    collections.addCollectionItem(col.id, g.id, { name: 'deep', type: 'request', parentId: g.id, request: request({ id: 'deep-req' }) });
    return collections.getAllCollections().find((c: any) => c.id === col.id);
}
const shape = (items: any[]): any[] => items.map(i => (i.type === 'folder' ? [i.name, shape(i.children)] : i.name));
const NESTED_SHAPE = [['F', ['child', ['G', ['deep']]]]];

before(async () => {
    server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const reply = () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ url: req.url, headers: req.headers, body }));
            };
            if (req.url === '/slow') setTimeout(reply, 300);
            else reply();
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    registerRequestHandlers();
});
beforeEach(() => initTestDb());
after(() => { RequestExecutor.destroyAgents(); server.close(); });

// ── Collections ──────────────────────────────────────────────────

test('sidebar tree keeps requests nested inside folders', () => {
    assert.deepEqual(shape(searchUtils.buildTree(seedNested().items)), NESTED_SHAPE);
});

test('sidebar tree still accepts a flat item list', () => {
    const flat = searchUtils.flattenItems(seedNested().items);
    assert.equal(flat.length, 4);
    assert.deepEqual(shape(searchUtils.buildTree(flat)), NESTED_SHAPE);
});

test('collection search finds a nested request', () => {
    assert.equal(searchUtils.searchCollections([seedNested()], 'deep').length, 1);
});

test('duplicating a collection copies nested items and variables', () => {
    const original = seedNested();
    getTestDb().run('UPDATE collections SET variables_json = ? WHERE id = ?',
        [JSON.stringify([{ id: 'v', key: 'k', value: 'v', enabled: true }]), original.id]);
    const copy = collections.duplicateCollection(original.id);
    assert.deepEqual(shape(copy.items), NESTED_SHAPE);
    const stored = collections.getCollectionById(copy.id);
    assert.deepEqual(shape(stored.items), NESTED_SHAPE);
    assert.equal(stored.variables[0].key, 'k');
});

test('Postman export keeps nested requests', () => {
    const exported = JSON.parse(exportCollection(seedNested(), 'postman-v2.1'));
    const names = (items: any[]): any[] => items.map(i => (i.item ? [i.name, names(i.item)] : i.name));
    assert.deepEqual(names(exported.item), NESTED_SHAPE);
});

test('Postman environment import preserves 0 and false', () => {
    const { environment } = importData(JSON.stringify({
        name: 'e', values: [{ key: 'a', value: 0 }, { key: 'b', value: false }, { key: 'c', value: null }, { key: 'd' }],
    }), 'postman-env');
    assert.deepEqual(environment.variables.map((v: any) => v.value), ['0', 'false', '', '']);
});

// ── Sending requests ─────────────────────────────────────────────

test('Send reports a network failure instead of an empty result', async () => {
    await assert.rejects(send(request({ url: REFUSED })), /ECONNREFUSED/);
});

test('Send resolves global variables', async () => {
    setGlobalVariables([
        { id: 'g', key: 'gv', value: 'VAL', enabled: true },
        { id: 'h', key: 'off', value: 'NO', enabled: false },
    ]);
    const { response } = await send(request({ url: `${base}/{{gv}}/{{off}}` }));
    assert.equal(decodeURIComponent(JSON.parse(response.body).url), '/VAL/{{off}}');
});

test('Cancel aborts only the request it names', async () => {
    const a = send(request({ id: 'a', url: `${base}/slow` }));
    const b = send(request({ id: 'b', url: `${base}/slow` }));
    const aRejected = assert.rejects(a, /Request cancelled/);
    await new Promise(r => setTimeout(r, 50));
    await ipcHandlers[IPC_CHANNELS.REQUEST_CANCEL]({}, 'a');
    await aRejected;
    assert.equal((await b).response.status, 200);
});

test('API key is added to the query string', async () => {
    const auth = { type: 'api-key', apiKey: { key: 'k', value: 'v 1', addTo: 'query' } };
    assert.equal((await echo(request({ url: `${base}/q`, auth }))).url, '/q?k=v%201');
    assert.equal((await echo(request({ url: `${base}/q?a=1`, auth }))).url, '/q?a=1&k=v%201');
});

test('OAuth2 token is sent as a bearer token', async () => {
    const result = await echo(request({ auth: { type: 'oauth2', oauth2: { token: 'tok' } } }));
    assert.equal(result.headers.authorization, 'Bearer tok');
});

test('form-data is sent as multipart', async () => {
    const result = await echo(request({
        method: 'POST',
        // A hand-written multipart header has no boundary and must not win.
        headers: [{ id: 'h', key: 'Content-Type', value: 'multipart/form-data', enabled: true }],
        body: { type: 'form-data', formData: [{ id: 'f', key: 'a', value: 'سلام', enabled: true }] },
    }));
    assert.match(result.headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.match(result.body, /name="a"\r\n\r\nسلام/);
});

// ── Runner and scripts ───────────────────────────────────────────

test('Runner marks an unreachable request as failed', async () => {
    const results: any[] = [];
    const item = { id: 'i', collectionId: 'c', parentId: null, name: 'x', type: 'request', sortOrder: 0, request: request({ url: REFUSED }) };
    await new CollectionRunner({ id: 'c', name: 'c', items: [item] }, { iterations: 1 }, { onItemComplete: (r: any) => results.push(r) }).start();
    assert.ok(results[0].error);
    assert.equal(results[0].passed, false);
});

test('pm.test, pm.expect and the variable scopes exist', async () => {
    const result = await new ScriptSandbox().execute(`
        pm.test('good', () => pm.expect(pm.response.code).to.equal(200));
        pm.test('bad', () => pm.expect(1).to.equal(2));
        pm.environment.set('token', 'abc');
        pm.collectionVariables.set('c', '1');
        pm.globals.set('g', '1');
        pm.test('row', () => pm.expect(pm.iterationData.get('id')).to.equal('7'));
    `, {
        request: request(),
        response: { status: 200, statusText: 'OK', headers: {}, body: '{}', time: 1, size: 2, contentType: '' },
        scopes: { local: {}, data: { id: '7' }, environment: {}, collection: {}, global: {} },
        info: {},
    }, { sendRequestHandler: () => {} });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.assertions.map((a: any) => [a.name, a.passed]), [['good', true], ['bad', false], ['row', true]]);
    assert.deepEqual(result.mutations.environment, [{ operation: 'set', key: 'token', value: 'abc' }]);
});

test('dynamic variables resolve', () => {
    const { VariableResolver } = require('@everest/core');
    const resolver = new VariableResolver();
    assert.match(resolver.replaceIn('{{$timestamp}}'), /^\d+$/);
    assert.match(resolver.replaceIn('{{$guid}}'), /^[0-9a-f-]{36}$/);
    assert.equal(resolver.replaceIn('{{$unknown}}'), '{{$unknown}}');
});

// ── Tabs ─────────────────────────────────────────────────────────

test('a response goes to the tab that sent it, not the active tab', () => {
    const store = useTabStore.getState;
    const sender = store().activeTabId;
    store().setLoading(true, sender);
    store().addTab();
    store().setResponse({ status: 200, body: 'for sender' }, sender);
    store().setLoading(false, sender);
    const byId = (id: string) => store().tabs.find((t: any) => t.id === id);
    assert.equal(byId(sender).response.body, 'for sender');
    assert.equal(byId(sender).loading, false);
    assert.equal(byId(store().activeTabId).response, null);
});
