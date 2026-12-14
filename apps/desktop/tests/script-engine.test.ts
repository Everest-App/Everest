/**
 * Contract of the script engine: isolation, limits and the pm.* API.
 * Run with: npm run test:unit (from apps/desktop)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScriptSandbox, SandboxOptions } from '../src/main/runtime/script-engine/sandbox';

const context = (overrides: any = {}): any => ({
    request: {
        id: 'r', method: 'GET', url: 'https://example.test/{{path}}', params: [],
        headers: [{ id: 'h', key: 'X-Old', value: '1', enabled: true }],
        body: { type: 'json', raw: '{"a":1}' }, auth: { type: 'none' },
    },
    response: {
        status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' },
        body: '{"token":"abc","list":[1,2],"nested":{"b":2}}', time: 12, size: 40, contentType: 'application/json',
    },
    scopes: { local: {}, data: { id: '7' }, environment: { host: 'h', same: 'env' }, collection: {}, global: { same: 'glob' } },
    info: { eventName: 'test', iteration: 2, iterationCount: 3, requestName: 'name', requestId: 'r' },
    ...overrides,
});
const run = (script: string, ctx = context(), options: Partial<SandboxOptions> = {}) =>
    new ScriptSandbox().execute(script, ctx, { sendRequest: async () => { throw new Error('offline'); }, ...options });
const logs = (r: any) => r.consoleOutput.map((c: any) => c.args.join(' '));
const outcomes = (r: any) => Object.fromEntries(r.assertions.map((a: any) => [a.name, a.passed]));

// ── Isolation ────────────────────────────────────────────────────

test('scripts cannot reach Node through globals or constructors', async () => {
    const r = await run(`
        const viaCtor = f => { try { return f.constructor('return typeof process + typeof require')(); } catch (e) { return 'threw'; } };
        console.log(typeof process, typeof require, typeof module, typeof Buffer);
        console.log([viaCtor(pm.sendRequest), viaCtor(pm.test), viaCtor(console.log), viaCtor(setTimeout), viaCtor(Object)].join());
        try { const m = await import('fs'); console.log('imported', typeof m); } catch (e) { console.log('no import'); }
    `);
    assert.equal(r.error, undefined);
    assert.deepEqual(logs(r), [
        'undefined undefined undefined undefined',
        Array(5).fill('undefinedundefined').join(),
        'no import',
    ]);
});

test('each run starts with clean globals and prototypes', async () => {
    await run(`globalThis.leak = 1; Array.prototype.leak = 1; pm.leak = 1;`);
    assert.deepEqual(logs(await run(`console.log(typeof leak, [].leak, pm.leak)`)), ['undefined undefined undefined']);
});

test('concurrent runs do not share pm', async () => {
    const script = `await new Promise(r => setTimeout(r, 20)); console.log(pm.info.requestName)`;
    const named = (requestName: string) => run(script, context({ info: { ...context().info, requestName } }));
    const [a, b] = await Promise.all([named('A'), named('B')]);
    assert.deepEqual([logs(a), logs(b)], [['A'], ['B']]);
});

test('a script cannot pollute host prototypes through variables', async () => {
    const r = await run(`pm.variables.set('__proto__', 'x'); pm.environment.set('ok', '1'); pm.variables.set('constructor', 'y');`);
    assert.equal(r.success, true);
    assert.equal(({} as any).x, undefined);
    assert.deepEqual(r.mutations!.environment, [{ operation: 'set', key: 'ok', value: '1' }]);
});

// ── Limits ───────────────────────────────────────────────────────

test('an infinite loop is stopped, and the engine still works afterwards', async () => {
    const started = Date.now();
    const r = await run(`pm.environment.set('before', '1'); while (true) {}`, context(), { timeoutMs: 200 });
    assert.equal(r.success, false);
    assert.match(r.error!, /timed out/);
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(r.mutations!.environment, [{ operation: 'set', key: 'before', value: '1' }]);
    assert.deepEqual(logs(await run(`console.log('alive')`)), ['alive']);
});

test('a loop inside a promise callback is stopped', async () => {
    const r = await run(`await Promise.resolve(); for (;;) {}`, context(), { timeoutMs: 200 });
    assert.match(r.error!, /timed out/);
});

test('an interval that is never cleared is stopped', async () => {
    const r = await run(`setInterval(() => {}, 5)`, context(), { waitLimitMs: 200 });
    assert.match(r.error!, /did not finish/);
});

test('a promise that can never settle fails immediately', async () => {
    const r = await run(`await new Promise(() => {})`);
    assert.match(r.error!, /never resolves/);
});

test('runaway memory fails the script, not the app', async () => {
    const r = await run(`const a = []; while (true) a.push(new Array(1e5).fill(1));`, context(), { timeoutMs: 20000 });
    assert.equal(r.success, false);
    assert.deepEqual(logs(await run(`console.log('alive')`)), ['alive']);
});

test('deep recursion fails the script, not the app', async () => {
    const r = await run(`function f() { return f() + 1; } f();`);
    assert.equal(r.success, false);
    assert.deepEqual(logs(await run(`console.log('alive')`)), ['alive']);
});

test('a script that crashes its engine does not affect a concurrent one', async () => {
    const [crashed, healthy] = await Promise.all([
        run(`let x = []; for (let i = 0; i < 100000; i++) x = [x]; JSON.stringify(x);`),
        run(`await new Promise(r => setTimeout(r, 100)); console.log('alive')`),
    ]);
    assert.equal(crashed.success, false);
    assert.deepEqual([healthy.error, logs(healthy)], [undefined, ['alive']]);
});

test('tampering with built-ins cannot break the host', async () => {
    for (const script of [
        `JSON.stringify = () => 'garbage'`,
        `JSON.stringify = () => '{"assertions":[null,{"passed":"yes"}],"scopes":{"environment":5},"request":{"headers":[null]}}'`,
        `Object.prototype.toJSON = () => { while (true) {} }`,
        `Promise.prototype.then = () => {}; Map.prototype.get = () => { throw 1 }`,
    ]) {
        const r = await run(script);
        assert.ok(Array.isArray(r.assertions));
        assert.ok(r.assertions.every((a: any) => a.passed === false));
    }
    assert.deepEqual(logs(await run(`console.log('alive')`)), ['alive']);
});

test('console output is capped', async () => {
    const r = await run(`for (let i = 0; i < 5000; i++) console.log(i)`);
    assert.ok(r.consoleOutput.length <= 1001);
});

test('aborting stops a waiting script', async () => {
    const controller = new AbortController();
    const pending = run(`await new Promise(r => setTimeout(r, 10000))`, context(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    assert.match((await pending).error!, /cancelled/);
});

// ── pm API ───────────────────────────────────────────────────────

test('variable scopes read, write and unset', async () => {
    const r = await run(`
        console.log(pm.variables.get('same'), pm.variables.get('id'), pm.globals.get('same'), pm.iterationData.get('id'), pm.environment.has('nope'));
        pm.environment.set('obj', { a: 1 }); pm.environment.unset('host');
        pm.collectionVariables.set('n', 5); pm.globals.set('g', true); pm.variables.set('l', 'x');
        console.log(pm.environment.get('obj'), pm.variables.get('l'), JSON.stringify(pm.environment.toObject()));
    `);
    assert.equal(r.error, undefined);
    assert.deepEqual(logs(r), ['env 7 glob 7 false', '{"a":1} x {"same":"env","obj":"{\\"a\\":1}"}']);
    assert.deepEqual(r.mutations, {
        local: [{ operation: 'set', key: 'l', value: 'x' }],
        environment: [{ operation: 'set', key: 'obj', value: '{"a":1}' }, { operation: 'unset', key: 'host' }],
        collection: [{ operation: 'set', key: 'n', value: '5' }],
        global: [{ operation: 'set', key: 'g', value: 'true' }],
    });
});

test('assertions hold as chai properties and as calls', async () => {
    const r = await run(`
        const pass = {
            equal: () => pm.expect(1).to.equal(1),
            not: () => pm.expect(1).to.not.equal(2),
            eql: () => pm.expect({ a: [1, { b: 2 }] }).to.eql({ a: [1, { b: 2 }] }),
            deepEqual: () => pm.expect({ a: 1 }).to.deep.equal({ a: 1 }),
            trueProp: () => pm.expect(true).to.be.true,
            trueCall: () => pm.expect(true).to.be.true(),
            aType: () => pm.expect('s').to.be.a('string'),
            anType: () => pm.expect([]).to.be.an('array'),
            typeCall: () => pm.expect('s').to.be.string(),
            include: () => pm.expect('hello').to.include('ell'),
            property: () => pm.expect({ a: 1 }).to.have.property('a', 1),
            lengthOf: () => pm.expect([1, 2]).to.have.lengthOf(2),
            length: () => pm.expect([1, 2]).to.have.length(2),
            lengthAbove: () => pm.expect([1, 2]).to.have.lengthOf.above(1),
            above: () => pm.expect(3).to.be.above(2),
            least: () => pm.expect(3).to.be.at.least(3),
            oneOf: () => pm.expect(200).to.be.oneOf([200, 201]),
            match: () => pm.expect('abc').to.match(/b/),
            keys: () => pm.expect({ a: 1, b: 2 }).to.have.keys(['a', 'b']),
            members: () => pm.expect([1, 2]).to.have.members([2, 1]),
            empty: () => pm.expect([]).to.be.empty,
            exist: () => pm.expect(0).to.exist,
            nullProp: () => pm.expect(null).to.be.null,
            chained: () => pm.expect({ a: 1 }).to.be.an('object').and.have.property('a'),
            status: () => pm.response.to.have.status(200),
            respOk: () => pm.response.to.be.ok,
            header: () => pm.response.to.have.header('Content-Type'),
            jsonBody: () => pm.response.to.have.jsonBody('token'),
        };
        const fail = {
            trueProp: () => pm.expect(false).to.be.true,
            ok: () => pm.expect(0).to.be.ok,
            exist: () => pm.expect(undefined).to.exist,
            notNull: () => pm.expect(null).to.not.be.null,
            empty: () => pm.expect([1]).to.be.empty,
            aType: () => pm.expect(1).to.be.a('string'),
            eqlMissing: () => pm.expect({ a: undefined }).to.eql({}),
            lengthOf: () => pm.expect([1]).to.have.lengthOf(2),
            members: () => pm.expect([1, 2, 3]).to.have.members([1, 2]),
            status: () => pm.response.to.have.status(404),
            unknown: () => pm.expect(1).to.be.bogus,
            unknownCall: () => pm.expect(1).to.bogus(1),
        };
        for (const k in pass) pm.test('pass ' + k, pass[k]);
        for (const k in fail) pm.test('fail ' + k, fail[k]);
    `);
    assert.equal(r.error, undefined);
    const wrong = Object.entries(outcomes(r)).filter(([name, passed]) => passed !== name.startsWith('pass'));
    assert.deepEqual(wrong, []);
    assert.equal(r.assertions.length, 40);
    assert.match(r.assertions.find((a: any) => a.name === 'fail trueProp')!.error!, /to be true/);
});

test('async tests and callbacks are awaited', async () => {
    const r = await run(`
        pm.test('async pass', async () => { await new Promise(r => setTimeout(r, 10)); pm.expect(1).to.equal(1); });
        pm.test('async fail', async () => { await new Promise(r => setTimeout(r, 10)); pm.expect(1).to.equal(2); });
        setTimeout(() => pm.test('from timer', () => {}), 20);
    `);
    assert.deepEqual(outcomes(r), { 'async pass': true, 'async fail': false, 'from timer': true });
});

test('a thrown error fails the script with partial results', async () => {
    const r = await run(`pm.test('a', () => {}); console.log('x'); throw new Error('boom');`);
    assert.equal(r.success, false);
    assert.equal(r.error, 'Error: boom');
    assert.deepEqual([outcomes(r), logs(r)], [{ a: true }, ['x']]);
    assert.match((await run(`const = 1`)).error!, /SyntaxError/);
    assert.match((await run(`setTimeout(() => { throw new Error('late') }, 1)`)).error!, /late/);
});

test('response helpers', async () => {
    const r = await run(`
        const j = pm.response.json();
        console.log(pm.response.code, pm.response.status, pm.response.responseTime, j.token, pm.response.text().length, pm.response.headers.get('Content-Type'));
    `);
    assert.deepEqual(logs(r), ['200 OK 12 abc 45 application/json']);
    const bad = await run(`pm.response.json()`, context({ response: { ...context().response, body: 'nope' } }));
    assert.match(bad.error!, /not valid JSON/);
});

test('request changes are returned as overrides and do not touch the input', async () => {
    const ctx = context();
    const r = await run(`
        pm.request.addHeader('X-Two', '2'); pm.request.addHeader('X-Line: 3'); pm.request.headers.add({ key: 'X-Four', value: '4' });
        pm.request.headers.upsert({ key: 'x-four', value: '5' }); pm.request.removeHeader('x-old');
        pm.request.url = 'https://example.test/new'; pm.request.method = 'POST'; pm.request.body.raw = '{"b":2}';
    `, ctx);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.requestOverrides!.headers!.map((h: any) => [h.key, h.value, h.enabled]),
        [['X-Two', '2', true], ['X-Line', '3', true], ['X-Four', '5', true]]);
    assert.equal(r.requestOverrides!.url, 'https://example.test/new');
    assert.equal(r.requestOverrides!.method, 'POST');
    assert.deepEqual(r.requestOverrides!.body, { type: 'json', raw: '{"b":2}' });
    assert.equal(ctx.request.headers.length, 1);
    assert.equal(ctx.request.body.raw, '{"a":1}');
});

test('invalid request changes are rejected by the host', async () => {
    const r = await run(`pm.request.method = 'EVIL'; pm.request.url = { toString: null }; pm.request.body = 5;`);
    assert.equal(r.requestOverrides!.method, 'GET');
    assert.equal(r.requestOverrides!.url, 'https://example.test/{{path}}');
    assert.deepEqual(r.requestOverrides!.body, { type: 'json', raw: '{"a":1}' });
});

test('pm.sendRequest supports await, callbacks, bodies and errors', async () => {
    const sent: any[] = [];
    const r = await run(`
        const res = await pm.sendRequest({ url: 'https://a.test', method: 'POST', header: { A: 'b' },
            body: { mode: 'urlencoded', urlencoded: [{ key: 'grant', value: 'x' }, { key: 'off', value: 'y', disabled: true }] } });
        console.log(res.code, res.json().ok, res.headers.get('X-R'));
        pm.sendRequest('https://b.test', (err, res2) => { pm.test('callback', () => pm.expect(res2.code).to.equal(200)); });
        pm.sendRequest('https://fail.test', (err, res3) => console.log(err.message, res3));
        try { await pm.sendRequest('https://fail.test'); } catch (e) { console.log('caught', e.message); }
    `, context(), {
        sendRequest: async (config: any) => {
            sent.push(config);
            if (config.url.includes('fail')) throw new Error('refused');
            return { status: 200, statusText: 'OK', headers: { 'x-r': 'v' }, body: '{"ok":true}', time: 1, size: 1, contentType: '' };
        },
    });
    assert.equal(r.error, undefined);
    assert.deepEqual(logs(r), ['200 true v', 'refused null', 'caught refused']);
    assert.deepEqual(outcomes(r), { callback: true });
    assert.equal(sent[0].body.type, 'x-www-form-urlencoded');
    assert.deepEqual(sent[0].body.urlencoded.map((f: any) => [f.key, f.value, f.enabled]), [['grant', 'x', true], ['off', 'y', false]]);
    assert.deepEqual(sent[0].headers.map((h: any) => [h.key, h.value]), [['A', 'b']]);
});

test('setNextRequest is reported', async () => {
    assert.equal((await run(`pm.execution.setNextRequest('B')`)).nextRequest, 'B');
    assert.equal((await run(`pm.execution.setNextRequest(null)`)).nextRequest, null);
    assert.equal((await run(`1`)).nextRequest, undefined);
});

test('base64, uuid, cookies and unicode', async () => {
    const cookies = { get: (_: string, n: string) => (n === 'sid' ? { name: 'sid', value: 'v' } : undefined), getAll: () => [], set() {}, clear() {} };
    const r = await run(`
        console.log(btoa('hi'), atob('aGk='), /^[0-9a-f-]{36}$/.test(crypto.randomUUID()));
        console.log(pm.cookies.get('sid'), pm.cookies.has('no'), 'سلام 🌍');
    `, context({ cookies }));
    assert.deepEqual(logs(r), ['aGk= hi true', 'v false سلام 🌍']);
});
