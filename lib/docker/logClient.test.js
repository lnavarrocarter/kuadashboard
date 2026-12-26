'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDockerLogClient, isContainerGroup } = require('./logClient');

/** Docker's multiplexed frames: 8-byte header (stream, size) + payload. */
const frame = (stream, text) => {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream === 'stderr' ? 2 : 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const LINES = [
  ['stdout', '2026-12-26T10:00:00.123456789Z \x1b[32mGET /health 200\x1b[0m\n'],
  ['stderr', '2026-12-26T10:30:00.000000000Z ERROR connect ECONNREFUSED 10.0.0.5:5432\n'],
  ['stderr', '2026-12-26T10:30:00.000000000Z ERROR connect ECONNREFUSED 10.0.0.5:5432\n'],
  ['stdout', '2026-12-26T17:00:00.000000000Z GET /orders 200\n'],
];

function fakeHost({ tooBigAbove = Infinity } = {}) {
  const reads = [];
  const read = async (name, input) => {
    if (name === 'container') {
      if (input.id !== 'shop-api-1') throw Object.assign(new Error('No such container'), { kind: 'not_found' });
      return { Id: 'abc123', Config: { Tty: false } };
    }
    reads.push([input.since, input.until]);
    const from = input.since * 1000;
    const to = input.until * 1000;
    const picked = LINES.filter(([, text]) => { const at = Date.parse(text.slice(0, 30)); return at >= from && at < to; });
    if (picked.length > tooBigAbove) throw Object.assign(new Error('The Docker host answered more than KUA reads'), { kind: 'failed' });
    return { body: Buffer.concat(picked.map(([stream, text]) => frame(stream, text))) };
  };
  return { reads, open: async () => ({ session: fn => fn(read) }) };
}

test('container logs page by 6 h windows, without colours or framing, with stable ids', async () => {
  const host = fakeHost();
  const client = createDockerLogClient(host.open);
  const startTime = Date.parse('2026-12-26T09:00:00Z');
  const endTime = Date.parse('2026-12-26T18:00:00Z');
  const first = await client.send({ input: { logGroupName: 'shop-api-1', startTime, endTime } });
  assert.deepEqual(first.events.map(event => event.message), ['GET /health 200', 'ERROR connect ECONNREFUSED 10.0.0.5:5432', 'ERROR connect ECONNREFUSED 10.0.0.5:5432']);
  assert.equal(first.events[1].logStreamName, 'shop-api-1/stderr');
  assert.notEqual(first.events[1].eventId, first.events[2].eventId, 'the same line twice is two events');
  assert.equal(first.nextToken, String(startTime + 6 * 3600000));
  const second = await client.send({ input: { logGroupName: 'shop-api-1', startTime, endTime, nextToken: first.nextToken } });
  assert.deepEqual(second.events.map(event => event.message), ['GET /orders 200']);
  assert.equal(second.nextToken, undefined);
  const again = await client.send({ input: { logGroupName: 'shop-api-1', startTime, endTime } });
  assert.deepEqual(again.events.map(event => event.eventId), first.events.map(event => event.eventId));
});

test('a window too big for one read is split; a missing container is ResourceNotFound', async () => {
  const host = fakeHost({ tooBigAbove: 2 });
  const client = createDockerLogClient(host.open);
  const page = await client.send({ input: { logGroupName: 'shop-api-1', startTime: Date.parse('2026-12-26T09:00:00Z'), endTime: Date.parse('2026-12-26T15:00:00Z') } });
  assert.equal(page.events.length, 3);
  assert.ok(host.reads.length > 2);
  await assert.rejects(client.send({ input: { logGroupName: 'gone' } }), { name: 'ResourceNotFoundException' });
  await assert.rejects(client.send({ input: { logGroupName: '../etc' } }), { name: 'ResourceNotFoundException' });
  assert.equal(isContainerGroup('shop-api-1'), true);
});
