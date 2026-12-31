import { fullFrame } from '../../lib/formatter.js';
import {
  commandUsageError,
  isGroupJid,
  isUserJid,
  normalizeJid,
} from '../../lib/helpers.js';

export default {
  name: 'resolvealias',
  aliases: [],
  description: 'Resolve a persisted identity alias conflict only with fresh participant metadata.',
  category: 'domain',
  usage: 'resolvealias list|resolvealias <exact-participant-jid> <conflicted-alias-jid>',
  permissions: ['sudo'],
  async execute(ctx) {
    const args = (ctx.args || []).map((arg) => String(arg));
    if (args.length === 1 && args[0].toLowerCase() === 'list') {
      const conflicts = ctx.db.protection.listAmbiguousAliases();
      await ctx.reply(fullFrame('🧭 AMBIGUOUS IDENTITY ALIASES', conflicts.length
        ? conflicts.map((conflict) => {
            const details = [
              `${conflict.identity_count} persisted owner(s)`,
              conflict.related_aliases ? `known aliases: ${conflict.related_aliases}` : null,
              conflict.protections ? `records: ${conflict.protections}` : null,
            ].filter(Boolean);
            return `• ${conflict.alias_jid} — ${details.join('; ')}`;
          })
        : ['No ambiguous aliases are recorded.']));
      return;
    }

    if (
      args.length !== 2
      || !ctx.isGroup
      || !isGroupJid(ctx.chatJid)
    ) {
      throw commandUsageError(
        `Use ${ctx.prefix}resolvealias list, or in a group: ${ctx.prefix}resolvealias <exact-participant-jid> <conflicted-alias-jid>`,
      );
    }

    const targetJid = normalizeJid(args[0]);
    const aliasJid = normalizeJid(args[1]);
    if (!isUserJid(targetJid) || !isUserJid(aliasJid)) {
      throw commandUsageError('Both arguments must be exact user JIDs; mentions and alias-only targets are not accepted.');
    }

    let groupMeta;
    try {
      groupMeta = await ctx.sock.groupMetadata(ctx.chatJid);
    } catch (error) {
      const reason = `Fresh group metadata could not be fetched: ${error.message}`;
      ctx.db.protection.recordAliasResolutionFailure({
        targetJid,
        aliasJid,
        groupJid: ctx.chatJid,
        actorJid: ctx.senderJid,
        reason,
      });
      await ctx.reply(fullFrame('🧭 ALIAS CONFLICT UNRESOLVED', [
        reason,
        'The attempt was recorded; no identity or protection records were changed.',
      ]));
      return;
    }

    const result = ctx.db.protection.resolveAliasConflict({
      groupMeta,
      targetJid,
      aliasJid,
      groupJid: ctx.chatJid,
      actorJid: ctx.senderJid,
    });
    await ctx.reply(fullFrame(
      result.resolved ? '🧭 ALIAS CONFLICT RESOLVED' : '🧭 ALIAS CONFLICT UNRESOLVED',
      [
        `🩸 PARTICIPANT: ${targetJid}`,
        `🔗 ALIAS: ${aliasJid}`,
        result.reason,
        result.resolved
          ? 'No protection records were merged or removed.'
          : 'No identity or protection records were changed; the attempt was recorded.',
      ],
    ));
  },
};
