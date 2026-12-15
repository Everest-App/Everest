import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { compareStep as compareStepTyped } from '../src/main/utils/response-diff';

const compareStep: any = compareStepTyped;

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
