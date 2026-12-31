import { fullFrame } from './formatter.js';
import { displayMention, normalizeJid } from './helpers.js';
import { isBotAdmin } from './permissions.js';
import { executeModerationAction } from './moderation-gateway.js';

export async function removeParticipant({ sock, groupJid, targetJid }) {
  const result = await sock.groupParticipantsUpdate(groupJid, [targetJid], 'remove');
  return result;
}

export async function warnUser({
  db,
  sock,
  logger,
  group,
  groupMeta,
  groupJid,
  targetJid,
  actorJid,
  reason,
  botJid,
  notify = true,
  autoKick = true,
}) {
  const target = normalizeJid(targetJid);
  const count = db.addWarning(groupJid, target, reason, actorJid);
  const maxWarnings = Number(group?.max_warnings) || 3;
  db.logModeration(groupJid, 'warn', target, actorJid, reason);

  let kicked = false;
  if (autoKick && count >= maxWarnings && isBotAdmin(groupMeta, botJid)) {
    const execution = await executeModerationAction({
      db,
      targetJid: target,
      groupJid,
      groupMeta,
      manualAdministratorAction: true,
      action: 'manual-warning-threshold-kick',
    }, () => removeParticipant({ sock, groupJid, targetJid: target }));
    if (execution.failed) {
      logger.warn(`Auto-kick failed: ${execution.error}`);
    } else if (execution.executed) {
      kicked = true;
      db.logModeration(groupJid, 'auto-kick', target, botJid, `Reached ${maxWarnings} warnings`);
      db.clearWarnings(groupJid, target);
    }
  }

  if (notify) {
    const lines = [
      `🩸 SOUL: ${displayMention(target)}`,
      `⛓ OFFENSE: ${reason}`,
      `👁 WARNINGS: ${Math.min(count, maxWarnings)}/${maxWarnings}`,
    ];
    if (kicked) {
      lines.push('☠️ VERDICT: BANISHED FROM THE DOMAIN');
    } else if (count >= maxWarnings && !isBotAdmin(groupMeta, botJid)) {
      lines.push('⚠️ VERDICT: THRESHOLD REACHED, BUT THE VESSEL LACKS ADMIN POWER');
    } else {
      lines.push(`⚡ VERDICT: ${maxWarnings - count} warning(s) remain before banishment.`);
    }
    try {
      await sock.sendMessage(
        groupJid,
        { text: fullFrame('☠️ JUDGMENT', lines), mentions: [target] },
      );
    } catch (error) {
      logger.warn(`Warning notice failed: ${error.message}`);
    }
  }

  return { count, kicked, maxWarnings };
}
