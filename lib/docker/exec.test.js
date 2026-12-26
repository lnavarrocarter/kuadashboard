'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createDemuxer, createDockerShell } = require('./exec');

const frame = (type, text) => {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

test('the demuxer splits stdout and stderr frames, also across chunks', () => {
  const seen = [];
  const feed = createDemuxer((stream, text) => seen.push([stream, text]));
  const bytes = Buffer.concat([frame(1, 'hello\n'), frame(2, 'oops\n'), frame(1, 'bye')]);
  feed(bytes.subarray(0, 5));
  feed(bytes.subarray(5, 17));
  feed(bytes.subarray(17));
  assert.deepEqual(seen, [['out', 'hello\n'], ['err', 'oops\n'], ['out', 'bye']]);
});

function fakeHost({ running = true } = {}) {
  const socket = new PassThrough();
  const written = [];
  socket.write = chunk => { written.push(String(chunk)); return true; };
  const calls = { closed: 0, shell: null };
  const client = {
    read: async (name, { id }) => (name === 'container' ? { Id: 'abc123', Name: `/${id}`, State: { Running: running } } : null),
    shell: async id => { calls.shell = id; return { socket, head: frame(1, '$ '), exitCode: async () => 0 }; },
    close: () => { calls.closed++; },
  };
  return { client, socket, written, calls };
}

test('a shell starts in the running container, relays stdin and output, and reports how it ended', async () => {
  const host = fakeHost();
  const sent = [];
  const shell = createDockerShell({ open: async () => host.client, container: 'shop-api-1', send: m => sent.push(m) });
  await shell.message(JSON.stringify({ action: 'start' }));
  assert.equal(host.calls.shell, 'abc123');
  assert.deepEqual(sent.slice(0, 2), [{ type: 'out', data: '$ ' }, { type: 'connected', container: 'shop-api-1' }]);
  shell.message(JSON.stringify({ action: 'stdin', data: 'ls\n' }));
  assert.deepEqual(host.written, ['ls\n']);
  host.socket.emit('data', frame(2, 'ls: denied\n'));
  assert.deepEqual(sent.at(-1), { type: 'err', data: 'ls: denied\n' });
  host.socket.emit('close');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.at(-1), { type: 'done', code: 0 });
  assert.equal(host.calls.closed, 1);
})

test('a stopped container gets no shell', async () => {
  const host = fakeHost({ running: false });
  const sent = [];
  const shell = createDockerShell({ open: async () => host.client, container: 'db', send: m => sent.push(m) });
  await shell.message(JSON.stringify({ action: 'start' }));
  assert.equal(host.calls.shell, null);
  assert.match(sent[0].data, /not running/);
  assert.equal(host.calls.closed, 1);
});
