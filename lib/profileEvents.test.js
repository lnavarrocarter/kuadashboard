'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { onProfileDeleted, profileDeleted } = require('./profileEvents');

test('profile deletion listeners add up what they cancel, and one that fails does not stop the rest (#556)', () => {
  const seen = [];
  const off = [
    onProfileDeleted(profile => { seen.push(profile.id); return { cancelled: 2 }; }),
    onProfileDeleted(() => { throw new Error('disk full'); }),
    onProfileDeleted(profile => (profile.provider === 'mysql' ? { cancelled: 1 } : null)),
  ];
  try {
    assert.deepEqual(profileDeleted({ id: 'p1', provider: 'mysql' }), { cancelled: 3 });
    assert.deepEqual(profileDeleted({ id: 'p2', provider: 'aws' }), { cancelled: 2 });
    assert.deepEqual(seen, ['p1', 'p2']);
  } finally { off.forEach(stop => stop()); }
  assert.deepEqual(profileDeleted({ id: 'p3' }), { cancelled: 0 });
});
