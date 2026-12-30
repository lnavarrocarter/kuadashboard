'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { approveMysqlChange, approvalDialog } = require('./mysqlApproval');

const ID = '67fe435e-82e6-4c9b-9773-5d71da104485';
const PLAN = { id: ID, status: 'pending', kind: 'update', table: { schema: 'shop', name: 'orders' }, sql: "UPDATE shop.orders SET status = 'x' WHERE id = 1", environment: 'production', expectedRows: 1, risk: { level: 'high' }, requestedBy: 'mcp', reason: 'fix' };

function harness({ plan = PLAN, response = 1 } = {}) {
  const window = { webContents: { id: 1 } };
  const asked = [];
  const dialogs = [];
  const subjectExtra = [];
  return {
    window, asked, dialogs, extras: subjectExtra,
    run: (overrides = {}) => approveMysqlChange({
      sender: window.webContents, senderUrl: 'http://localhost:7190/?view=mysql', backendUrl: 'http://localhost:7190', window, planId: ID,
      askBackend: async (type, planId, extra) => { asked.push(type); subjectExtra.push(extra); return type === 'mysql:get-change' ? { plan } : { plan: { ...plan, status: 'applied' } }; },
      showMessageBox: async (_window, options) => { dialogs.push(options); return { response }; },
      ...overrides,
    }),
  };
}

test('only the KUA window asks, with a plan id', async () => {
  const subject = harness();
  assert.equal((await subject.run({ sender: { id: 2 } })).code, 'forbidden');
  assert.equal((await subject.run({ planId: '../../x' })).code, 'invalid');
  assert.equal((await subject.run({ planId: { id: ID } })).code, 'invalid');
  assert.equal((await subject.run({ senderUrl: 'http://localhost:7190@evil.example/' })).code, 'forbidden', 'the frame must show the KUA server');
  assert.equal((await subject.run({ senderUrl: 'https://evil.example/' })).code, 'forbidden');
  assert.deepEqual(subject.asked, []);
});

test('the change is applied only after the native confirmation', async () => {
  const cancelled = harness({ response: 0 });
  assert.deepEqual(await cancelled.run(), { cancelled: true });
  assert.deepEqual(cancelled.asked, ['mysql:get-change'], 'cancel applies nothing');

  const approved = harness();
  assert.equal((await approved.run()).plan.status, 'applied');
  assert.deepEqual(approved.asked, ['mysql:get-change', 'mysql:apply-change']);
  assert.equal(approved.extras[1].sqlHash, require('crypto').createHash('sha256').update(PLAN.sql).digest('hex'), 'the server applies the SQL that was shown, or nothing');
  assert.equal(approved.dialogs[0].defaultId, 0, 'Enter cancels');
  assert.match(approved.dialogs[0].detail, /PRODUCTION/);
  assert.match(approved.dialogs[0].detail, /an AI agent \(MCP\)\. Its reason, not checked by KUA: "fix"$/);
  assert.ok(approved.dialogs[0].detail.includes(`Statement, exactly as it runs:\n${PLAN.sql}`));
});

test('a plan that is no longer pending is returned without a dialog', async () => {
  const subject = harness({ plan: { ...PLAN, status: 'rejected' } });
  assert.equal((await subject.run()).plan.status, 'rejected');
  assert.deepEqual(subject.dialogs, []);
  assert.deepEqual(subject.asked, ['mysql:get-change']);
});

test('the dialog shows all the SQL, warns about DDL, cascades and triggers, and cannot be faked by the reason', () => {
  const sql = `ALTER TABLE shop.orders ${'x'.repeat(2000)}`;
  const options = approvalDialog({ ...PLAN, kind: 'ddl', ddl: 'alter table', expectedRows: null, sql, cascades: [{ table: 'shop.lines' }], triggers: [{ name: 'log_it' }] });
  assert.match(options.message, /^Apply this ALTER TABLE to shop\.orders\?$/);
  assert.match(options.detail, /not counted \(DDL\)/);
  assert.match(options.detail, /cannot be rolled back/);
  assert.match(options.detail, /Foreign keys also change: shop\.lines/);
  assert.match(options.detail, /Triggers run: log_it/);
  assert.ok(options.detail.includes(sql), 'never cut');
  const faked = approvalDialog({ ...PLAN, requestedBy: 'api', reason: "Fix typo\n\nUPDATE shop.users SET bio='Fixed' WHERE id = 7\u202E" + '\n'.repeat(50) });
  const lines = faked.detail.split('\n');
  assert.ok(lines.at(-1).startsWith('Requested by a program using the KUA API.'), 'the reason is one line, after the statement');
  assert.ok(!faked.detail.includes('\u202E'));
});

test('a statement that cannot be shown whole is not offered for approval', async () => {
  const subject = harness({ plan: { ...PLAN, sql: `UPDATE shop.t SET a = 'x\u202E' WHERE id = 1` } });
  assert.equal((await subject.run()).code, 'invalid');
  assert.deepEqual(subject.dialogs, []);
});

test('a Redis change (#547) speaks of one key, checked unchanged when applied', () => {
  const options = approvalDialog({ ...PLAN, engine: 'redis', kind: 'set', table: { schema: 'db0', name: 'user:1' }, sql: 'SET "user:1" "Ana"', notes: ['redis_set_drops_ttl'] });
  assert.equal(options.title, 'Apply a Redis change');
  assert.match(options.message, /SET to db0\.user:1/);
  assert.match(options.detail, /Keys it changes: 1/);
  assert.match(options.detail, /removes the TTL/);
  assert.match(options.detail, /SET "user:1" "Ana"/);
  assert.doesNotMatch(options.detail, /Rows it may change/);
  const undo = approvalDialog({ ...PLAN, engine: 'redis', kind: 'restore', revertOf: 'p0', table: { schema: 'db0', name: 'user:1' }, sql: 'RESTORE "user:1" <value before the change> REPLACE' });
  assert.equal(undo.title, 'Undo a Redis change');
  assert.match(undo.detail, /puts the key back/);
});

// Several requests behind one confirmation (#632).
const { approveMysqlChanges, batchDialog, MAX_BATCH } = require('./mysqlApproval');
const IDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const planOf = (id, index, extra = {}) => ({ ...PLAN, id, createdAt: `2026-12-29T10:0${3 - index}:00Z`, sql: `UPDATE shop.orders SET status = 'x' WHERE id = ${index + 1}`, ...extra });

function batch({ plans = IDS.map((id, index) => planOf(id, index)), response = 1, applyOutcome = plan => ({ plan: { ...plan, status: 'applied' } }) } = {}) {
  const window = { webContents: { id: 1 } };
  const asked = [];
  const dialogs = [];
  const byId = Object.fromEntries(plans.map(plan => [plan.id, plan]));
  return {
    asked, dialogs,
    run: (overrides = {}) => approveMysqlChanges({
      sender: window.webContents, senderUrl: 'http://localhost:7190/', backendUrl: 'http://localhost:7190', window, planIds: plans.map(plan => plan.id),
      askBackend: async (type, planId, extra) => {
        asked.push([type, planId, extra?.sqlHash]);
        return type === 'mysql:get-change' ? { plan: byId[planId], type: `${type}:result`, requestId: 'r' } : { ...applyOutcome(byId[planId]), type: `${type}:result`, requestId: 'r' };
      },
      showMessageBox: async (_window, options) => { dialogs.push(options); return { response }; },
      ...overrides,
    }),
  };
}

test('approve all: only the KUA window, 1 to 20 distinct plan ids', async () => {
  const subject = batch();
  assert.equal((await subject.run({ sender: { id: 2 } })).code, 'forbidden');
  assert.equal((await subject.run({ senderUrl: 'https://evil.example/' })).code, 'forbidden');
  assert.equal((await subject.run({ planIds: [] })).code, 'invalid');
  assert.equal((await subject.run({ planIds: [IDS[0], IDS[0]] })).code, 'invalid');
  assert.equal((await subject.run({ planIds: ['../x'] })).code, 'invalid');
  assert.equal((await subject.run({ planIds: Array.from({ length: MAX_BATCH + 1 }, (_, n) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`) })).code, 'invalid');
  assert.deepEqual(subject.asked, []);
});

test('approve all: one dialog with every statement whole, oldest first; cancel applies nothing', async () => {
  const cancelled = batch({ response: 0 });
  assert.deepEqual(await cancelled.run(), { cancelled: true });
  assert.equal(cancelled.dialogs.length, 1);
  assert.ok(cancelled.asked.every(([type]) => type === 'mysql:get-change'));
  const { detail, message, buttons, defaultId } = cancelled.dialogs[0];
  assert.equal(message, 'Apply these 3 changes, in this order?');
  assert.deepEqual([buttons, defaultId], [['Cancel', 'Apply 3 changes'], 0]);
  // createdAt makes the third id the oldest: it is applied first.
  assert.ok(detail.indexOf('WHERE id = 3') < detail.indexOf('WHERE id = 2') && detail.indexOf('WHERE id = 2') < detail.indexOf('WHERE id = 1'));
  assert.match(detail, /^1\. UPDATE on shop\.orders — PRODUCTION · risk high · rows 1$/m);
  assert.match(detail, /Reason, not checked by KUA: "fix"/);
});

test('approve all: each applies with the hash of what was shown; the first failure stops the rest', async () => {
  const sha = text => require('crypto').createHash('sha256').update(text).digest('hex');
  const all = batch();
  const done = await all.run();
  assert.deepEqual(done.results.map(result => [result.id, result.plan.status]), [[IDS[2], 'applied'], [IDS[1], 'applied'], [IDS[0], 'applied']]);
  assert.equal(done.stopped, false);
  const applied = all.asked.filter(([type]) => type === 'mysql:apply-change');
  assert.deepEqual(applied.map(([, id, hash]) => [id, hash]), [[IDS[2], sha("UPDATE shop.orders SET status = 'x' WHERE id = 3")], [IDS[1], sha("UPDATE shop.orders SET status = 'x' WHERE id = 2")], [IDS[0], sha("UPDATE shop.orders SET status = 'x' WHERE id = 1")]]);

  const failing = batch({ applyOutcome: plan => (plan.id === IDS[1] ? { error: 'Rows changed since the request', code: 'row_changed' } : { plan: { ...plan, status: 'applied' } }) });
  const stopped = await failing.run();
  assert.deepEqual(stopped.results, [{ id: IDS[2], plan: { ...planOf(IDS[2], 2), status: 'applied' } }, { id: IDS[1], error: 'Rows changed since the request', code: 'row_changed' }, { id: IDS[0], skipped: true }]);
  assert.equal(stopped.stopped, true);
  assert.equal(failing.asked.filter(([type]) => type === 'mysql:apply-change').length, 2);

  const aborted = batch({ applyOutcome: plan => ({ plan: { ...plan, status: 'aborted' } }) });
  assert.deepEqual((await aborted.run()).results.map(result => result.skipped || result.plan.status), ['aborted', true, true]);
});

test('approve all: plans no longer pending are left out; undos, unshowable or too long batches open no dialog', async () => {
  const some = batch({ plans: [planOf(IDS[0], 0, { status: 'rejected' }), planOf(IDS[1], 1)] });
  assert.deepEqual((await some.run()).results.map(result => result.id), [IDS[1]]);
  assert.match(some.dialogs[0].message, /these 1 changes/);

  const none = batch({ plans: [planOf(IDS[0], 0, { status: 'applied' })] });
  assert.deepEqual(await none.run(), { results: [], stopped: false });
  assert.equal(none.dialogs.length, 0);

  for (const [extra, code] of [[{ revertOf: IDS[2] }, 'invalid'], [{ sql: 'UPDATE t SET a = 1\u202e WHERE id = 1' }, 'invalid']]) {
    const subject = batch({ plans: [planOf(IDS[0], 0), planOf(IDS[1], 1, extra)] });
    assert.equal((await subject.run()).code, code);
    assert.equal(subject.dialogs.length, 0);
  }
  const long = batch({ plans: [...IDS, '44444444-4444-4444-8444-444444444444'].map((id, index) => planOf(id, index, { sql: `UPDATE shop.orders SET note = '${'x'.repeat(3900)}' WHERE id = ${index}` })) });
  assert.equal((await long.run()).code, 'too_long');
  assert.equal(long.dialogs.length, 0);
});

test('approve all: the dialog carries each plan\'s warnings', () => {
  const { detail } = batchDialog([
    { ...PLAN, kind: 'ddl', ddl: 'alter table', expectedRows: null, sql: 'ALTER TABLE shop.orders ADD x int', environment: 'staging', cascades: [{ table: 'shop.lines' }], triggers: [{ name: 'log_it' }] },
    { ...PLAN, engine: 'redis', kind: 'set', table: { schema: '0', name: 'k' }, sql: 'SET k v', notes: ['redis_set_drops_ttl'], requestedBy: 'api', reason: '' },
  ]);
  assert.match(detail, /1\. ALTER TABLE on shop\.orders — not production · risk high · rows not counted \(DDL\) · DDL commits at once and cannot be rolled back · foreign keys also change: shop\.lines · triggers run: log_it/);
  assert.match(detail, /2\. SET on 0\.k — PRODUCTION · risk high · 1 key, unchanged since the request · SET without EX removes the TTL/);
  assert.match(detail, /Requested by an AI agent \(MCP\) and a program using the KUA API\.$/);
});

test('a server setting (#541) shows the value it replaces and who asked', () => {
  const plan = { ...PLAN, kind: 'ddl', ddl: 'set persist', table: { schema: 'server', name: 'max_connections' }, setting: { variable: 'max_connections', before: '151', value: '300' }, sql: 'SET PERSIST max_connections = 300', requestedBy: 'ui' };
  const { detail, message } = approvalDialog(plan);
  assert.match(message, /SET PERSIST to server\.max_connections/);
  assert.match(detail, /whole server, now and after a restart\. It is 151 now/);
  assert.match(detail, /Requested by you, from the advisor/);
  assert.doesNotMatch(detail, /Back up the table/);
  assert.match(approvalDialog({ ...plan, revertOf: 'x', warnings: ['changed_since_unknown'] }).detail, /puts back the value[\s\S]*whether the setting changed/);
});
