import { CommandError, displayMention, normalizeJid } from '../../lib/helpers.js';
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
      throw new CommandError('Unsilence one group participant at a time.');
    }
    const targetJid = moderationParticipant(ctx);
    const mentionTokens = (ctx.args || []).filter((token) => String(token).startsWith('@'));
    if (mentionTokens.length > (ctx.mentions || []).length) {
      throw new CommandError('Mention one group participant, or reply to their message.');
    }
    const targetIds = new Set([targetJid, ...identityJids(ctx.groupMeta, targetJid)]);
    const extraArgs = (ctx.args || []).filter((token) => {
      const value = String(token);
      if (value.startsWith('@')) return false;
      const jid = normalizeJid(value);
      return !jid || !targetIds.has(jid);
    });
    if (extraArgs.length) throw new CommandError(`Use: ${ctx.prefix}unsilence @user.`);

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
