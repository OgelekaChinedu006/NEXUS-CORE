import { fullFrame } from '../../lib/formatter.js';
import { apiFailure, cleanReason, findParticipant, moderationTarget } from '../../lib/command-utils.js';
import { canonicalUserJid } from '../../lib/identity.js';
import { removeParticipant } from '../../lib/moderation.js';

export default {
  name: 'exile',
  aliases: ['ban'],
  description: 'Banish a soul from the domain and bar their return.',
  category: 'domain',
  usage: 'exile <@user> [reason]',
  permissions: ['admin', 'botAdmin'],
  async execute(ctx) {
    const target = moderationTarget(ctx);
    if (!findParticipant(ctx.groupMeta, target)) {
      ctx.markUsage?.();
      await ctx.reply(fullFrame('☠️ NO SUCH SOUL', ['That soul is not present in this domain.']));
      return;
    }
    const canonicalTarget = canonicalUserJid(ctx.groupMeta, target) || target;
    const reason = cleanReason(ctx.argsText, 'Exiled by the throne.');
    ctx.db.banFromGroup(ctx.chatJid, canonicalTarget, reason, ctx.senderJid);
    try {
      await removeParticipant({
        sock: ctx.sock,
        groupJid: ctx.chatJid,
        targetJid: canonicalTarget,
      });
    } catch (error) {
      ctx.logger.warn(`Exile kick failed: ${error.message}`);
      throw apiFailure('exile', error);
    }
    ctx.db.logModeration(ctx.chatJid, 'exile', canonicalTarget, ctx.senderJid, reason);
    await ctx.reply(
      fullFrame('🚫 EXILE', [
        `🩸 SOUL BANISHED: @${canonicalTarget.split('@')[0]}`,
        `⛓ REASON: ${reason}`,
        '☠️ The gate will reject them if they return.',
      ]),
      { mentions: [canonicalTarget] },
    );
  },
};
