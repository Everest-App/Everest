/**
 * Regression tests for defects reproduced in the main process and renderer stores.
 * Run with: npm run test:unit (from apps/desktop)
 */
import { initTestDb, getTestDb, ipcHandlers } from '../features/support/db-mock';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';

// Loaded with require so the electron/database mocks above are already installed.
const { IPC_CHANNELS } = require('@everest/core');
const collections = require('../src/main/services/collection-service');
const { setGlobalVariables, createEnvironment, getAllEnvironments } = require('../src/main/services/environment-service');
const { importData, exportCollection } = require('../src/main/services/import-export-service');
const { RequestExecutor } = require('../src/main/runtime/request-executor');
const { CollectionRunner } = require('../src/main/runtime/collection-runner');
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

test('requests identify as Everest unless the user sets a User-Agent', async () => {
    assert.equal((await echo(request())).headers['user-agent'], 'Everest');
    const headers = [{ id: 'h', key: 'user-agent', value: 'custom/1', enabled: true }];
    assert.equal((await echo(request({ headers }))).headers['user-agent'], 'custom/1');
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

test('untrusted certificates are rejected unless verification is off', async () => {
    const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
    const secure = https.createServer({ key: fixture('self-signed.key'), cert: fixture('self-signed.crt') }, (_, res) => res.end('ok'));
    await new Promise<void>(resolve => secure.listen(0, '127.0.0.1', resolve));
    try {
        const url = `https://127.0.0.1:${(secure.address() as AddressInfo).port}/`;
        // Unverified first: the pooled connection must not be reused by the verified request
        assert.equal((await send(request({ url, verifyTls: false }))).response.body, 'ok');
        await assert.rejects(send(request({ url })), /certificate is not trusted: self.signed certificate \(DEPTH_ZERO_SELF_SIGNED_CERT\).*Settings tab/);
        const script = `await pm.sendRequest('${url}')`;
        assert.equal((await send(request({ preRequestScript: script }))).preRequestResult.success, false);
        assert.equal((await send(request({ preRequestScript: script, verifyTls: false }))).preRequestResult.success, true);
    } finally {
        secure.close();
        secure.closeAllConnections();
    }
});

test('script console output reaches the UI as text', async () => {
    const { testResult } = await send(request({ testScript: `console.log('a', { b: 1 }); console.error('bad')` }));
    assert.deepEqual(testResult.consoleOutput, ['a {\n  "b": 1\n}', '[ERROR] bad']);
});

// ── Postman import and export ──

const postman = (overrides: any) => JSON.stringify({
    info: { name: 'P', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [], ...overrides,
});
const attrs = (values: Record<string, string>) => Object.entries(values).map(([key, value]) => ({ key, value, type: 'string' }));
const importPostman = (overrides: any) => {
    const result = importData(postman(overrides), 'postman-v2.1');
    assert.equal(result.success, true, result.errors?.join());
    return { ...result, collection: collections.getCollectionById(result.collection.id) };
};

test('Postman import keeps every supported auth type', () => {
    const item = (auth: any) => ({ name: auth.type, request: { url: 'http://x', auth } });
    const { collection, warnings } = importPostman({ item: [
        item({ type: 'bearer', bearer: attrs({ token: '{{t}}' }) }),
        item({ type: 'basic', basic: { username: 'u', password: 'p' } }), // v2.0 object form
        item({ type: 'apikey', apikey: attrs({ key: 'k', value: 'v', in: 'query' }) }),
        item({ type: 'apikey', apikey: attrs({ key: 'k', value: 'v' }) }),
        item({ type: 'oauth2', oauth2: attrs({ accessToken: 'a', clientId: 'i', clientSecret: 's', accessTokenUrl: 'http://t', scope: 'r', grant_type: 'client_credentials' }) }),
        item({ type: 'noauth' }),
    ] });
    assert.deepEqual(collection.items.map((i: any) => i.request.auth), [
        { type: 'bearer', bearer: { token: '{{t}}' } },
        { type: 'basic', basic: { username: 'u', password: 'p' } },
        { type: 'api-key', apiKey: { key: 'k', value: 'v', addTo: 'query' } },
        { type: 'api-key', apiKey: { key: 'k', value: 'v', addTo: 'header' } },
        { type: 'oauth2', oauth2: { grantType: 'client_credentials', accessTokenUrl: 'http://t', clientId: 'i', clientSecret: 's', scope: 'r', token: 'a' } },
        { type: 'none' },
    ]);
    assert.equal(warnings, undefined);
});

test('Postman requests inherit auth from the nearest folder or the collection', () => {
    const bearer = (token: string) => ({ type: 'bearer', bearer: attrs({ token }) });
    const { collection } = importPostman({ auth: bearer('col'), item: [
        { name: 'top', request: { url: 'http://x' } },
        { name: 'off', request: { url: 'http://x', auth: { type: 'noauth' } } },
        { name: 'F', auth: bearer('folder'), item: [{ name: 'G', item: [{ name: 'deep', request: { url: 'http://x', auth: null } }] }] },
    ] });
    const [top, off, folder] = collection.items;
    assert.equal(top.request.auth.bearer.token, 'col');
    assert.equal(off.request.auth.type, 'none');
    assert.equal(folder.children[0].children[0].request.auth.bearer.token, 'folder');
});

test('Postman auth and collection variables survive export and import', () => {
    const { collection } = importPostman({
        variable: [{ key: 'base', value: 'http://x' }, { key: 'n', value: 0, disabled: true }, { key: 's', value: 'x', type: 'secret' }],
        item: ['bearer', 'basic', 'apikey', 'oauth2', 'noauth'].map(type => ({ name: type, request: { url: '{{base}}', auth: {
            type, [type]: attrs({ token: 't', username: 'u', password: 'p', key: 'k', value: 'v', in: 'query', accessToken: 'a', clientId: 'i', clientSecret: 's', accessTokenUrl: 'http://t', scope: 'r', authUrl: 'http://a', redirect_uri: 'http://c', grant_type: 'authorization_code' }),
        } } })),
    });
    const facts = (c: any) => ({
        auth: c.items.map((i: any) => i.request.auth),
        variables: c.variables.map(({ key, value, enabled, secret }: any) => ({ key, value, enabled, secret })),
    });
    assert.deepEqual(facts(collection).variables, [
        { key: 'base', value: 'http://x', enabled: true, secret: false },
        { key: 'n', value: '0', enabled: false, secret: false },
        { key: 's', value: 'x', enabled: true, secret: true },
    ]);
    const again = importData(exportCollection(collection, 'postman-v2.1'), 'postman-v2.1');
    assert.equal(again.warnings, undefined);
    assert.deepEqual(facts(collections.getCollectionById(again.collection.id)), facts(collection));
});

test('Postman GraphQL bodies become JSON and keep their placeholders', () => {
    const { collection } = importPostman({ item: [{ name: 'q', request: { method: 'POST', url: 'http://x', body: {
        mode: 'graphql', graphql: { query: 'query ($id: ID) { a(id: $id) }', variables: '{ "id": {{id}} }' },
    } } }] });
    const { body } = collection.items[0].request;
    assert.equal(body.type, 'json');
    assert.deepEqual(JSON.parse(body.raw.replace('{{id}}', '7')), { query: 'query ($id: ID) { a(id: $id) }', variables: { id: 7 } });
});

test('Postman import reports what Everest cannot keep', () => {
    const { collection, warnings } = importPostman({ auth: { type: 'awsv4', awsv4: [] }, item: [
        { name: 'F', item: [{ name: 'up', request: { method: 'POST', url: 'http://x', body: { mode: 'formdata', formdata: [{ key: 'f', type: 'file', src: '/a' }, { key: 't', value: 'v' }] } }, response: [{}, {}] }] },
        { name: 'bin', request: { method: 'POST', url: { raw: 'http://x/:id', variable: [{ key: 'id', value: '7' }] }, body: { mode: 'file', file: { src: '/a' } } } },
    ] });
    // An inherited auth problem is reported once, where it is defined
    assert.deepEqual(warnings, [
        'Collection: auth type "awsv4" is not supported',
        'F / up: file field "f" was disabled because file uploads are not supported',
        'F / up: 2 saved example responses were skipped',
        'bin: file body is not supported',
        'bin: values of path variables were skipped (:id)',
    ]);
    const [file, text] = collection.items[0].children[0].request.body.formData;
    assert.deepEqual([file.enabled, text.enabled], [false, true]);
    assert.equal(collection.items[1].request.auth.type, 'none');
});

// ── Runner and scripts ───────────────────────────────────────────

test('Runner marks an unreachable request as failed', async () => {
    const results: any[] = [];
    const item = { id: 'i', collectionId: 'c', parentId: null, name: 'x', type: 'request', sortOrder: 0, request: request({ url: REFUSED }) };
    await new CollectionRunner({ id: 'c', name: 'c', items: [item] }, { iterations: 1 }, { onItemComplete: (r: any) => results.push(r) }).start();
    assert.ok(results[0].error);
    assert.equal(results[0].passed, false);
});

const runCollection = async (requests: any[], collection: any = {}) => {
    const results: any[] = [];
    const items = requests.map((r, i) => ({ id: `i${i}`, collectionId: 'c', parentId: null, name: r.name, type: 'request', sortOrder: i, request: request(r) }));
    await new CollectionRunner({ id: 'c', name: 'c', items, ...collection }, { iterations: 1 }, { onItemComplete: (r: any) => results.push(r) }).start();
    return results;
};

test('Send runs the request scripts and returns their results', async () => {
    const { response, testResult, preRequestResult } = await send(request({
        preRequestScript: `pm.variables.set('v', 'fromScript'); pm.request.addHeader('X-Script', '{{v}}');`,
        testScript: `pm.test('echoed', () => pm.expect(pm.response.json().headers['x-script']).to.equal('fromScript')); pm.test('no', () => pm.expect(1).to.equal(2));`,
    }));
    assert.equal(JSON.parse(response.body).headers['x-script'], 'fromScript');
    assert.equal(preRequestResult.success, true);
    assert.deepEqual(testResult.assertions.map((a: any) => [a.name, a.passed]), [['echoed', true], ['no', false]]);
});

test('Send persists environment changes made by scripts', async () => {
    const env = createEnvironment('e');
    await send(request({ testScript: `pm.environment.set('token', 'abc')` }), env.id);
    assert.equal(getAllEnvironments()[0].variables[0].value, 'abc');
});

test('Cancel stops a request whose script is still running', async () => {
    const pending = assert.rejects(send(request({ id: 'c', preRequestScript: `await new Promise(r => setTimeout(r, 5000))` })), /Request cancelled/);
    await new Promise(r => setTimeout(r, 50));
    await ipcHandlers[IPC_CHANNELS.REQUEST_CANCEL]({}, 'c');
    await pending;
});

test('Runner fails a request whose assertion or script fails', async () => {
    const results = await runCollection([
        { name: 'good', testScript: `pm.test('a', () => {})` },
        { name: 'assertion', testScript: `pm.test('a', () => pm.expect(false).to.be.true)` },
        { name: 'script', testScript: `nope()` },
    ]);
    assert.deepEqual(results.map(r => [r.itemName, r.passed, r.testSummary.total]), [['good', true, 1], ['assertion', false, 1], ['script', false, 0]]);
    assert.match(results[2].error, /ReferenceError/);
});

test('Runner counts assertions from collection and request scripts', async () => {
    const [result] = await runCollection([{ name: 'x', testScript: `pm.test('request', () => {})` }], {
        preRequestScript: `pm.request.addHeader('X-Col', '1')`,
        testScript: `pm.test('collection', () => pm.expect(pm.response.json().headers['x-col']).to.equal('1'))`,
    });
    assert.deepEqual(result.testResults.map((a: any) => [a.name, a.level, a.passed]), [['request', 'request', true], ['collection', 'collection', true]]);
});

test('setNextRequest jumps, loops and stops', async () => {
    const results = await runCollection([
        { name: 'A', testScript: `pm.execution.setNextRequest('C')` },
        { name: 'B' },
        { name: 'C', testScript: `const n = Number(pm.variables.get('n') || 0) + 1; pm.variables.set('n', n); pm.execution.setNextRequest(n < 3 ? 'C' : null)` },
        { name: 'D' },
    ]);
    assert.deepEqual(results.map(r => r.itemName), ['A', 'C', 'C', 'C']);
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
