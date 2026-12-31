import { fullFrame } from '../../lib/formatter.js';
import { commandUsageError, displayMention, isUserJid } from '../../lib/helpers.js';
import { identityJids } from '../../lib/identity.js';
import {
  resolveStoredFeatureId,
  validFeatureList,
} from '../../lib/protection.js';
import { resolveProtectionTarget } from '../../lib/command-utils.js';

export default {
  name: 'strip',
  aliases: [],
  description: 'Remove one feature-specific ELEVATE protection.',
  category: 'domain',
  usage: 'strip <@user|jid> <feature>',
  permissions: ['sudo'],
  async execute(ctx) {
    const args = (ctx.args || []).map((arg) => String(arg));
    if (args.length !== 1 && args.length !== 2) {
      throw commandUsageError(`Use: ${ctx.prefix}strip @user <feature>`);
    }
    const hasTargetArgument = args.length === 2;
    const target = resolveProtectionTarget(
      ctx,
      hasTargetArgument ? args[0] : undefined,
      `Use: ${ctx.prefix}strip @user <feature>`,
    );
    const featureId = resolveStoredFeatureId(args[hasTargetArgument ? 1 : 0]);
    if (!featureId) throw commandUsageError(`Unknown feature. Valid features: ${validFeatureList()}`);
    const aliases = [target, ...identityJids(ctx.groupMeta, target)].filter(isUserJid);
    const result = ctx.db.protection.stripElevate({
      groupMeta: ctx.groupMeta,
      targetJid: target,
      aliases,
      featureId,
    });
    await ctx.reply(fullFrame(result.removed ? '⬆ ELEVATE STRIPPED' : '⬆ NO ELEVATE FOUND', [
      `🩸 SOUL: ${displayMention(target)}`,
      `⚡ FEATURE: ${featureId}`,
      result.removed ? 'Only this ELEVATE feature was removed.' : 'This identity has no matching feature protection.',
    ]));
  },
};
