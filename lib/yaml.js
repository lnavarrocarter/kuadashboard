'use strict';

const yaml = require('js-yaml');

// js-yaml 5 loads with CORE_SCHEMA, which no longer resolves `<<` merge keys
// the way 4.x's default schema did. Kubeconfigs and manifests written with
// anchors and merges must keep working, so load with merges enabled.
const SCHEMA = yaml.CORE_SCHEMA.withTags(yaml.mergeTag);
// Kubernetes models have class prototypes; js-yaml 5 only dumps plain maps by default.
const DUMP_SCHEMA = yaml.DUMP_SCHEMA.withTags({
  ...yaml.mapTag,
  identify: value => Object.prototype.toString.call(value) === '[object Object]',
});

function load(source, options = {}) {
  return yaml.load(source, { schema: SCHEMA, ...options });
}

function dump(value, options = {}) {
  return yaml.dump(value, { schema: DUMP_SCHEMA, ...options });
}

module.exports = { load, dump, SCHEMA };
