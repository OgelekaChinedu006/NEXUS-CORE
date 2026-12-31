import { fullFrame } from '../../lib/formatter.js';
import { commandUsageError, displayMention, isUserJid } from '../../lib/helpers.js';
import { identityJids } from '../../lib/identity.js';
import {
  resolveFeatureId,
  resolveStoredFeatureId,
  validFeatureList,
} from '../../lib/protection.js';
import { resolveProtectionTarget } from '../../lib/command-utils.js';

export default {
  name: 'elevate',
  aliases: [],
  description: 'Grant feature-specific protection for integrated moderation paths.',
  category: 'domain',
  usage: 'elevate <@user|jid> <feature>|elevate list|elevate info <@user|jid>',
  permissions: ['sudo'],
  async execute(ctx) {
    const args = (ctx.args || []).map((arg) => String(arg));
    const operation = String(args[0] || '').toLowerCase();
    if (!args.length) throw commandUsageError(`Use: ${ctx.prefix}elevate @user <feature>`);

    if (operation === 'list') {
      if (args.length !== 1) throw commandUsageError(`Use: ${ctx.prefix}elevate list`);
      const rows = ctx.db.protection.listElevate();
      await ctx.reply(fullFrame('⬆ ELEVATED IDENTITIES', rows.length
        ? rows.map((row) => {
            const active = resolveFeatureId(row.feature_id);
            const status = active ? row.feature_id : `${row.feature_id} (unsupported/inactive legacy)`;
            return `• ${displayMention(row.alias_jid || row.identity_key)} — ${status}`;
          })
        : ['No feature-specific ELEVATE records exist.']));
      return;
    }
    if (operation === 'info') {
      if (args.length > 2) throw commandUsageError(`Use: ${ctx.prefix}elevate info @user`);
      const target = resolveProtectionTarget(ctx, args[1], `Use: ${ctx.prefix}elevate info @user`);
      const aliases = [target, ...identityJids(ctx.groupMeta, target)].filter(isUserJid);
      const rows = ctx.db.protection.listElevate(target, ctx.groupMeta, aliases);
      const features = [...new Set(rows.map((row) => {
        const active = resolveFeatureId(row.feature_id);
        return active || `${row.feature_id} (unsupported/inactive legacy)`;
      }).filter(Boolean))];
      await ctx.reply(fullFrame('⬆ ELEVATE INFO', [
        `🩸 SOUL: ${displayMention(target)}`,
        features.length ? `⚡ FEATURES: ${features.join(', ')}` : 'No ELEVATE features active.',
      ]));
      return;
    }
    if (args.length !== 1 && args.length !== 2) {
      throw commandUsageError(`Use: ${ctx.prefix}elevate @user <feature>`);
    }
    const hasTargetArgument = args.length === 2;
    const target = resolveProtectionTarget(
      ctx,
      hasTargetArgument ? args[0] : undefined,
      `Use: ${ctx.prefix}elevate @user <feature>`,
    );
    const requestedFeature = args[hasTargetArgument ? 1 : 0];
    const featureId = resolveFeatureId(requestedFeature);
    if (!featureId) {
      const legacyFeature = resolveStoredFeatureId(requestedFeature);
      if (legacyFeature) {
        throw commandUsageError(
          `No moderation enforcement exists for "${legacyFeature}". No grant was made. Existing legacy records are preserved and can be removed with strip. Supported features: ${validFeatureList()}`,
        );
      }
      throw commandUsageError(`Unknown feature. Valid features: ${validFeatureList()}`);
    }
    const aliases = [target, ...identityJids(ctx.groupMeta, target)].filter(isUserJid);
    const result = ctx.db.protection.grantElevate({
      groupMeta: ctx.groupMeta,
      targetJid: target,
      aliases,
      featureId,
      grantedBy: ctx.senderJid,
    });
    await ctx.reply(fullFrame(result.duplicate ? '⬆ ALREADY ELEVATED' : '⬆ ELEVATE GRANTED', [
      `🩸 SOUL: ${displayMention(target)}`,
      `⚡ FEATURE: ${featureId}`,
      result.duplicate
        ? 'That feature protection was already active.'
        : 'Feature-specific protection for integrated moderation paths is now active.',
    ]));
  },
};
