import { commandUsageError } from '../../lib/helpers.js';
import { validateTargetArguments } from '../../lib/command-utils.js';
import { bindUser, listBoundUsers, resolveOperatorTarget, unbindUser } from './_operators.js';

const LEGACY_NAMES = new Set(['sudo', 'edictor', 'operators']);

export default {
  name: 'bind',
  aliases: ['sudo', 'edictor', 'operators'],
  description: 'Bind a soul as a sudo user, or list every bound user.',
  category: 'sovereign',
  usage: 'bind <@user|list>',
  permissions: ['owner'],
  cooldownMs: 2000,
  async execute(ctx) {
    const invoked = String(ctx.commandName || ctx.command?.name || 'bind').toLowerCase();
    const first = String(ctx.args[0] || '').toLowerCase();

    if (LEGACY_NAMES.has(invoked)) {
      const action = first || 'list';
      if (action === 'list') {
        if (ctx.args.length > 1) {
          throw commandUsageError(
            `Use ${ctx.prefix}bind @user, ${ctx.prefix}bind list, or ${ctx.prefix}unbind @user.`,
          );
        }
        await listBoundUsers(ctx);
        return;
      }
      if (action === 'add') {
        validateTargetArguments(
          ctx,
          1,
          `Use ${ctx.prefix}bind @user, ${ctx.prefix}bind list, or ${ctx.prefix}unbind @user.`,
        );
        await bindUser(ctx, resolveOperatorTarget(ctx, 1));
        return;
      }
      if (action === 'remove') {
        validateTargetArguments(
          ctx,
          1,
          `Use ${ctx.prefix}bind @user, ${ctx.prefix}bind list, or ${ctx.prefix}unbind @user.`,
        );
        await unbindUser(ctx, resolveOperatorTarget(ctx, 1));
        return;
      }
      throw commandUsageError(
        `Use ${ctx.prefix}bind @user, ${ctx.prefix}bind list, or ${ctx.prefix}unbind @user.`,
      );
    }

    if (first === 'list') {
      if (ctx.args.length > 1) {
        throw commandUsageError(`Use ${ctx.prefix}bind @user or ${ctx.prefix}bind list.`);
      }
      await listBoundUsers(ctx);
      return;
    }

    if (!first && !ctx.targetJid) {
      throw commandUsageError(`Use ${ctx.prefix}bind @user or ${ctx.prefix}bind list.`);
    }

    const argIndex = first === 'add' ? 1 : 0;
    validateTargetArguments(ctx, argIndex, `Use ${ctx.prefix}bind @user or ${ctx.prefix}bind list.`);
    await bindUser(ctx, resolveOperatorTarget(ctx, argIndex));
  },
};
