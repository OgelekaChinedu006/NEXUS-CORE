import { fullFrame } from '../../lib/formatter.js';
import { commandUsageError, displayMention, isUserJid } from '../../lib/helpers.js';
import { identityJids } from '../../lib/identity.js';
import { resolveProtectionTarget } from '../../lib/command-utils.js';

export default {
  name: 'revoke',
  aliases: [],
  description: 'Remove universal EXALT protection.',
  category: 'domain',
  usage: 'revoke <@user|jid>',
  permissions: ['sudo'],
  async execute(ctx) {
    const args = ctx.args || [];
    if (args.length > 1) throw commandUsageError(`Use: ${ctx.prefix}revoke @user`);
    const target = resolveProtectionTarget(ctx, args[0], `Use: ${ctx.prefix}revoke @user`);
    const aliases = [target, ...identityJids(ctx.groupMeta, target)].filter(isUserJid);
    const result = ctx.db.protection.revokeExalt({ groupMeta: ctx.groupMeta, targetJid: target, aliases });
    await ctx.reply(fullFrame(result.removed ? '👑 EXALT REVOKED' : '👑 NO EXALT FOUND', [
      `🩸 SOUL: ${displayMention(target)}`,
      result.removed ? 'Universal protection was removed. ELEVATE records were preserved.' : 'This identity has no EXALT protection.',
    ]));
  },
};
