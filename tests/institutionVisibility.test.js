const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');
const Institution = require('../models/Institution');
const Group = require('../models/Group');
const institutions = require('../controllers/institutionController');
const admin = require('../controllers/adminController');
const groups = require('../controllers/groupController');
const user = { role: 'college_admin', college_name: 'Local' };
function response() {
  return { status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
}
after(() => pool.end());

test('institution selectors expose only the assigned institution despite query overrides', async t => {
  t.mock.method(Institution, 'findByName', async name => ({ id: 3, name, status: 'active', privateField: true }));
  t.mock.method(Institution, 'getAllActive', async () => [{ id: 5, name: 'Other' }]);
  t.mock.method(Institution, 'getAll', async () => [{ name: 'Other' }]);
  const req = { user, query: { college: 'Other' } };
  const res = response();
  await institutions.getAllInstitutions(req, res);
  assert.deepEqual(res.data, { institutions: [{ id: 3, name: 'Local' }] });
  await admin.getColleges(req, res);
  assert.deepEqual(res.data, { colleges: ['Local'] });
  await institutions.getAllInstitutions({ user: { role: 'primary_admin' } }, res);
  assert.equal(res.data.institutions[0].name, 'Other');
});

test('an unassigned institution admin cannot read either directory', async () => {
  for (const handler of [institutions.getAllInstitutions, admin.getColleges]) {
    const res = response();
    await handler({ user: { role: 'college_admin' } }, res);
    assert.equal(res.code, 403);
  }
});

test('a mixed membership request is rejected before any writes', async t => {
  t.mock.method(Group, 'findById', async () => ({ college_name: 'Local' }));
  t.mock.method(pool, 'query', async (sql, params) => {
    assert.match(sql, /college_name = \?/);
    assert.equal(params[0], 'Local');
    return [[{ id: 1 }]];
  });
  const add = t.mock.method(Group, 'addMembers', async () => {});
  const res = response();
  await groups.updateGroupMembers({ user, params: { id: 7 }, body: { addUserIds: [1], removeUserIds: [2] } }, res);
  assert.equal(res.code, 403);
  assert.equal(add.mock.callCount(), 0);
});
