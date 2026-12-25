'use strict';
/**
 * DynamoDB Local, level 3 (#550). Runs when KUA_DYNAMO_IT names the endpoint, as CI does:
 *   KUA_DYNAMO_IT=http://127.0.0.1:38000 node --test lib/dynamodb/changes.integration.test.js
 * An agent proposes putItem, updateItem and deleteItem; each is approved by hash, applied with the
 * write profile on the exact item shown, aborted when the item changed, and undone.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const endpoint = process.env.KUA_DYNAMO_IT;

test('DynamoDB Local level 3: putItem, updateItem and deleteItem approved by hash, aborted when the item changes, and undone', { skip: !endpoint && 'set KUA_DYNAMO_IT to run' }, async () => {
  const { DynamoDBClient, CreateTableCommand, DeleteTableCommand, GetItemCommand, PutItemCommand, UpdateItemCommand } = require('@aws-sdk/client-dynamodb');
  const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
  const { createDynamoClient } = require('./client');
  const { createMysqlChanges, memoryStore, sha256 } = require('../mysql/changes');
  const { memoryUndoStore } = require('../mysql/undoStore');
  const credentials = { accessKeyId: 'kuaintegration', secretAccessKey: 'kuaintegration' };
  const admin = new DynamoDBClient({ region: 'us-east-1', credentials, endpoint });
  const name = `kua_it_changes_${Date.now()}`;
  await admin.send(new CreateTableCommand({
    TableName: name, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'N' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  }));
  const item = async key => {
    const answer = await admin.send(new GetItemCommand({ TableName: name, Key: marshall(key), ConsistentRead: true }));
    return answer.Item ? unmarshall(answer.Item) : null;
  };
  await admin.send(new PutItemCommand({ TableName: name, Item: marshall({ pk: 'user#1', sk: 1, email: 'ana@example.com', plan: 'free', visits: 3, tags: ['a', 'b'], profile: { city: 'Lima' } }) }));
  try {
    const resolved = [];
    const profile = {
      engine: 'dynamodb', aws: { profile: 'reader', endpoint }, writer: { user: 'writer', awsProfile: 'writer' }, maskColumns: [],
      policy: { level: 3, id: 'request-writes', production: false, writeApproval: 'kua-ui' },
    };
    const createClient = p => createDynamoClient(p, { resolveAwsConfig: async id => { resolved.push(id); return { region: 'us-east-1', credentials }; } });
    const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient, store: memoryStore(), undo: memoryUndoStore() });
    const approve = async plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) });

    // updateItem: before and after, masked, with its cost; written with the write profile.
    const update = await changes.preview({ profileId: 'd', sql: `updateItem("${name}", {"pk": "user#1", "sk": 1}, {"set": {"plan": "pro", "email": "ana@new.example"}, "remove": ["tags"], "add": {"visits": 1}})`, actor: 'mcp' });
    assert.equal(update.engine, 'dynamodb');
    assert.equal(update.dynamo.cost.billing, 'local');
    const after = Object.fromEntries(update.dryRun.after.rows);
    assert.deepEqual([after.plan, after.visits, after.email, after.tags], ['pro', '4', '[masked]', undefined]);
    assert.ok(!JSON.stringify(update).includes('ana@example.com'), 'the agent never sees the stored email');
    assert.ok(resolved.every(id => id === 'writer'), 'changes are read and written with the write profile');
    const updated = await approve(update);
    assert.equal(updated.status, 'applied', updated.error);
    assert.deepEqual(await item({ pk: 'user#1', sk: 1 }), { pk: 'user#1', sk: 1, email: 'ana@new.example', plan: 'pro', visits: 4, profile: { city: 'Lima' } });

    // Undo: the item as it was, tags and all.
    const undone = await approve(await changes.revert(update.id));
    assert.equal(undone.status, 'applied', undone.error);
    assert.deepEqual(await item({ pk: 'user#1', sk: 1 }), { pk: 'user#1', sk: 1, email: 'ana@example.com', plan: 'free', visits: 3, tags: ['a', 'b'], profile: { city: 'Lima' } });

    // Written between the request and the approval: aborted, nothing written.
    const stale = await changes.preview({ profileId: 'd', sql: `updateItem("${name}", {"pk": "user#1", "sk": 1}, {"set": {"plan": "team"}})`, actor: 'mcp' });
    await admin.send(new UpdateItemCommand({ TableName: name, Key: marshall({ pk: 'user#1', sk: 1 }), UpdateExpression: 'SET #p = :p', ExpressionAttributeNames: { '#p': 'profile' }, ExpressionAttributeValues: marshall({ ':p': { city: 'Cusco' } }) }));
    const aborted = await approve(stale);
    assert.equal(aborted.status, 'aborted');
    assert.equal((await item({ pk: 'user#1', sk: 1 })).plan, 'free');

    // putItem adds a new item only, and its undo deletes it.
    await assert.rejects(changes.preview({ profileId: 'd', sql: `putItem("${name}", {"pk": "user#1", "sk": 1, "plan": "x"})`, actor: 'mcp' }), /already exists/);
    const put = await approve(await changes.preview({ profileId: 'd', sql: `putItem("${name}", {"pk": "user#2", "sk": 1, "plan": "free"})`, actor: 'mcp' }));
    assert.equal(put.status, 'applied', put.error);
    assert.equal((await item({ pk: 'user#2', sk: 1 })).plan, 'free');
    await approve(await changes.revert(put.id));
    assert.equal(await item({ pk: 'user#2', sk: 1 }), null);

    // deleteItem, and its undo puts the item back.
    const removed = await approve(await changes.preview({ profileId: 'd', sql: `deleteItem("${name}", {"pk": "user#1", "sk": 1})`, actor: 'mcp' }));
    assert.equal(removed.status, 'applied', removed.error);
    assert.equal(await item({ pk: 'user#1', sk: 1 }), null);
    await approve(await changes.revert(removed.id));
    assert.equal((await item({ pk: 'user#1', sk: 1 })).profile.city, 'Cusco');

    // Refused before anything is written.
    for (const [sql, pattern] of [
      [`updateItem("${name}", {"pk": "user#1"}, {"set": {"plan": "x"}})`, /key of/],
      [`updateItem("${name}", {"pk": "user#1", "sk": 1}, {"set": {"sk": 2}})`, /key attribute/],
      [`updateItem("${name}", {"pk": "user#1", "sk": 1}, {"delete": {"tags": 1}})`, /"set", "remove" and "add"/],
      [`deleteItem("${name}", {"pk": "nobody", "sk": 1})`, /No item/],
      ['Scan("x")', /KUA proposes one putItem/],
    ]) await assert.rejects(changes.preview({ profileId: 'd', sql, actor: 'mcp' }), pattern, sql);
    // Without a write profile nothing is proposed.
    const readOnly = createMysqlChanges({ resolveProfile: async () => ({ ...profile, writer: null }), createClient, store: memoryStore(), undo: memoryUndoStore() });
    await assert.rejects(readOnly.preview({ profileId: 'd', sql: `deleteItem("${name}", {"pk": "user#1", "sk": 1})`, actor: 'mcp' }), { kind: 'no_writer' });
  } finally {
    await admin.send(new DeleteTableCommand({ TableName: name }));
    admin.destroy();
  }
});
