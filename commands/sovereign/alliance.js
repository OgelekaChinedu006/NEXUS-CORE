import { fullFrame } from '../../lib/formatter.js';
import { findParticipant, validateTargetArguments } from '../../lib/command-utils.js';
import { canonicalUserJid, identityJids, sameUser } from '../../lib/identity.js';
import {
  CommandError,
  commandUsageError,
  isUserJid,
  normalizeJid,
  toUserJid,
} from '../../lib/helpers.js';

function resolveAlly(ctx) {
  const target = normalizeJid(ctx.targetJid || toUserJid(ctx.args[1]));
  if (!isUserJid(target)) {
    throw commandUsageError('Mention a member, reply to them, or pass their WhatsApp JID.');
  }
  const targetIds = new Set(identityJids(ctx.groupMeta, target));
  const botJid = normalizeJid(ctx.botJid);
  const ownerJid = normalizeJid(ctx.config.ownerJid);
  if (target === botJid || targetIds.has(botJid) || sameUser(ctx.groupMeta, target, botJid)) {
    throw new CommandError('The vessel cannot ally with itself.');
  }
  if (target === ownerJid || targetIds.has(ownerJid) || sameUser(ctx.groupMeta, target, ownerJid)) {
    throw new CommandError('The Sovereign needs no alliance.');
  }
  const participant = findParticipant(ctx.groupMeta, target);
  if (!participant) {
    throw commandUsageError('That soul is not present in this domain.');
  }
  if (sameUser(ctx.groupMeta, target, ctx.botJid)) {
    throw new CommandError('The vessel cannot ally with itself.');
  }
  if (sameUser(ctx.groupMeta, target, ctx.config.ownerJid)) {
    throw new CommandError('The Sovereign needs no alliance.');
  }
  return canonicalUserJid(ctx.groupMeta, target) || target;
}

export default {
  name: 'alliance',
  aliases: ['allies'],
  description: 'Grant a trusted soul immunity from the domain wards.',
  category: 'sovereign',
  usage: 'alliance <list|add|remove> [@user]',
  permissions: ['group', 'admin'],
  cooldownMs: 2000,
  async execute(ctx) {
    const action = (ctx.args[0] || 'list').toLowerCase();

    if (action === 'list') {
      if (ctx.args.length > 1) {
        throw commandUsageError('Use list, add <@user> or remove <@user>.');
      }
      const allies = ctx.db.listAllies(ctx.chatJid);
      if (!allies.length) {
        await ctx.reply(fullFrame('🤝 ALLIANCES', ['No souls are shielded by alliance.']));
        return;
      }
      await ctx.reply(
        fullFrame('🤝 ALLIANCES', [
          ...allies.map((ally) => `▸ @${ally.user_jid.split('@')[0]}`),
          '',
          'Allies bypass the domain wards but remain below the throne.',
        ]),
        { mentions: allies.map((ally) => ally.user_jid) },
      );
      return;
    }

    if (action !== 'add' && action !== 'remove') {
      throw commandUsageError('Use list, add <@user> or remove <@user>.');
    }
    validateTargetArguments(ctx, 1, 'Use list, add <@user> or remove <@user>.');

    const target = resolveAlly(ctx);
    if (action === 'add') {
      if (ctx.db.isAlly(ctx.chatJid, target)) {
        await ctx.reply(fullFrame('🤝 ALLIANCES', ['That soul is already an ally.']));
        return;
      }
      ctx.db.addAlly(ctx.chatJid, target, ctx.senderJid);
      ctx.db.logModeration(ctx.chatJid, 'alliance-add', target, ctx.senderJid, 'Alliance granted');
      await ctx.reply(
        fullFrame('🤝 ALLIANCE FORGED', [
          `🩸 SOUL: @${target.split('@')[0]}`,
          '⛓ The wards will overlook their conduct.',
        ]),
        { mentions: [target] },
      );
      return;
    }

    if (!ctx.db.isAlly(ctx.chatJid, target)) {
      await ctx.reply(fullFrame('🤝 ALLIANCES', ['That soul holds no alliance.']));
      return;
    }
    ctx.db.removeAlly(ctx.chatJid, target);
    ctx.db.logModeration(ctx.chatJid, 'alliance-remove', target, ctx.senderJid, 'Alliance revoked');
    await ctx.reply(
      fullFrame('🤝 ALLIANCE BROKEN', [
        `🩸 SOUL: @${target.split('@')[0]}`,
        'The wards now see them clearly.',
      ]),
      { mentions: [target] },
    );
  },
};
