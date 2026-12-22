const { test } = require('node:test');
const assert = require('node:assert/strict');
const db = require.resolve('../config/db');
const pool = { execute: async () => [{ insertId: 1 }] };
require.cache[db] = { id: db, filename: db, loaded: true, exports: pool };
const Submission = require('../models/ProgrammingSubmission');

test('assessment history converts points to percentages on first and repeat submissions', async t => {
  t.mock.method(Submission, 'ensureAssessmentColumns', async () => {});
  t.mock.method(Submission, 'dedupeAssessmentSubmissions', async () => {});
  const history = [];
  t.mock.method(Submission, 'createHistory', async item => history.push(item.score));
  let previous = null;
  t.mock.method(Submission, 'findByAssessmentAndQuestion', async () => previous);
  for (const [score, max_score] of [[10, 10], [5, 10], [100, 100], [0, 0]]) {
    await Submission.createOrUpdateForAssessment({ score, max_score });
    previous = { id: 1, best_score: score };
  }
  assert.deepEqual(history, [100, 50, 100, 0]);
});
