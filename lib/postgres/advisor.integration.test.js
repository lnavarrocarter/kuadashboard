'use strict';
// The PostgreSQL advisor and workload sample (#546) against real servers. Skipped unless
// KUA_POSTGRES_IT names them as name=host:port, with the postgres password in KUA_POSTGRES_IT_PASSWORD.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Client } = require('pg');
const { createPostgresClient } = require('./client');
const { evaluatePostgresAdvisor, readPostgresAdvisorFacts } = require('./advisor');
const { POSTGRES_COUNTERS, readPostgresWorkloadSample } = require('./workload');
const { summarizeWorkload } = require('../mysql/workload');

const SERVERS = String(process.env.KUA_POSTGRES_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_POSTGRES_IT_PASSWORD || '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function asRoot(server, statements) {
  const client = new Client({ host: server.host, port: server.port, user: 'postgres', password: ROOT_PASSWORD, database: 'postgres' });
  await client.connect();
  try {
    const results = [];
    for (const sql of statements) results.push(await client.query(sql));
    return results;
  } finally { await client.end(); }
}

for (const server of SERVERS) {
  test(`PostgreSQL advisor and workload against ${server.name}, with pg_monitor only`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_adv_${suffix}`;
    const reader = `kua_adv_ro_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    try {
      await asRoot(server, [
        `CREATE SCHEMA ${schema}`,
        `CREATE TABLE ${schema}.events (id int, kind text, at timestamptz) WITH (autovacuum_enabled = false)`,
        `CREATE INDEX events_kind ON ${schema}.events (kind)`,
        `CREATE INDEX events_kind_at ON ${schema}.events (kind, at)`,
        `INSERT INTO ${schema}.events SELECT n, 'k' || (n % 10), now() FROM generate_series(1, 30000) n`,
        `DELETE FROM ${schema}.events WHERE id <= 20000`,
        `CREATE SEQUENCE ${schema}.tickets AS smallint`,
        `SELECT setval('${schema}.tickets', 30000)`,
        `CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`,
        `GRANT pg_monitor TO ${reader}`,
        `GRANT USAGE ON SCHEMA ${schema} TO ${reader}`,
        `GRANT SELECT ON SEQUENCE ${schema}.tickets TO ${reader}`,
      ]);
      const client = createPostgresClient({ host: server.host, port: server.port, user: reader, password, tls: 'off', database: 'postgres' });

      // Table statistics reach the shared counters shortly after the transaction ends.
      let facts;
      for (let tries = 0; tries < 20; tries++) {
        facts = await readPostgresAdvisorFacts(client.session);
        const events = facts.tables.value.find(table => table.schema === schema);
        if (Number(events?.deadRows) >= 20000) break;
        await sleep(500);
      }
      assert.equal(facts.server.engine, 'postgres');
      const report = evaluatePostgresAdvisor({ facts, schemas: [schema] });
      const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
      assert.deepEqual(byId.redundant_index.items.map(item => [item.index, item.coveredBy]), [['events_kind', 'events_kind_at']]);
      assert.deepEqual(byId.pg_no_primary_key.items.map(item => item.table), ['events']);
      assert.deepEqual(byId.pg_dead_rows.suggestions, [`VACUUM (ANALYZE) "${schema}"."events"`]);
      assert.deepEqual(byId.pg_autovacuum_off.items.map(item => item.table), ['events']);
      assert.deepEqual(byId.pg_sequence_near_max.items.map(item => item.sequence), ['tickets']);
      assert.ok(!JSON.stringify(report).includes("'k"), 'no row values');

      const first = await readPostgresWorkloadSample(client.session);
      await asRoot(server, [`SELECT count(*) FROM ${schema}.events`]);
      const second = await readPostgresWorkloadSample(client.session);
      assert.ok(Number(second.status.questions) >= Number(first.status.questions));
      assert.ok(second.tables.some(table => table.schema === schema && table.name === 'events'));
      assert.ok(['statements_off', null, 'forbidden'].includes(second.digestsReason));
      const summary = summarizeWorkload({
        samples: [first, second].map((sample, index) => ({ takenAt: index * 300000, uptime: Number(sample.status.uptime), status: sample.status, variables: sample.variables })),
        digests: [], tables: [],
      }, { counters: POSTGRES_COUNTERS });
      assert.equal(summary.enough, true);
      assert.ok(summary.counters.questions >= 1);
    } finally {
      await asRoot(server, [`DROP SCHEMA IF EXISTS ${schema} CASCADE`, `DROP OWNED BY ${reader}`, `DROP ROLE IF EXISTS ${reader}`]).catch(() => asRoot(server, [`DROP SCHEMA IF EXISTS ${schema} CASCADE`, `DROP ROLE IF EXISTS ${reader}`]));
    }
  });
}
