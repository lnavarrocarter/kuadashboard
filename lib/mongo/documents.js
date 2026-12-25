'use strict';
/**
 * lib/mongo/documents.js
 * Level 2 for MongoDB, Atlas and DocumentDB (#548): an agent reads documents of one collection
 * with a find (filter, projection, sort, limit) or a read-only aggregation, and gets them in
 * relaxed Extended JSON, cut to a size, with sensitive fields masked.
 *
 * What KUA refuses, whatever the level:
 *   - writes and anything that leaves the collection: $out, $merge, $lookup, $graphLookup,
 *     $unionWith; JavaScript: $where, $function, $accumulator (lib/mongo/client.js).
 *   - the system databases (admin, config, local) and system.* collections; databases outside
 *     the connection's agentSchemas when it has a list.
 *   - an expression that copies a sensitive field under another name ({ $project: { x: '$password' } },
 *     { $group: { _id: '$email' } }): the answer masks by name, so the copy would come out in the
 *     clear. This is what MySQL's masking by origin column catches for an alias.
 * As in MySQL, agents may filter and sort by a sensitive field, and keep it under its own name:
 * the answer masks its value. A filter can still tell an agent whether a value matches; the
 * level-2 warning in KUA says so. Field names come from lib/mysql/readQuery.js, plus the
 * connection's MYSQL_MASK_COLUMNS.
 * Every read runs with maxTimeMS 10 s, at most 100 documents and about 256 KiB of JSON.
 */

const { EJSON } = require('mongodb').BSON;
const { isSensitiveColumn } = require('../mysql/readQuery');
const { assertNoForbiddenOperators } = require('./client');
const { databaseName } = require('./reads');

const DEFAULT_DOCS = 20;
const MAX_DOCS = 100;
const MAX_BYTES = 256 * 1024;
const MAX_STRING = 2000;
const MAX_INPUT_BYTES = 16 * 1024;
const MASKED = '[masked]';
const SYSTEM_DATABASES = new Set(['admin', 'config', 'local']);
// Read-only stages that work inside the one collection. The limit KUA adds goes last.
const READ_STAGES = new Set(['$match', '$project', '$addFields', '$set', '$unset', '$sort', '$limit', '$skip', '$group', '$count', '$unwind', '$sortByCount', '$bucket', '$bucketAuto', '$sample', '$replaceRoot', '$replaceWith', '$facet']);

const refuse = (message, kind = 'invalid_query') => Object.assign(new Error(message), { kind, safe: true });

/** A JSON value from an agent as BSON values ({ "$oid": … }, { "$date": … }), checked for size. */
function parseInput(value, what) {
  if (value === undefined || value === null || value === '') return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw refuse(`The ${what} is longer than 16 KiB`);
  try {
    return EJSON.parse(text, { relaxed: true });
  } catch {
    throw refuse(`The ${what} is not valid JSON`);
  }
}

const pathParts = path => String(path).replace(/^\$+/, '').split('.');
const sensitivePath = (path, mask) => pathParts(path).some(part => isSensitiveColumn(part, mask));

/**
 * Throws when an expression reads a sensitive field ("$password", "$$ROOT.password") and, with
 * names, when a key names one ("password", "user.password").
 */
function assertNoSensitiveFields(value, mask, depth = 0, { names = true } = {}) {
  if (depth > 32) throw refuse('The query is nested too deeply');
  if (typeof value === 'string') {
    if (value.startsWith('$') && !value.startsWith('$$') && sensitivePath(value, mask)) throw refuse(`KUA does not let agents copy ${value.slice(1, 80)} under another name: its name looks sensitive, and the answer masks it only under its own`, 'policy');
    if (value.startsWith('$$') && value.includes('.') && sensitivePath(value.split('.').slice(1).join('.'), mask)) throw refuse('KUA does not let agents read a field whose name looks sensitive', 'policy');
    return;
  }
  if (Array.isArray(value)) { value.forEach(item => assertNoSensitiveFields(item, mask, depth + 1, { names })); return; }
  if (!value || typeof value !== 'object' || value._bsontype || value instanceof Date || value instanceof RegExp) return;
  for (const [key, inner] of Object.entries(value)) {
    if (names && !key.startsWith('$') && sensitivePath(key, mask)) throw refuse(`KUA does not let agents use ${key.slice(0, 80)} there: its name looks sensitive`, 'policy');
    assertNoSensitiveFields(inner, mask, depth + 1, { names });
  }
}

/**
 * Only the field references of a projection or a stage: its keys are output names, and a
 * sensitive output name is masked in the answer anyway. $match and $sort filter and order, and
 * return no value of their own: allowed, as in MySQL.
 */
function assertNoSensitiveReferences(value, mask) {
  assertNoSensitiveFields(value, mask, 0, { names: false });
}
function assertStageSafe(stage, mask) {
  const [operator] = Object.keys(stage);
  if (operator === '$match' || operator === '$sort') return undefined;
  if (operator === '$facet') return Object.values(stage.$facet || {}).forEach(inner => inner.forEach(innerStage => assertStageSafe(innerStage, mask)));
  if (operator === '$unset') return undefined;
  return assertNoSensitiveReferences(stage[operator], mask);
}

/** A document as relaxed Extended JSON, with sensitive fields masked and long strings cut. */
function shapeDocument(doc, mask, state, depth = 0) {
  if (depth > 20) return '[nested too deeply]';
  if (Array.isArray(doc)) return doc.slice(0, 200).map(item => shapeDocument(item, mask, state, depth + 1));
  if (typeof doc === 'string') return doc.length > MAX_STRING ? `${doc.slice(0, MAX_STRING)}… [${doc.length} characters]` : doc;
  if (!doc || typeof doc !== 'object' || doc instanceof Date || doc._bsontype) {
    if (doc && doc._bsontype === 'Binary') return `[binary, ${doc.length()} bytes]`;
    return doc;
  }
  const out = {};
  for (const [key, value] of Object.entries(doc)) {
    if (isSensitiveColumn(key, mask)) { out[key] = MASKED; state.masked = true; continue; }
    out[key] = shapeDocument(value, mask, state, depth + 1);
  }
  return out;
}

function shapeDocuments(docs, { limit, mask }) {
  const state = { masked: false };
  const out = [];
  let bytes = 2;
  let cut = false;
  for (const doc of docs.slice(0, limit)) {
    const shaped = EJSON.serialize(shapeDocument(doc, mask, state), { relaxed: true });
    const size = Buffer.byteLength(JSON.stringify(shaped)) + 1;
    if (bytes + size > MAX_BYTES && out.length) { cut = true; break; }
    bytes += size;
    out.push(shaped);
  }
  return { documents: out, count: out.length, more: cut || docs.length > limit, ...(cut ? { cut: 'bytes' } : {}), masked: state.masked };
}

/** The database and collection an agent may read, or an error that says why not. */
function targetOf({ database, collection }, { allowedDatabases = null } = {}) {
  const db = databaseName(database);
  if (SYSTEM_DATABASES.has(db)) throw refuse(`Database ${db} is not read by agents`, 'policy');
  if (allowedDatabases?.length && !allowedDatabases.includes(db.toLowerCase())) {
    throw refuse(`Database ${db} is outside the databases this connection lets agents read (${allowedDatabases.join(', ')})`, 'schema_not_allowed');
  }
  const name = String(collection ?? '');
  if (!name || name.length > 120 || name.includes('$') || name.includes('\0')) throw refuse('Not a collection name', 'invalid_schema');
  if (name.startsWith('system.')) throw refuse('System collections are not read by agents', 'policy');
  return { db, collection: name };
}

function limitOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_DOCS;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw refuse('limit is a whole number from 1');
  return Math.min(limit, MAX_DOCS);
}

/** Checks a read-only pipeline and returns it with KUA's limit last. */
function readPipeline(pipeline, limit, mask) {
  if (!Array.isArray(pipeline) || !pipeline.length || pipeline.length > 12) throw refuse('A pipeline has between 1 and 12 stages');
  for (const stage of pipeline) {
    const keys = stage && typeof stage === 'object' && !Array.isArray(stage) ? Object.keys(stage) : [];
    if (keys.length !== 1) throw refuse('Each stage of a pipeline has one operator');
    if (!READ_STAGES.has(keys[0])) throw refuse(`KUA does not run ${String(keys[0]).slice(0, 64)} for an agent`);
    if (keys[0] === '$facet') {
      for (const inner of Object.values(stage.$facet || {})) {
        if (!Array.isArray(inner)) throw refuse('Each $facet output is a pipeline');
        for (const innerStage of inner) {
          const innerKey = Object.keys(innerStage || {})[0];
          if (!READ_STAGES.has(innerKey) || innerKey === '$facet') throw refuse(`KUA does not run ${String(innerKey).slice(0, 64)} inside $facet`);
        }
      }
    }
  }
  assertNoForbiddenOperators(pipeline);
  for (const stage of pipeline) assertStageSafe(stage, mask);
  return [...pipeline, { $limit: limit + 1 }];
}

/**
 * readDocuments(session, input, { mask, allowedDatabases }) → { database, collection, documents,
 * count, more, masked, cut? }. input: { database, collection, filter?, projection?, sort?, skip?,
 * limit?, pipeline? }; a pipeline replaces filter, projection, sort and skip.
 */
async function readDocuments(session, input = {}, { mask = [], allowedDatabases = null } = {}) {
  const { db, collection } = targetOf(input, { allowedDatabases });
  const limit = limitOf(input.limit);
  const pipelineInput = parseInput(input.pipeline, 'pipeline');
  let pipeline;
  if (pipelineInput !== undefined) {
    if (input.filter || input.projection || input.sort || input.skip) throw refuse('Send a pipeline or a filter, projection, sort and skip, not both');
    pipeline = readPipeline(pipelineInput, limit, mask);
  } else {
    const filter = parseInput(input.filter, 'filter') ?? {};
    const projection = parseInput(input.projection, 'projection');
    const sort = parseInput(input.sort, 'sort');
    for (const [what, value] of [['filter', filter], ['projection', projection], ['sort', sort]]) {
      if (value !== undefined && (typeof value !== 'object' || Array.isArray(value) || value === null)) throw refuse(`The ${what} is a JSON object`);
    }
    const skip = input.skip === undefined || input.skip === null || input.skip === '' ? 0 : Number(input.skip);
    if (!Number.isInteger(skip) || skip < 0 || skip > 10000) throw refuse('skip is a whole number from 0 to 10000');
    assertNoForbiddenOperators([filter, projection, sort]);
    // A filter and a sort return no value of their own: allowed on any field, as in MySQL.
    // A projection keeps or drops fields by name (masked in the answer); only its expressions count.
    assertNoSensitiveReferences(projection || {}, mask);
    pipeline = [
      { $match: filter },
      ...(sort && Object.keys(sort).length ? [{ $sort: sort }] : []),
      ...(skip ? [{ $skip: skip }] : []),
      { $limit: limit + 1 },
      ...(projection && Object.keys(projection).length ? [{ $project: projection }] : []),
    ];
  }
  const docs = await session(mongo => mongo.readDocuments(db, collection, pipeline, { limit: limit + 1 }));
  return { database: db, collection, ...shapeDocuments(docs, { limit, mask }) };
}

module.exports = { DEFAULT_DOCS, MAX_DOCS, READ_STAGES, assertNoSensitiveFields, parseInput, readDocuments, readPipeline, shapeDocuments, targetOf };
