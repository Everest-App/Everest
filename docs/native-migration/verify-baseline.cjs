// Audit-only characterization. No Electron startup, profile access, or disk DB writes.
// Run from repo root: node docs/native-migration/verify-baseline.cjs
require('tsx/cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const Module = require('node:module');
const initSqlJs = require('sql.js');

const root = path.resolve(__dirname, '../..');
const main = path.join(root, 'apps/desktop/src/main');
const fixtures = path.join(__dirname, 'fixtures');
const read = name => fs.readFileSync(path.join(fixtures, name), 'utf8');
const cases = JSON.parse(read('requests.json'));
let db;
let passed = 0;
let failed = 0;
const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'electron') throw new Error('Audit must not load Electron');
  if (/[/\\]storage[/\\]database(?:\.ts)?$/.test(id)) {
    return { getDb: () => db, markDirty() {}, saveDatabase() {} };
  }
  return originalRequire.apply(this, arguments);
};
const request = overrides => ({ id: 'audit-request', method: 'GET', url: 'https://example.test', params: [], headers: [], body: { type: 'none' }, auth: { type: 'none' }, ...overrides });
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.stack}`); }
}

async function run() {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  const migrations = path.join(main, 'storage/migrations');
  db.run('CREATE TABLE _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, applied_at TEXT DEFAULT (datetime(\'now\')))');
  for (const file of fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
    db.run(fs.readFileSync(path.join(migrations, file), 'utf8'));
    db.run('INSERT INTO _migrations (name) VALUES (?)', [file]);
  }
  db.run(read('storage-seed.sql'));

  const { buildFinalUrl } = require(path.join(main, 'utils/url-builder.ts'));
  const { VariableResolver } = require(path.join(root, 'packages/core/src/utils/variable-resolver.ts'));
  const { parseCsv } = require(path.join(root, 'packages/core/src/utils/csv-parser.ts'));
  const { importData, exportCollection } = require(path.join(main, 'services/import-export-service.ts'));
  const { getCollectionById } = require(path.join(main, 'services/collection-service.ts'));
  const { RequestExecutor } = require(path.join(main, 'runtime/request-executor.ts'));
  const { CollectionRunner } = require(path.join(main, 'runtime/collection-runner.ts'));
  const { createFolderRunner } = require(path.join(main, 'runtime/folder-runner.ts'));
  const { generateCode } = require(path.join(main, 'services/codegen-service.ts'));
  const { CODEGEN_TARGETS } = require('@everest/core');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const respond = () => {
        res.writeHead(req.url === '/not-found' ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: req.url, method: req.method, headers: req.headers, body }));
      };
      if (req.url === '/slow') {
        const timer = setTimeout(respond, 1000);
        res.on('close', () => clearTimeout(timer));
      } else respond();
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const c of cases.urlCases) {
      await check(`URL ${c.id}`, () => assert.equal(buildFinalUrl(request(c)), c.expected));
    }
    await check('Variable nesting, missing values, and five-tier priority', () => {
      const resolver = new VariableResolver(cases.scopes);
      assert.equal(resolver.replaceIn(cases.interpolation.input), cases.interpolation.expected);
      for (const scope of ['local', 'data', 'environment', 'collection']) {
        resolver.unset('priority', scope);
        const remaining = ['local', 'data', 'environment', 'collection', 'global'];
        assert.equal(resolver.get('priority'), remaining[remaining.indexOf(scope) + 1]);
      }
    });
    await check('CSV quotes, Unicode, and row count', () => {
      const parsed = parseCsv(read('iterations.csv'));
      assert.equal(parsed.totalRows, 3);
      assert.deepEqual(parsed.errors, []);
      assert.deepEqual(parsed.rows.map(r => r.message), ['hello, world', 'say "hello"', 'سلام']);
    });
    await check('Four migrations and all seven data tables survive byte backup/restore', () => {
      const backup = db.export();
      const restored = new SQL.Database(backup);
      try {
        assert.deepEqual(restored.exec('PRAGMA integrity_check')[0].values, [['ok']]);
        for (const table of ['_migrations', 'collections', 'collection_items', 'environments', 'global_variables', 'history', 'runner_sessions']) {
          assert.deepEqual(restored.exec(`SELECT * FROM ${table}`), db.exec(`SELECT * FROM ${table}`));
        }
        assert.equal(restored.exec('SELECT COUNT(*) FROM _migrations')[0].values[0][0], 4);
      } finally { restored.close(); }
    });
    await check('Collection reads retain unknown request JSON fields', () => {
      assert.deepEqual(getCollectionById('audit-col').items[0].children[0].request['x-unknown'], { preserve: true });
    });
    await check('Postman import hierarchy, duplicate query, disabled header, Unicode, custom name', () => {
      const imported = importData(read('postman-collection.json'), 'postman-v2.1', 'Custom audit name');
      assert.equal(imported.success, true);
      const collection = getCollectionById(imported.collection.id);
      assert.equal(collection.name, 'Custom audit name');
      const req = collection.items[0].children[0].request;
      assert.equal(req.url, '{{base}}/items');
      assert.deepEqual(req.params.map(p => [p.key, p.value]), [['tag', 'one'], ['tag', 'two']]);
      assert.equal(req.headers[1].enabled, false);
      assert.match(req.body.raw, /سلام/);
      // Electron retains scripts; this is NOT Native's required ignore-and-warn behavior.
      assert.match(collection.preRequestScript, /AUDIT_SCRIPT_MUST_NOT_RUN/);
    });
    await check('Postman import keeps collection auth and variables', () => {
      const imported = importData(read('postman-collection.json'), 'postman-v2.1');
      const collection = getCollectionById(imported.collection.id);
      assert.deepEqual(collection.variables.map(v => [v.key, v.value]), [['collectionValue', 'preserve-me']]);
      assert.deepEqual(collection.items[0].children[0].request.auth, { type: 'bearer', bearer: { token: 'synthetic-token' } });
    });
    await check('Postman export keeps nested requests from service tree', () => {
      const collection = getCollectionById('audit-col');
      assert.equal(collection.items[0].children.length, 1);
      const exported = JSON.parse(exportCollection(collection, 'postman-v2.1'));
      assert.equal(exported.item[0].item.length, 1);
    });
    await check('Postman environment retains disabled/secret/Unicode fields', () => {
      const imported = importData(read('postman-environment.json'), 'postman-env');
      assert.equal(imported.success, true);
      assert.equal(imported.environment.variables[1].secret, true);
      assert.equal(imported.environment.variables[2].enabled, false);
      assert.equal(imported.environment.variables[5].value, 'سلام');
    });
    await check('Postman environment import preserves numeric zero and false', () => {
      const imported = importData(read('postman-environment.json'), 'postman-env');
      assert.equal(imported.environment.variables[3].value, '0');
      assert.equal(imported.environment.variables[4].value, 'false');
    });
    await check('Main-process cURL import normalizes URL and repeated params', () => {
      const imported = importData(cases.curl, 'curl', 'Custom cURL');
      assert.equal(imported.success, true);
      const collection = getCollectionById(imported.collection.id);
      assert.equal(collection.name, 'Custom cURL');
      assert.equal(collection.items[0].request.url, 'https://example.test/items');
      assert.equal(collection.items[0].request.params.length, 2);
    });
    await check('Invalid import returns an error result', () => {
      assert.equal(importData('{broken', 'postman-v2.1').success, false);
    });
    for (const { value } of CODEGEN_TARGETS) {
      await check(`Snippet ${value} emits request destination`, () => {
        const result = generateCode(request({ url: `${base}/echo`, method: 'POST', body: { type: 'json', raw: '{"ok":true}' } }), value);
        assert.equal(result.target, value);
        if (value === 'restsharp') {
          assert.ok(result.code.includes(`RestClientOptions("${base}")`));
          assert.ok(result.code.includes('RestRequest("/echo", Method.Post)'));
        } else {
          assert.ok(result.code.includes(`${base}/echo`));
        }
      });
    }
    await check('HTTP POST captures body, bearer auth, status, timing and size', async () => {
      const response = await new RequestExecutor().execute(request({ url: `${base}/echo`, method: 'POST', auth: { type: 'bearer', bearer: { token: 'synthetic' } }, body: { type: 'json', raw: '{"message":"سلام"}' } }), { timeoutMs: 2000 });
      const echo = JSON.parse(response.body);
      assert.equal(response.status, 200);
      assert.equal(echo.headers.authorization, 'Bearer synthetic');
      assert.equal(echo.body, '{"message":"سلام"}');
      assert.equal(response.size, Buffer.byteLength(response.body));
      assert.ok(response.time >= 0);
    });
    await check('HTTP 404 remains a response', async () => {
      assert.equal((await new RequestExecutor().execute(request({ url: `${base}/not-found` }), { timeoutMs: 2000 })).status, 404);
    });
    await check('Explicit timeout rejects a slow request', async () => {
      await assert.rejects(new RequestExecutor().execute(request({ url: `${base}/slow` }), { timeoutMs: 50 }), /timed out/);
    });
    await check('In-flight external cancellation rejects the request', async () => {
      const controller = new AbortController();
      const arrived = once(server, 'request');
      const pending = new RequestExecutor().execute(request({ url: `${base}/slow` }), { signal: controller.signal, timeoutMs: 2000 });
      const rejection = assert.rejects(pending, /Request cancelled/);
      await arrived;
      controller.abort();
      await rejection;
    });
    const runCollection = async (folderOnly) => {
      const req = (id, url) => ({ id, name: id, type: 'request', request: request({ id, url }) });
      const collection = { id: 'audit-col', name: 'Runner audit', variables: [], items: [req('first', `${base}/first/{{workitemid}}`), { id: 'folder', name: 'Folder', type: 'folder', children: [req('second', `${base}/second/{{workitemid}}`)] }] };
      const results = [];
      const config = { iterations: 3, csvData: read('iterations.csv'), requestTimeout: 2000, persistVariables: false };
      let runnerError;
      const hooks = { onItemComplete: r => results.push(r), onError: error => { runnerError = error; } };
      const runner = folderOnly ? createFolderRunner(collection, 'folder', config, hooks) : new CollectionRunner(collection, config, hooks);
      await runner.start();
      if (runnerError) throw runnerError;
      assert.equal(runner.getStatus().state, 'completed');
      assert.ok(results.every(r => r.response?.status === 200), JSON.stringify(results));
      return results.map(r => JSON.parse(r.response.body).url);
    };
    await check('Collection runner preserves nested order for three CSV rows', async () => {
      assert.deepEqual(await runCollection(false), ['1001', '1002', '1003'].flatMap(id => [`/first/${id}`, `/second/${id}`]));
    });
    await check('Folder runner selects only its subtree for three CSV rows', async () => {
      assert.deepEqual(await runCollection(true), ['1001', '1002', '1003'].map(id => `/second/${id}`));
    });
    await check('KNOWN GAP: script-free 404 still has passed=true and zero assertions', async () => {
      const results = [];
      const collection = { id: 'audit-col', name: '404 audit', items: [{ id: '404', name: '404', type: 'request', request: request({ url: `${base}/not-found` }) }] };
      const runner = new CollectionRunner(collection, { iterations: 1, requestTimeout: 2000 }, { onItemComplete: r => results.push(r) });
      await runner.start();
      assert.equal(results.length, 1);
      assert.equal(results[0].response.status, 404);
      assert.equal(results[0].testSummary.total, 0);
      assert.equal(results[0].passed, true);
    });
    await check('npm CommonJS API and dynamic import load and parse CSV', async () => {
      const cjs = require('@everest/core');
      const imported = await import('@everest/core');
      assert.equal(cjs.parseCsv(read('iterations.csv')).totalRows, 3);
      const api = imported.parseCsv ? imported : imported.default;
      assert.equal(api.parseCsv(read('iterations.csv')).totalRows, 3);
      assert.equal(typeof cjs.VariableResolver, 'function');
    });
  } finally {
    RequestExecutor.destroyAgents();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
}

run().catch(error => { failed++; console.error(error.stack); }).finally(() => {
  Module.prototype.require = originalRequire;
  console.log(`Baseline: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
});
