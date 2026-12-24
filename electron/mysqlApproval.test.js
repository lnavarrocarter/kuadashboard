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
