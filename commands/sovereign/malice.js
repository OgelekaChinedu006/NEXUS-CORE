import { MALICE_SETTING_KEY } from '../../lib/database.js';
import { fullFrame } from '../../lib/formatter.js';

function usage(ctx) {
  return fullFrame('☥ MALICE', [
    `Usage: ${ctx.prefix}malice <on|off|status>`,
    `Alias: ${ctx.prefix}feedback <on|off|status>`,
  ]);
}

export default {
  name: 'malice',
  aliases: ['feedback'],
  description: 'Inspect or change the global MALICE feedback setting.',
  category: 'sovereign',
  usage: 'malice <on|off|status>',
  permissions: ['owner'],
  async execute(ctx) {
    if (ctx.args.length !== 1) {
      ctx.markUsage?.();
      await ctx.reply(usage(ctx));
      return;
    }

    const action = String(ctx.args[0]).toLowerCase();
    if (!['on', 'off', 'status'].includes(action)) {
      ctx.markUsage?.();
      await ctx.reply(usage(ctx));
      return;
    }

    const enabled = ctx.db.getSettingBool(MALICE_SETTING_KEY, false);
    if (action === 'status') {
      await ctx.reply(
        fullFrame('☥ MALICE', [
          `🩸 GLOBAL STATUS: ${enabled ? 'ON' : 'OFF'}`,
          '⚡ SCOPE: GLOBAL',
        ]),
      );
      return;
    }

    const requestedState = action === 'on';
    if (requestedState === enabled) {
      await ctx.reply(
        fullFrame('☥ MALICE', [
          `MALICE is already ${enabled ? 'ON' : 'OFF'} globally.`,
          'No setting change was made.',
        ]),
      );
      return;
    }

    ctx.db.setSetting(MALICE_SETTING_KEY, requestedState);
    ctx.db.logAudit(ctx.senderJid, 'malice-toggle', null, action);
    await ctx.reply(
      fullFrame('☥ MALICE', [
        `🩸 GLOBAL STATUS: ${requestedState ? 'ON' : 'OFF'}`,
      ]),
    );
  },
};
