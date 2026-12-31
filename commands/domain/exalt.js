import { fullFrame } from '../../lib/formatter.js';
import { commandUsageError, displayMention, isUserJid } from '../../lib/helpers.js';
import { identityJids, canonicalUserJid } from '../../lib/identity.js';
import { resolveProtectionTarget } from '../../lib/command-utils.js';

function targetAliases(ctx, target) {
  return [target, ...identityJids(ctx.groupMeta, target)].filter(isUserJid);
}

export default {
  name: 'exalt',
  aliases: [],
  description: 'Protect a user from integrated automated moderation paths.',
  category: 'domain',
  usage: 'exalt <@user|jid>|exalt list|exalt info <@user|jid>',
  permissions: ['sudo'],
  async execute(ctx) {
    const args = (ctx.args || []).map((arg) => String(arg));
    const operation = String(args[0] || '').toLowerCase();
    const usage = `Use: ${ctx.prefix}exalt @user | list | info @user`;

    if (operation === 'list') {
      if (args.length !== 1) throw commandUsageError(`Use: ${ctx.prefix}exalt list`);
      const rows = ctx.db.protection.listExalt();
      await ctx.reply(fullFrame('👑 EXALTED IDENTITIES', rows.length
        ? rows.map((row) => `• ${displayMention(row.alias_jid || row.identity_key)}${row.aliases ? ` (${row.aliases})` : ''}`)
        : ['No identities are EXALT protected.']));
      return;
    }

    if (operation === 'info') {
      if (args.length > 2) throw commandUsageError(`Use: ${ctx.prefix}exalt info @user`);
      const target = resolveProtectionTarget(ctx, args[1], `Use: ${ctx.prefix}exalt info @user`);
      const exalted = ctx.db.protection.isExalted(ctx.groupMeta, target, targetAliases(ctx, target));
      await ctx.reply(fullFrame('👑 EXALT INFO', [
        `🩸 SOUL: ${displayMention(target)}`,
        `🌐 PROTECTION: ${exalted ? 'EXALT ACTIVE' : 'UNPROTECTED'}`,
      ]));
      return;
    }

    if (args.length > 1) throw commandUsageError(usage);
    const target = resolveProtectionTarget(ctx, args[0], usage);
    const result = ctx.db.protection.grantExalt({
      groupMeta: ctx.groupMeta,
      targetJid: target,
      aliases: targetAliases(ctx, target),
      grantedBy: ctx.senderJid,
    });
    await ctx.reply(fullFrame(result.duplicate ? '👑 ALREADY EXALT' : '👑 EXALT GRANTED', [
      `🩸 SOUL: ${displayMention(canonicalUserJid(ctx.groupMeta, target) || target)}`,
      result.duplicate
        ? 'Integrated automated moderation protection was already active.'
        : 'Protection from integrated automated moderation paths is now active.',
      'Protection applies only to integrated automated moderation paths; bans, silences, and manual administrator actions remain unaffected.',
    ]));
  },
};
