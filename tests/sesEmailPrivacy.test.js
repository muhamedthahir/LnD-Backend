const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { SESClient } = require('@aws-sdk/client-ses');
const pool = require('../config/db');
const MailStatus = require('../models/MailStatus');
const MailerTemplate = require('../models/MailerTemplate');
const service = require('../services/sesEmailService');

after(() => pool.end());

test('missing SES configuration skips both template and fallback mail without logging private data', async t => {
  const previous = process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_ACCESS_KEY_ID;
  t.after(() => {
    if (previous !== undefined) process.env.AWS_ACCESS_KEY_ID = previous;
  });
  const send = t.mock.method(SESClient.prototype, 'send', async () => assert.fail('unexpected send'));
  const logs = [];
  for (const method of ['log', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  }
  t.mock.method(MailStatus, 'create', async () => 12);
  const update = t.mock.method(MailStatus, 'update', async () => {});
  t.mock.method(MailerTemplate, 'findByUniqueId', async id => id === 'USER_INVITE' ? {
    id: 1, is_active: true, subject: 'Private subject', text_template: 'Code {{otp}}'
  } : null);
  const email = 'private@example.org';
  const results = [
    await service.sendOTPEmailWithTemplate(email, 'Private recipient', '884499'),
    await service.sendPasswordResetEmail(email, 'Private recipient', 'https://example.org/private-link')
  ];
  for (const result of results) {
    assert.deepEqual(result, { success: false, skipped: true, error: 'SES not configured', mailStatusId: 12 });
  }
  assert.equal(send.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 2);
  for (const call of update.mock.calls) {
    assert.deepEqual(call.arguments, [12, { status: 'skipped', message: 'SES not configured' }]);
  }
  assert.doesNotMatch(logs.join(' '), /private|884499|Reset your password/i);
});
