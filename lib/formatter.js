
import { FOOTER, BOT_NAME } from '../config/config.js';
import { displayMention, sanitizeField } from './helpers.js';

const TOP = '╭━━『';
const TOP_END = '』━━╮';
const BOTTOM = '╰━━━━━━━━━━━━━━━━━━━━╯';
const DIVIDER = '┣━━━━━━━━━━━━━━━━━━━━';

function toLines(lines) {
  const flat = [];
  for (const line of lines ?? []) {
    if (Array.isArray(line)) flat.push(...line);
    else if (line !== null && line !== undefined && line !== '') flat.push(String(line));
  }
  return flat;
}

export function fullFrame(title, lines = [], { showFooter = true, footer = FOOTER } = {}) {
  const body = toLines(lines).map((line) => (line === '' ? '┃' : `┃ ${line}`));
  const parts = [`${TOP} ${title} ${TOP_END}`, ...(body.length ? [DIVIDER, ...body] : []), BOTTOM];
  if (showFooter) parts.push('', footer);
  return parts.join('\n');
}

export function compactFrame(title, lines = [], { showFooter = true, footer = FOOTER } = {}) {
  const body = toLines(lines).map((line) => `▸ ${line}`);
  const parts = [`⛓ ${title}`, ...body];
  if (showFooter) parts.push('', footer);
  return parts.join('\n');
}

export function directResponse(title, body, { showFooter = true, footer = FOOTER } = {}) {
  const parts = [`🔥 ${title}`, '', String(body ?? '').trim()];
  if (showFooter) parts.push('', footer);
  return parts.join('\n');
}

export function errorResponse(message) {
  return fullFrame('☠️ CURSE REJECTED', [`🩸 ${message}`]);
}

export function successResponse(title, message) {
  return fullFrame(`👹 ${title}`, [`🩸 ${message}`]);
}

export function warningResponse(message) {
  return compactFrame('⚠️ DOMAIN WARNING', [message]);
}

export function formatCommandLine(prefix, command) {
  return `▸ ${prefix}${command.name} — ${command.description}`;
}

function menuSection(label) {
  return `┣━━〔 ${label} 〕`;
}

export function menu({
  prefix,
  version,
  categories,
  total,
  botName = BOT_NAME,
  slogan = '',
  footer = FOOTER,
}) {
  const approved = [
    ['general', 'Ⅰ', '𓂀', 'THE SHRINE', "The King's Origin"],
    ['domain', 'Ⅱ', '♜', 'DOMAIN', 'Territorial Authority'],
    ['security', 'Ⅲ', '⛨', 'SECURITY', 'Laws and Defense'],
    ['sovereign', 'Ⅳ', '♛', 'SOVEREIGN', 'Absolute Authority'],
    ['atlas-rune', 'Ⅴ', 'ᛟ', 'ATLAS RUNES', 'Ancient Inscriptions'],
    ['economy', 'Ⅵ', '◈', 'ECONOMY', 'The Royal Treasury'],
    ['fun', 'Ⅶ', '⌬', 'CHAOS', 'Trials and Games'],
    ['ai', 'Ⅷ', '☼', 'THE ORACLE', 'Divine Intelligence'],
    ['media', 'Ⅸ', '𖤍', 'THE RELIC', 'Media and Relics'],
    ['utility', 'Ⅹ', '⚙', 'UTILITIES', 'Sovereign Instruments'],
  ];
  const populated = new Set(categories.map((category) => category.id));
  const lines = [
    '╔═══〔 𖤍 〕════════════════════╗',
    '║          ΠΣXUS CΩRΣ          ║',
    '╚════════════════〔 𖤍 〕═══════╝',
    '║',
    '║      ⟦ THE IMPERIAL INDEX ⟧',
    '║',
    '║       TEN DOMAINS',
    '║       ONE SOVEREIGN',
    '║',
    '╠══════════════════════════════╣',
    '║',
  ];
  for (const [id, numeral, symbol, name, description] of approved) {
    if (!populated.has(id)) continue;
    lines.push(`║ ${numeral} ${symbol} ╔══〔 ${name} 〕══╗`);
    lines.push(`║    └─⟡ ${description}`);
    lines.push('║');
  }
  lines.push(
    '╠══════════════════════════════╣',
    '║',
    '║      𓂀 THE ARCHIVE AWAITS 𓂀',
    '║',
    '║       ⟦ KNOW YOUR PLACE,',
    '║           WEAKLING. ⟧',
    '║',
    '╚══════════════════════════════╝',
  );
  return lines.join('\n');
}

const CATEGORY_SUBMENUS = Object.freeze({
  general: {
    numeral: 'Ⅰ',
    ornament: '𓂀',
    title: 'THE SHRINE',
    writeup: 'The King’s Origin',
    heading: '𓂀 SACRED COMMANDS',
    closing: 'THE SHRINE IS SEALED',
  },
  domain: {
    numeral: 'Ⅱ',
    ornament: '♜',
    title: 'DOMAIN',
    writeup: 'Territorial Authority',
    heading: '♜ TERRITORIAL COMMANDS',
    closing: 'DOMAIN IS SECURED',
  },
  security: {
    numeral: 'Ⅲ',
    ornament: '⛨',
    title: 'SECURITY',
    writeup: 'Laws and Defense',
    heading: '⛨ DEFENSIVE DECREES',
    closing: 'THE LAWS ARE ENFORCED',
  },
  sovereign: {
    numeral: 'Ⅳ',
    ornament: '♛',
    title: 'SOVEREIGN',
    writeup: 'Absolute Authority',
    heading: '♛ ROYAL DECREES',
    closing: 'THE THRONE IS SEALED',
  },
  'atlas-rune': {
    numeral: 'Ⅴ',
    ornament: 'ᛟ',
    title: 'ATLAS RUNES',
    writeup: 'Ancient Inscriptions',
    heading: 'ᛟ INSCRIBED RUNES',
    closing: 'THE RUNES ARE BOUND',
  },
  economy: {
    numeral: 'Ⅵ',
    ornament: '◈',
    title: 'ECONOMY',
    writeup: 'The Royal Treasury',
    heading: '◈ TREASURY LEDGER',
    closing: 'THE TREASURY IS SEALED',
  },
  fun: {
    numeral: 'Ⅶ',
    ornament: '⌬',
    title: 'CHAOS',
    writeup: 'Trials and Games',
    heading: '⌬ CHAOS TRIALS',
    closing: 'CHAOS IS SEALED',
  },
  ai: {
    numeral: 'Ⅷ',
    ornament: '☼',
    title: 'THE ORACLE',
    writeup: 'Divine Intelligence',
    heading: '☼ CELESTIAL KNOWLEDGE',
    closing: 'THE ORACLE IS SEALED',
  },
  media: {
    numeral: 'Ⅸ',
    ornament: '𖤍',
    title: 'THE RELIC',
    writeup: 'Media and Relics',
    heading: '𖤍 RELIC COLLECTION',
    closing: 'THE RELIC IS SEALED',
  },
  utility: {
    numeral: 'Ⅹ',
    ornament: '⚙',
    title: 'UTILITIES',
    writeup: 'Sovereign Instruments',
    heading: '⚙ IMPERIAL INSTRUMENTS',
    closing: 'THE INSTRUMENTS ARE SEALED',
  },
});

export function categoryMenu({ prefix, category }) {
  const identity = CATEGORY_SUBMENUS[category.id];
  if (!identity) return '';
  const lines = [
    '╔══════〔 𖤍 〕════════════╗',
    '║       ΠΣXUS CΩRΣ       ║',
    '╚════════════════〔 𖤍 〕╝',
    '║',
    `║ ${identity.numeral} · ${identity.title}`,
    `║ ${identity.ornament} ${identity.writeup}`,
    '║',
    `║ ${identity.heading}`,
    '║',
  ];
  for (const command of category.commands) {
    lines.push(`║ ${identity.ornament} ${prefix}${command.name}`);
  }
  lines.push(
    '╟────────────────────────',
    `║ ${identity.ornament} ${identity.closing}`,
    '║',
    `║ ⟡ RETURN TO INDEX: ${prefix}menu`,
    '╚════════════════════════╝',
  );
  return lines.join('\n');
}

export function renderTemplate(template, values) {
  let output = String(template ?? '');
  for (const [key, value] of Object.entries(values)) {
    output = output.split(`{${key}}`).join(value);
  }
  return output;
}

function ensureFooter(text, footer = FOOTER) {
  return text.includes('POWERED BY') ? text : `${text.trimEnd()}\n\n${footer}`;
}

export function welcomeMessage({
  userJid,
  groupName,
  memberCount,
  rules,
  time,
  template,
  footer = FOOTER,
}) {
  const safeRules = sanitizeField(rules, 900) || 'No laws have been inscribed. The strong decide.';
  const values = {
    user: displayMention(userJid),
    group: sanitizeField(groupName, 120) || 'this domain',
    count: String(Number(memberCount) || 0),
    rules: safeRules,
    time: sanitizeField(time, 80),
  };
  return ensureFooter(renderTemplate(template, values), footer);
}

export function goodbyeMessage({
  userJid,
  groupName,
  memberCount,
  rules,
  time,
  template,
  footer = FOOTER,
}) {
  const values = {
    user: displayMention(userJid),
    group: sanitizeField(groupName, 120) || 'this domain',
    count: String(Number(memberCount) || 0),
    rules: sanitizeField(rules, 900) || 'The law does not mourn.',
    time: sanitizeField(time, 80),
  };
  return ensureFooter(renderTemplate(template, values), footer);
}

export function progressBar(current, total, width = 10) {
  const safeTotal = Math.max(1, Number(total) || 1);
  const ratio = Math.min(1, Math.max(0, Number(current) / safeTotal));
  const filled = Math.round(ratio * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))} ${Math.round(ratio * 100)}%`;
}

export function bulletList(items) {
  return toLines(items).map((item) => `▸ ${item}`);
}

export { FOOTER, BOT_NAME };
