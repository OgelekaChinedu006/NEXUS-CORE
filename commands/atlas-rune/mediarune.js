import { fullFrame } from '../../lib/formatter.js';
import { CommandError, commandUsageError, normalizeJid } from '../../lib/helpers.js';
import { canonicalUserJid, participantAliases } from '../../lib/identity.js';
import { MEDIA_RUNE_CATEGORIES, resolveRuneSetting } from '../../lib/runes.js';

const CATEGORY_SET = new Set(MEDIA_RUNE_CATEGORIES);
const MODE_SET = new Set(['mercy', 'grace', 'exile']);
const ACTIONS = 'on, off, mercy, grace, exile';

function usage(ctx) {
  return `Use ${ctx.prefix}mediarune <${MEDIA_RUNE_CATEGORIES.join('|')}|all|reset @user|status|help>.`;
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
    '├── reset @user — clear one participant’s Media Room history',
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
    `${prefix}mediarune reset @user`,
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
  usage: 'mediarune <sticker|image|video|audio|document|all|reset @user|status|help>',
  permissions: ['admin'],
  cooldownMs: 2000,
  async execute(ctx) {
    requireConfigurePermission(ctx);
    const [targetRaw, actionRaw, ...extra] = ctx.args.map((arg) => String(arg).toLowerCase());
    const target = targetRaw || 'status';
    const action = actionRaw || '';

    if (target === 'help') {
      if (action || extra.length) throw commandUsageError(usage(ctx));
      await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', helpLines(ctx)));
      return;
    }

    if (target === 'reset') {
      if (!action?.startsWith('@') || extra.length) {
        throw commandUsageError(`Use ${ctx.prefix}mediarune reset @user.`);
      }

      const mentionedJids = [...new Set(
        (ctx.mentions || []).map(normalizeJid).filter(Boolean),
      )];
      const participants = Array.isArray(ctx.groupMeta?.participants)
        ? ctx.groupMeta.participants
        : [];
      const targets = new Map();
      for (const mentionedJid of mentionedJids) {
        const matches = participants.filter((participant) =>
          participantAliases(participant).includes(mentionedJid));
        if (matches.length !== 1) {
          throw commandUsageError('Mention exactly one current group participant to reset.');
        }
        const participant = matches[0];
        const canonicalJid = canonicalUserJid(ctx.groupMeta, mentionedJid);
        const existing = targets.get(canonicalJid);
        if (existing && existing !== participant) {
          throw commandUsageError('Mention exactly one current group participant to reset.');
        }
        targets.set(canonicalJid, participant);
      }
      if (targets.size !== 1) {
        throw commandUsageError('Mention exactly one current group participant to reset.');
      }

      const [[targetJid, participant]] = targets;
      const ids = participantAliases(participant);
      if (!ids.includes(targetJid)) ids.unshift(targetJid);
      let changes = 0;
      for (const id of ids) {
        for (const category of MEDIA_RUNE_CATEGORIES) {
          changes += ctx.db.runes.resetViolation(ctx.chatJid, id, category);
          ctx.db.runes.releaseEvent?.(`mercy:${ctx.chatJid}:${id}`, category);
        }
      }
      ctx.db.logAudit?.(ctx.senderJid, 'media-rune-reset', targetJid, ctx.chatJid);
      await ctx.reply(
        fullFrame('🧿 ATLAS MEDIA RUNE', [
          `🩸 SOUL: @${targetJid.split('@')[0]}`,
          `⛓ CATEGORY RECORDS CLEARED: ${changes}`,
          'Only this participant’s Media Room history in this group was touched.',
        ]),
        { mentions: [targetJid] },
      );
      return { reset: true, targetJid, changes };
    }

    if (target === 'status') {
      if (action || extra.length) throw commandUsageError(usage(ctx));
      const lines = targetRaw
        ? statusLines(ctx)
        : [...statusLines(ctx), '', ...subcommandLines(ctx)];
      await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', lines));
      return;
    }

    if (target === 'all') {
      if (!['on', 'off'].includes(action) || extra.length) {
        throw commandUsageError(`Use ${ctx.prefix}mediarune all on|off.`);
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
      throw commandUsageError(`Unknown media category "${target}". ${usage(ctx)}`);
    }
    if (!action || extra.length) {
      throw commandUsageError(`Supported actions for ${target}: ${ACTIONS}. Use ${ctx.prefix}mediarune help.`);
    }

    const patch = {};
    if (action === 'on') patch.enabled = true;
    else if (action === 'off') patch.enabled = false;
    else if (MODE_SET.has(action)) patch.mode = action;
    else throw commandUsageError(`Invalid action "${action}". Supported actions: ${ACTIONS}.`);

    ctx.db.runes.setSetting(ctx.chatJid, target, patch);
    logConfiguration(ctx, { [target]: patch });
    await ctx.reply(fullFrame('🧿 ATLAS MEDIA RUNE', statusLines(ctx)));
    return { patched: true, patch };
  },
};
