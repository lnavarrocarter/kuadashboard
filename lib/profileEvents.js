'use strict';

/**
 * Credential profile events, for data kept apart from the vault (#556): a deleted database
 * connection must not leave its requests, workload history or undo snapshots behind.
 * A listener that throws never blocks the deletion.
 */
const { EventEmitter } = require('node:events');

const emitter = new EventEmitter();

function onProfileDeleted(listener) {
  emitter.on('deleted', listener);
  return () => emitter.off('deleted', listener);
}

/** Runs every listener and adds up what they report ({ cancelled }). */
function profileDeleted(profile) {
  const result = { cancelled: 0 };
  for (const listener of emitter.listeners('deleted')) {
    try {
      const answer = listener(profile);
      if (answer && Number.isFinite(answer.cancelled)) result.cancelled += answer.cancelled;
    } catch (error) {
      console.warn('[profiles] cleanup after deletion failed:', error.message);
    }
  }
  return result;
}

module.exports = { onProfileDeleted, profileDeleted };
