import { fullFrame } from '../../lib/formatter.js';
import { CommandError } from '../../lib/helpers.js';
import { MEDIA_RUNE_CATEGORIES, resolveRuneSetting } from '../../lib/runes.js';

const CATEGORY_SET = new Set(MEDIA_RUNE_CATEGORIES);
const MODE_SET = new Set(['mercy', 'grace', 'exile']);
const ACTIONS = 'on, off, mercy, grace, exile';

function usage(ctx) {
  return `Use ${ctx.prefix}mediarune <${MEDIA_RUNE_CATEGORIES.join('|')}|all|status|help>.`;
}

function statusLines(ctx) {
  return MEDIA_RUNE_CATEGORIES.map((category) => {
    const setting = resolveRuneSetting(ctx.db, ctx.chatJid, category);
    const state = setting.enabled ? 'ENABLED' : 'DISABLED';
    return `▸ ${category.toUpperCase()}: ${state} · MODE ${setting.mode.toUpperCase()}`;
  });
}

function subcommandLines(ctx) {
  const prefix = ctx.prefix || '!';
  return [
    'AVAILABLE SUBCOMMANDS',
    `${prefix}mediarune`,
    ...MEDIA_RUNE_CATEGORIES.map((category) => `├── ${category}`),
    '├── all — supports all on and all off',
    '├── status — show current settings',
    '└── help — display usage instructions',
  ];
}

function helpLines(ctx) {
  const prefix = ctx.prefix || '!';
  return [
    'MEDIA CATEGORIES',
    ...MEDIA_RUNE_CATEGORIES.map((category) => `${prefix}mediarune ${category}`),
    '',
    'INDIVIDUAL CONTROLS',
    `${prefix}mediarune <type> on`,
    `${prefix}mediarune <type> off`,
    `${prefix}mediarune <type> mercy`,
    `${prefix}mediarune <type> grace`,
    `${prefix}mediarune <type> exile`,
    '',
    'GLOBAL CONTROLS',
    `${prefix}mediarune all on`,
    `${prefix}mediarune all off`,
    `${prefix}mediarune status`,
    `${prefix}mediarune help`,
  ];
}

function requireConfigurePermission(ctx) {
  if (!ctx.isGroup) throw new CommandError('Media Rune is configured inside a group.');
  if (!ctx.isOwner && !ctx.isSudo && !ctx.isAdmin) {
    throw new CommandError('Only group admins may configure Media Rune.');
  }
}

function logConfiguration(ctx, patch) {
  ctx.db.logModeration?.(
    ctx.chatJid,
    'media-rune-config',
    null,
    ctx.senderJid,
    JSON.stringify(patch),
  );
}

export default {
  name: 'mediarune',
  aliases: ['anti-media'],
  description: 'Configure group restrictions for stickers and other media.',
  category: 'atlas-rune',
  usage: 'mediarune <sticker|image|video|audio|document|all|status|help>',
  permissions: ['admin'],
  cooldownMs: 2000,
  async execute(ctx) {
    requireConfigurePermission(ctx);
    const [targetRaw, actionRaw, ...extra] = ctx.args.map((arg) => String(arg).toLowerCase());
    const target = targetRaw || 'status';
    const action = actionRaw || '';

    if (target === 'help') {
      if (action || extra.length) throw new CommandError(usage(ctx));
      await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', helpLines(ctx)));
      return;
    }

    if (target === 'status') {
      if (action || extra.length) throw new CommandError(usage(ctx));
      const lines = targetRaw
        ? statusLines(ctx)
        : [...statusLines(ctx), '', ...subcommandLines(ctx)];
      await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', lines));
      return;
    }

    if (target === 'all') {
      if (!['on', 'off'].includes(action) || extra.length) {
        throw new CommandError(`Use ${ctx.prefix}mediarune all on|off.`);
      }
      const enabled = action === 'on';
      ctx.db.runes.transaction(() => {
        for (const category of MEDIA_RUNE_CATEGORIES) {
          ctx.db.runes.setSetting(ctx.chatJid, category, { enabled });
        }
      });
      const patch = { all: { enabled } };
      logConfiguration(ctx, patch);
      await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', statusLines(ctx)));
      return { patched: true, patch };
    }

    if (!CATEGORY_SET.has(target)) {
      throw new CommandError(`Unknown media category "${target}". ${usage(ctx)}`);
    }
    if (!action || extra.length) {
      throw new CommandError(`Supported actions for ${target}: ${ACTIONS}. Use ${ctx.prefix}mediarune help.`);
    }

    const patch = {};
    if (action === 'on') patch.enabled = true;
    else if (action === 'off') patch.enabled = false;
    else if (MODE_SET.has(action)) patch.mode = action;
    else throw new CommandError(`Invalid action "${action}". Supported actions: ${ACTIONS}.`);

    ctx.db.runes.setSetting(ctx.chatJid, target, patch);
    logConfiguration(ctx, { [target]: patch });
    await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', statusLines(ctx)));
    return { patched: true, patch };
  },
};
