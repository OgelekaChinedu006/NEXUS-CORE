import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { menu, categoryMenu } from '../../lib/formatter.js';
import { pick } from '../../lib/helpers.js';
import { categorySelector, resolveCategoryTrigger } from '../../lib/registry.js';

const CAPTION_LIMIT = 1024;
const ASSETS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../lib/assets',
);


const recentBanners = [];

function selectBanner() {
  if (!existsSync(ASSETS_DIR)) return null;

  try {
    const assets = readdirSync(ASSETS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.jpe?g$/i.test(entry.name))
      .map((entry) => path.join(ASSETS_DIR, entry.name))
      .sort();

    if (assets.length === 0) return null;

    const available = assets.filter(
      (asset) => !recentBanners.includes(asset),
    );
    const selected = pick(available.length > 0 ? available : assets);

    if (!selected) return null;

    recentBanners.push(selected);
    if (recentBanners.length > 2) recentBanners.shift();

    return selected;
  } catch {
    return null;
  }
}



// function selectBanner() {
//   if (!existsSync(ASSETS_DIR)) return null;
//   try {
//     const assets = readdirSync(ASSETS_DIR, { withFileTypes: true })
//       .filter((entry) => entry.isFile() && /\.jpe?g$/i.test(entry.name))
//       .map((entry) => path.join(ASSETS_DIR, entry.name))
//       .sort();
//     return pick(assets) || null;
//   } catch {
//     return null;
//   }
// }

function buildCaption(params) {
  const full = menu(params);
  if (full.length <= CAPTION_LIMIT) return full;

  const { prefix, version, categories, total, botName, slogan } = params;
  const header = [
    `╭━━『 ${String(botName).toUpperCase()} 』━━╮`,
    `┃ PREFIX: ${prefix} • COMMANDS: ${total} • VERSION: ${version}`,
  ];
  const footer = '╰━━━━━━━━━━━━━━━━━━━━╯';
  const sections = categories.flatMap((category) => [
    `┣━━〔 ✦ ${category.label.toUpperCase()} 〕`,
    ...category.commands.map((command) => `┃ ⌁ ${prefix}${command.name}`),
  ]);
  const withSlogan = slogan ? [...header, `┃ ✦ ${slogan}`] : header;
  const structured = [...withSlogan, ...sections, footer].join('\n');
  if (structured.length <= CAPTION_LIMIT) return structured;

  const withoutSlogan = [...header, ...sections, footer].join('\n');
  if (withoutSlogan.length <= CAPTION_LIMIT) return withoutSlogan;

  const listedSections = [];
  for (const category of categories) {
    listedSections.push(`┣━━〔 ✦ ${category.label.toUpperCase()} 〕`);
    for (const command of category.commands) {
      listedSections.push(`${prefix}${command.name}`);
    }
  }
  const listed = [...header, ...listedSections, footer].join('\n');
  if (listed.length <= CAPTION_LIMIT) return listed;

  const shortHeader = [
    `╭━━『 ${String(botName).toUpperCase()} 』━━╮`,
    `┃ COMMANDS: ${total}`,
  ];
  const listedShort = [...shortHeader, ...listedSections, footer].join('\n');
  if (listedShort.length <= CAPTION_LIMIT) return listedShort;

  const listedBare = [...shortHeader, ...listedSections].join('\n');
  if (listedBare.length <= CAPTION_LIMIT) return listedBare;

  const shortCategorySections = categories.flatMap((category, index) => [
    index < 2
      ? `┣━━〔 ✦ ${category.label.toUpperCase()} 〕`
      : category.id.toUpperCase(),
    ...category.commands.map((command) => `${prefix}${command.name}`),
  ]);
  const compactListed = [...shortHeader, ...shortCategorySections].join('\n');
  if (compactListed.length <= CAPTION_LIMIT) return compactListed;

  const compactSections = [];
  for (const category of categories) {
    compactSections.push(
      `┣━━〔 ✦ ${category.label.toUpperCase()} 〕`,
      category.commands.map((command) => `${prefix}${command.name}`).join(', '),
    );
  }
  const compact = [...header, ...compactSections, footer].join('\n');
  if (compact.length <= CAPTION_LIMIT) return compact;

  const summaries = categories.map(
    (category) => `┃ ${category.label.toUpperCase()} (${category.commands.length})`,
  );
  for (const lines of [
    [...header, ...summaries, footer],
    [...header, ...categories.map((category) => `┃ ${category.label.toUpperCase()}`), footer],
    header,
  ]) {
    const text = lines.join('\n');
    if (text.length <= CAPTION_LIMIT) return text;
  }
  return header.join('\n');
}

export default {
  name: 'arise',
  aliases: ['menu', 'commands'],
  description: 'Reveal every bound curse, grouped by domain.',
  category: 'general',
  usage: 'arise [category]',
  permissions: ['public'],
  cooldownMs: 3000,
  async execute(ctx) {
    const filter = resolveCategoryTrigger(ctx.args[0]);
    const categories = ctx.registry.categories();
    const visible = filter
      ? categories.filter(
          (category) => category.id === filter,
        )
      : categories;

    if (ctx.args[0] && !filter) {
      ctx.markUsage?.();
      await ctx.reply([
        '☠️ UNKNOWN DOMAIN',
        '',
        `No category named "${ctx.args[0]}" is bound.`,
        '',
        'Available domains:',
        ...categories.map((category) => `▸ ${category.label} — ${ctx.prefix}${categorySelector(category.id)}`),
      ].join('\n'));
      return;
    }

    if (filter && visible.length === 1) {
      const menuText = categoryMenu({ prefix: ctx.prefix, category: visible[0] });
      const banner = typeof ctx.replyContent === 'function' ? selectBanner() : null;
      if (!banner) {
        await ctx.reply(menuText);
        return;
      }
      if (menuText.length > CAPTION_LIMIT) {
        await ctx.reply(menuText);
        return;
      }
      try {
        await ctx.replyContent({ image: { url: banner }, caption: menuText });
      } catch (error) {
        ctx.logger?.warn?.(`Shrine banner delivery failed: ${error.message}`);
        await ctx.reply(menuText);
      }
      return;
    }

    const menuParams = {
      prefix: ctx.prefix,
      version: ctx.config.version,
      categories: visible,
      total: ctx.registry.size,
      botName: ctx.config.botName,
      slogan: ctx.config.shrine.slogan,
    };
    const menuText = menu(menuParams);

    const banner = typeof ctx.replyContent === 'function' ? selectBanner() : null;
    if (!banner) {
      await ctx.reply(menuText);
      return;
    }

    try {
      await ctx.replyContent({ image: { url: banner }, caption: buildCaption(menuParams) });
    } catch (error) {
      ctx.logger?.warn?.(`Shrine banner delivery failed: ${error.message}`);
      await ctx.reply(menuText);
    }
  },
};
