const pool = require('../config/db');
const ensureColumns = require('../utils/ensureColumns');
const email = require('./sesEmailService');

const pendingCondition = `m.status IN ('INVITED', 'NOT_STARTED', 'PENDING')`;
const latestCondition = 'newer.id IS NULL';
const latestJoin = `LEFT JOIN assessment_user_mappings newer ON newer.assessment_administrator_id = m.assessment_administrator_id AND newer.user_id = m.user_id AND newer.attempt_number > m.attempt_number`;

function createInvitationService({ db = pool, transport = email } = {}) {
  const ensureSchema = () => ensureColumns(db, 'assessment_user_mappings', [
    // Older mail_sent_at values were written without sending an email.
    { name: 'invitation_delivery_status', definition: 'VARCHAR(16) DEFAULT NULL' },
    { name: 'invitation_message_id', definition: 'VARCHAR(255) DEFAULT NULL' }
  ]);

  async function summary(administratorId) {
    if (!transport.isSESConfigured()) return { available: false };
    await ensureSchema();
    const [[counts]] = await db.execute(`SELECT
      COALESCE(SUM(m.invitation_delivery_status IS NULL), 0) AS unsent,
      COALESCE(SUM(m.invitation_delivery_status = 'failed'), 0) AS failed,
      COALESCE(SUM(m.invitation_delivery_status = 'sent'), 0) AS sent,
      COALESCE(SUM(m.invitation_delivery_status = 'sending'), 0) AS sending
      FROM assessment_user_mappings m ${latestJoin}
      WHERE m.assessment_administrator_id = ? AND ${pendingCondition} AND ${latestCondition}`, [administratorId]);
    return { available: true, ...Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number(value)])) };
  }

  async function send(mappingId, senderId) {
    if (!transport.isSESConfigured()) return { mapping_id: mappingId, status: 'unavailable' };
    await ensureSchema();
    const [[mapping]] = await db.execute(`SELECT m.id, m.invitation_delivery_status, u.email, u.name, a.title, aa.display_name
      FROM assessment_user_mappings m JOIN users u ON m.user_id = u.id
      JOIN assessment_administrators aa ON aa.id = m.assessment_administrator_id
      JOIN assessments a ON a.id = aa.assessment_id
      ${latestJoin} WHERE m.id = ? AND ${pendingCondition} AND ${latestCondition}`, [mappingId]);
    if (!mapping) return { mapping_id: mappingId, status: 'ineligible' };
    const [claim] = await db.execute(`UPDATE assessment_user_mappings m ${latestJoin}
      SET m.invitation_delivery_status = 'sending'
      WHERE m.id = ? AND ${pendingCondition} AND ${latestCondition}
      AND (m.invitation_delivery_status IS NULL OR m.invitation_delivery_status = 'failed')`, [mappingId]);
    if (!claim.affectedRows) return { mapping_id: mappingId, status: 'skipped' };

    const greeting = `Hello ${mapping.name || 'there'},`;
    const assessment = mapping.display_name || mapping.title;
    const frontendUrl = process.env.FRONTEND_URL?.replace(/\/+$/, '');
    const link = frontendUrl ? `\n${frontendUrl}/user/assessments/${mappingId}/start` : '';
    let outcome;
    try {
      outcome = await transport.sendEmail({
        to: mapping.email,
        subject: `Assessment invitation: ${assessment}`,
        textBody: `${greeting}\n\nYou have been invited to ${assessment}. Sign in and open your assessments to begin.${link}\n`,
        userId: senderId,
        maxAttempts: 1
      });
    } catch (error) {
      // Delivery may have succeeded before a connection or recording failure. Do not retry automatically.
      return { mapping_id: mappingId, status: 'unknown' };
    }
    if (outcome.success && outcome.messageId) {
      try {
        await db.execute(`UPDATE assessment_user_mappings SET invitation_delivery_status = 'sent', invitation_message_id = ?, mail_sent_at = NOW() WHERE id = ?`, [outcome.messageId, mappingId]);
        return { mapping_id: mappingId, status: 'sent' };
      } catch (error) {
        return { mapping_id: mappingId, status: 'unknown' };
      }
    }
    if (outcome.success || outcome.unknown) return { mapping_id: mappingId, status: 'unknown' };
    await db.execute(`UPDATE assessment_user_mappings SET invitation_delivery_status = 'failed' WHERE id = ?`, [mappingId]);
    return { mapping_id: mappingId, status: 'failed' };
  }

  async function sendAll(administratorId, senderId, retryFailedOnly = false) {
    if (!transport.isSESConfigured()) return { available: false, results: [] };
    await ensureSchema();
    const states = retryFailedOnly ? `m.invitation_delivery_status = 'failed'` : `(m.invitation_delivery_status IS NULL OR m.invitation_delivery_status = 'failed')`;
    const [recipients] = await db.execute(`SELECT m.id FROM assessment_user_mappings m ${latestJoin}
      WHERE m.assessment_administrator_id = ? AND ${pendingCondition} AND ${latestCondition} AND ${states}`, [administratorId]);
    const results = [];
    for (const { id } of recipients) {
      try {
        results.push(await send(id, senderId));
      } catch (error) {
        results.push({ mapping_id: id, status: 'unknown' });
      }
    }
    return { available: true, results };
  }
  return { summary, send, sendAll };
}

module.exports = { ...createInvitationService(), createInvitationService };
