import { fullFrame } from '../../lib/formatter.js';
import {
  CommandError,
  displayMention,
  formatDuration,
  normalizeJid,
  nowSeconds,
} from '../../lib/helpers.js';
import { apiFailure, moderationParticipant } from '../../lib/command-utils.js';
import { identityJids } from '../../lib/identity.js';
import { parseDuration } from '../../lib/duration.js';

function durationArgument(ctx, targetJid) {
  const args = Array.isArray(ctx.args) ? ctx.args : [];
  const mentionTokens = args.filter((token) => String(token).startsWith('@'));
  if (mentionTokens.length > (ctx.mentions || []).length) {
    throw new CommandError('Mention one group participant, or reply to their message.');
  }

  const targetIds = new Set([targetJid, ...identityJids(ctx.groupMeta, targetJid)]);
  const remaining = args.filter((token) => {
    const value = String(token);
    if (value.startsWith('@')) return false;
    const jid = normalizeJid(value);
    return !jid || !targetIds.has(jid);
  });

  if (remaining.length > 1) {
    throw new CommandError(`Use: ${ctx.prefix}silence @user [30s|30m|2h].`);
  }
  return remaining.length ? parseDuration(remaining[0]) : null;
}

export default {
  name: 'silence',
  aliases: ['mute'],
  description: 'Silence a group or one participant.',
  category: 'domain',
  usage: 'silence [@user [duration]]',
  permissions: ['admin', 'botAdmin'],
  async execute(ctx) {
    if (!ctx.targetJid) {
      if ((ctx.args || []).length || String(ctx.argsText || '').trim()) {
        throw new CommandError('Mention a group participant, reply to their message, or provide their WhatsApp JID.');
      }
      try {
        await ctx.sock.groupSettingUpdate(ctx.chatJid, 'announcement');
      } catch (error) {
        throw apiFailure('silence', error);
      }
      ctx.db.logModeration(ctx.chatJid, 'silence', null, ctx.senderJid, 'Domain set to announcement mode');
      await ctx.reply(
        fullFrame('🤫 SILENCE', [
          '🩸 The domain has been sealed to the throne.',
          'Only administrators may speak until released.',
        ]),
      );
      return;
    }

    if ((ctx.targetJids || []).length > 1) {
      throw new CommandError('Silence one group participant at a time.');
    }
    const targetJid = moderationParticipant(ctx);
    const durationSeconds = durationArgument(ctx, targetJid);
    const createdAt = nowSeconds();
    const expiresAt = durationSeconds === null ? null : createdAt + durationSeconds;
    const durationText = durationSeconds === null
      ? 'Indefinite, until a moderator unsilences this participant.'
      : `Duration: ${formatDuration(durationSeconds * 1000)}.`;

    ctx.db.individualSilences.set(ctx.chatJid, targetJid, {
      expiresAt,
      moderatorJid: ctx.senderJid,
      createdAt,
    });
    ctx.db.logModeration(
      ctx.chatJid,
      'silence',
      targetJid,
      ctx.senderJid,
      durationSeconds === null
        ? 'Individual silence (indefinite)'
        : `Individual silence (${durationSeconds}s)`,
    );
    await ctx.reply(
      fullFrame('🤫 INDIVIDUAL SILENCE', [
        `🩸 SILENCED: ${displayMention(targetJid)}`,
        durationText,
      ]),
      { mentions: [targetJid] },
    );
  },
};
