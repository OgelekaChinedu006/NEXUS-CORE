import { resolveOperatorTarget, unbindUser } from './_operators.js';
import { validateTargetArguments } from '../../lib/command-utils.js';

export default {
  name: 'unbind',
  aliases: [],
  description: 'Strip bound sudo authority from a soul.',
  category: 'sovereign',
  usage: 'unbind <@user>',
  permissions: ['owner'],
  cooldownMs: 2000,
  async execute(ctx) {
    validateTargetArguments(ctx, 0, `Use ${ctx.prefix}unbind @user.`);
    await unbindUser(ctx, resolveOperatorTarget(ctx, 0));
  },
};
