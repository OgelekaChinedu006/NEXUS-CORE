import { CommandError, commandUsageError, displayMention, normalizeJid } from '../../lib/helpers.js';
import { fullFrame } from '../../lib/formatter.js';
import { moderationParticipant } from '../../lib/command-utils.js';
import { identityJids } from '../../lib/identity.js';

export default {
  name: 'unsilence',
  aliases: [],
  description: 'Remove an individual participant silence.',
  category: 'domain',
  usage: 'unsilence @user',
  permissions: ['admin', 'botAdmin'],
  async execute(ctx) {
    if ((ctx.targetJids || []).length > 1) {
      throw commandUsageError('Unsilence one group participant at a time.');
    }
    if (!ctx.targetJid) {
      throw commandUsageError('Mention the target, reply to their message, or pass their WhatsApp JID.');
    }
    let targetJid;
    try {
      targetJid = moderationParticipant(ctx);
    } catch (error) {
      if (
        error instanceof CommandError
        && [
          'That soul cannot be identified. Mention or reply to a real member.',
          'That soul is not a current participant in this domain.',
        ].includes(error.message)
      ) {
        throw commandUsageError(error.message);
      }
      throw error;
    }
    const mentionTokens = (ctx.args || []).filter((token) => String(token).startsWith('@'));
    if (mentionTokens.length > (ctx.mentions || []).length) {
      throw commandUsageError('Mention one group participant, or reply to their message.');
    }
    const targetIds = new Set([targetJid, ...identityJids(ctx.groupMeta, targetJid)]);
    const extraArgs = (ctx.args || []).filter((token) => {
      const value = String(token);
      if (value.startsWith('@')) return false;
      const jid = normalizeJid(value);
      return !jid || !targetIds.has(jid);
    });
    if (extraArgs.length) throw commandUsageError(`Use: ${ctx.prefix}unsilence @user.`);

    const removed = ctx.db.individualSilences.remove(ctx.chatJid, targetJid);
    if (!removed) {
      await ctx.reply(
        fullFrame('🔓 NOT SILENCED', [
          `${displayMention(targetJid)} is not currently individually silenced in this domain.`,
        ]),
        { mentions: [targetJid] },
      );
      return;
    }

    ctx.db.logModeration(ctx.chatJid, 'unsilence', targetJid, ctx.senderJid, 'Individual silence removed');
    await ctx.reply(
      fullFrame('🔓 UNSILENCED', [
        `🩸 RELEASED: ${displayMention(targetJid)}`,
        'Their individual silence has been removed from this domain.',
      ]),
      { mentions: [targetJid] },
    );
  },
};
