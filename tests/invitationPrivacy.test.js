const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');
const Institution = require('../models/Institution');
const User = require('../models/User');
const email = require('../services/sesEmailService');

after(() => pool.end());

test('institution admin lookup requests only the fields shown on the detail page', async t => {
  t.mock.method(pool, 'execute', async (sql, params) => {
    assert.match(sql, /^SELECT u\.id, u\.name, u\.email FROM users u/i);
    assert.deepEqual(params, [7]);
    return [[]];
  });
  await Institution.getAdmins(7);
});

test('admin invitations and resends email the stored code without logging or returning it in development', async t => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  const send = t.mock.method(email, 'sendOTPEmailWithTemplate', async () => ({ success: true }));
  const admin = require('../controllers/adminController');
  const logs = t.mock.method(console, 'log', () => {});
  const user = { id: 42, name: 'Test', role: 'college_admin', college_name: 'Local', email: 'admin@example.org' };
  t.mock.method(User, 'findByEmail', async () => null);
  t.mock.method(User, 'findById', async () => user);
  const create = t.mock.method(User, 'create', async () => user.id);
  const update = t.mock.method(User, 'updateOTP', async () => {});
  const req = { user: { role: 'primary_admin', id: 1 }, body: user, params: { id: user.id } };
  const responses = [];
  const res = { status() { return this; }, json(body) { responses.push(body); } };
  await admin.createUser(req, res);
  await admin.resendOTP(req, res);
  const codes = [create.mock.calls[0].arguments[0].otp, update.mock.calls[0].arguments[1]];
  assert.deepEqual(send.mock.calls.map(call => call.arguments[2]), codes);
  assert.equal(responses.length, 2);
  for (const code of codes) {
    assert.ok(code);
    assert.ok(!JSON.stringify(logs.mock.calls.map(call => call.arguments)).includes(String(code)));
    assert.ok(!JSON.stringify(responses).includes(String(code)));
  }
});
