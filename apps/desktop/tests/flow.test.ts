/**
 * Linear flows: extraction, engine, storage and wiring.
 * Run with: npm run test:unit (from apps/desktop)
 */
import '../features/support/db-mock';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Loaded with require so the electron/database mocks above are already installed.
const { extractValue } = require('../src/main/runtime/flow-extract');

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
