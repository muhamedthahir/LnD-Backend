const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');
const { createInvitationService } = require('../services/assessmentInvitationService');
after(() => pool.end());

function fixture() {
  const records = [
    { id: 1, eligible: true, invitation_delivery_status: null, email: 'first@test.invalid' },
    { id: 2, eligible: true, invitation_delivery_status: null, email: 'second@test.invalid' },
    { id: 3, eligible: false, invitation_delivery_status: null, email: 'historic@test.invalid' }
  ];
  const mailbox = [];
  const attempts = [];
  let available = true;
  let rejectSecond = true;
  const db = { async execute(sql, args) {
    if (sql.startsWith('SHOW COLUMNS')) return [[{ Field: 'invitation_delivery_status' }, { Field: 'invitation_message_id' }]];
    if (sql.startsWith('SELECT m.id FROM')) {
      const retryOnly = !sql.includes('IS NULL OR');
      return [records.filter(r => r.eligible && (r.invitation_delivery_status === 'failed' || (!retryOnly && r.invitation_delivery_status === null)))];
    }
    if (sql.startsWith('SELECT m.id, ')) return [records.filter(r => r.id === args[0] && r.eligible)];
    if (sql.includes("SET m.invitation_delivery_status = 'sending'")) {
      const record = records.find(r => r.id === args[0] && r.eligible);
      const eligible = record && [null, 'failed'].includes(record.invitation_delivery_status);
      if (eligible) record.invitation_delivery_status = 'sending';
      return [{ affectedRows: Number(Boolean(eligible)) }];
    }
    if (sql.includes("invitation_delivery_status = 'sent'")) {
      const record = records.find(r => r.id === args[1]);
      record.invitation_delivery_status = 'sent';
      record.mail_sent_at = new Date();
      record.invitation_message_id = args[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("SET invitation_delivery_status = 'failed'")) {
      records.find(r => r.id === args[0]).invitation_delivery_status = 'failed';
      return [{ affectedRows: 1 }];
    }
    assert.fail(`Unexpected statement ${sql}`);
  } };
  const transport = {
    isSESConfigured: () => available,
    async sendEmail(message) {
      assert.match(message.to, /@test\.invalid$/);
      attempts.push(message.to);
      if (rejectSecond && message.to.startsWith('second')) return { success: false, error: 'Rejected by test mailbox' };
      mailbox.push(message);
      return { success: true, messageId: `test-${mailbox.length}` };
    }
  };
  return { service: createInvitationService({ db, transport }), records, mailbox, attempts, enableRetry: () => { rejectSecond = false; }, disable: () => { available = false; } };
}

test('unsupported delivery returns unavailable without sending or recording mail', async () => {
  const fixtureData = fixture();
  fixtureData.disable();
  assert.deepEqual(await fixtureData.service.summary(7), { available: false });
  assert.equal((await fixtureData.service.send(1, 6)).status, 'unavailable');
  assert.equal((await fixtureData.service.sendAll(7, 6)).available, false);
  assert.deepEqual(fixtureData.mailbox, []);
  assert.equal(fixtureData.records[0].invitation_delivery_status, null);
});

test('bulk delivery records provider success only and retries failed recipients only', async () => {
  const { service, records, mailbox, attempts, enableRetry } = fixture();
  const first = await service.sendAll(7, 6);
  assert.deepEqual(first.results.map(result => result.status), ['sent', 'failed']);
  assert.deepEqual(mailbox.map(message => message.to), ['first@test.invalid']);
  assert.ok(records[0].mail_sent_at);
  assert.equal(records[1].mail_sent_at, undefined);
  enableRetry();
  const retry = await service.sendAll(7, 6, true);
  assert.deepEqual(retry.results.map(result => result.status), ['sent']);
  assert.deepEqual(mailbox.map(message => message.to), ['first@test.invalid', 'second@test.invalid']);
  assert.deepEqual(attempts, ['first@test.invalid', 'second@test.invalid', 'second@test.invalid']);
  assert.equal((await service.send(3, 6)).status, 'ineligible');
  assert.equal((await service.send(1, 6)).status, 'skipped');
  assert.deepEqual((await service.sendAll(7, 6)).results, []);
});

test('simultaneous requests claim a mapping once', async () => {
  const { service, mailbox } = fixture();
  const results = await Promise.all([service.send(1, 6), service.send(1, 6)]);
  assert.deepEqual(results.map(result => result.status).sort(), ['sent', 'skipped']);
  assert.equal(mailbox.length, 1);
});
