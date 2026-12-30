'use strict';
// Workload history and advisor (#541) against real servers. Skipped unless KUA_MYSQL_IT names them
// (see changes.integration.test.js). It creates and drops its own schema and user on each server.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMysqlClient } = require('./client');
const { ApmDatabase } = require('../apm/database');
const { createWorkloadStore, readWorkloadSample, summarizeWorkload } = require('./workload');
const { evaluateAdvisor, indexTables, readAdvisorFacts } = require('./advisor');

const SERVERS = String(process.env.KUA_MYSQL_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '';
const insecureConnect = options => require('mysql2/promise').createConnection({ ...options, ssl: { rejectUnauthorized: false } });

async function asRoot(server, statements) {
  const connection = await insecureConnect({ host: server.host, port: server.port, user: 'root', password: ROOT_PASSWORD });
  try {
    const results = [];
    for (const sql of statements) results.push((await connection.query(sql))[0]);
    return results;
  } finally { await connection.end(); }
}

for (const server of SERVERS) {
  test(`workload and advisor against ${server.name}`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_wl_${suffix}`;
    const reader = `kua_wl_ro_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-wl-it-'));
    const database = new ApmDatabase({ filePath: path.join(dir, 'apm.sqlite3') });
    try {
      await asRoot(server, [
        `CREATE DATABASE ${schema}`,
        `CREATE TABLE ${schema}.orders (id INT PRIMARY KEY AUTO_INCREMENT, customer_id INT, status VARCHAR(20), note VARCHAR(40), KEY by_customer (customer_id), KEY by_customer_status (customer_id, status)) ENGINE=InnoDB`,
        `CREATE TABLE ${schema}.nokey (a INT, b INT) ENGINE=InnoDB`,
        `INSERT INTO ${schema}.orders (customer_id, status, note) SELECT seq % 50, IF(seq % 3, 'open', 'paid'), 'secret-note' FROM (SELECT a.n * 10 + b.n AS seq FROM (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, (SELECT 0 n UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b) s`,
        `CREATE USER '${reader}'@'%' IDENTIFIED BY '${password}'`,
        `GRANT PROCESS ON *.* TO '${reader}'@'%'`,
        `GRANT SELECT ON performance_schema.* TO '${reader}'@'%'`,
        `GRANT REFERENCES ON ${schema}.* TO '${reader}'@'%'`,
      ]);
      const client = createMysqlClient({ host: server.host, port: server.port, user: reader, password, tls: 'verify', policy: { level: 1 } }, { connect: insecureConnect });
      const store = createWorkloadStore(database.db);
      const t0 = Date.now();
      store.save('it', await readWorkloadSample(client.session), t0);
      // Load: a scan without an index, many times.
      await asRoot(server, Array.from({ length: 30 }, (_, n) => `SELECT COUNT(*) FROM ${schema}.orders WHERE note = 'x${n}'`));
      const second = await readWorkloadSample(client.session);
      store.save('it', second, t0 + 5 * 60 * 1000);
      assert.ok(second.tables.some(table => table.schema === schema && table.name === 'orders'));
      const summary = summarizeWorkload(store.read('it', { from: t0 - 1, to: t0 + 10 * 60 * 1000 }));
      assert.equal(summary.enough, true);
      assert.ok(summary.counters.questions >= 0);
      assert.ok(!JSON.stringify(store.read('it', { from: 0, to: Date.now() * 2 })).includes('secret-note'), 'no value is stored');
      const performanceSchema = !second.digestsReason;
      if (performanceSchema) {
        const scan = summary.digests.find(digest => digest.schema === null || digest.text.includes('note'));
        assert.ok(scan, 'the scan shows as a digest');
        assert.ok(!scan.text.includes("'x"), 'its text is normalized');
      } else assert.equal(second.digestsReason, 'performance_schema_off');

      const facts = await readAdvisorFacts(client.session, { tables: indexTables(summary) });
      const report = evaluateAdvisor({ facts, workload: summary });
      const ids = report.findings.map(item => item.id);
      assert.ok(ids.includes('redundant_index'));
      assert.ok(report.findings.find(item => item.id === 'redundant_index').items.some(item => item.index === 'by_customer' && item.coveredBy === 'by_customer_status'));
      assert.ok(report.findings.find(item => item.id === 'no_primary_key').items.some(item => item.table === 'nokey'));
      if (performanceSchema) {
        assert.ok(ids.includes('full_scan_query'), `findings: ${ids.join(', ')}`);
        // From the server's own normalized text to an index a request accepts (#541, stage 3).
        const suggested = report.findings.find(item => item.id === 'full_scan_query').suggestions;
        assert.ok(suggested.includes(`CREATE INDEX \`idx_note\` ON \`${schema}\`.\`orders\` (\`note\`) ALGORITHM=INPLACE LOCK=NONE`), `suggested: ${suggested.join('; ')}`);
      }
      else assert.ok(ids.includes('performance_schema_off'));
      assert.equal(facts.staleStatistics.available, true);
      assert.ok(!JSON.stringify(report).includes('secret-note'));
    } finally {
      database.close();
      fs.rmSync(dir, { recursive: true, force: true });
      await asRoot(server, [`DROP DATABASE IF EXISTS ${schema}`, `DROP USER IF EXISTS '${reader}'@'%'`]).catch(() => {});
    }
  });
}

if (!SERVERS.length) test('MySQL workload integration tests (set KUA_MYSQL_IT to run them)', { skip: true }, () => {});
