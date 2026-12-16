'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { beginMatchStatus, reviewedStatus, savedStatus } = require('../../src/main/services/record-workflow');

function record(status = {}) { return { fileId: 'track', status }; }

test('Done requires a fresh successful match, explicit review, and verified save', () => {
  const matching = beginMatchStatus(record({ done: true, saved: true, reviewStatus: 'reviewed' }));
  assert.equal(matching.done, false);
  assert.equal(matching.reviewStatus, null);
  assert.equal(matching.matchStatus, 'searching');

  assert.throws(() => reviewedStatus(record({ matchStatus: 'no-match' })), { code: 'MATCH_NOT_READY' });
  assert.equal(savedStatus(record({ matchStatus: 'matched' })).done, false);

  const reviewed = reviewedStatus(record({ matchStatus: 'matched', matchError: { code: 'OLD_ERROR' } }));
  const completed = savedStatus(record(reviewed));
  assert.equal(completed.processingStatus, 'done');
  assert.equal(completed.done, true);
  assert.equal(completed.outputVerified, true);
  assert.equal(completed.matchError, null);
  assert.equal(completed.saveError, null);
  assert.equal(completed.conflict, false);
});

