import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(
  readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'),
);

export const BOT_NAME = 'ΠΣXUS CΩRΣ';
export const OWNER_DISPLAY = '☥ Ꮛ𝕸ᎮᏋ𝕽Ꭷ𝕽✞Ꮑ𝖀Ꮛ𝕷 ☥';
export const FOOTER = `⚡ POWERED BY ${BOT_NAME}`;
export const DEFAULT_WELCOME_TEMPLATE = [
  '╭━━━〔 👹 DOMAIN INCARNATION 〕━━━╮',
  '┃ 🔥 INTRUDER: {user}',
  '┃ 👑 THRONE OCCUPANTS: {count}',
  '┃ ⏳ ARRIVAL: {time}',
  '╰━━━━━━━━━━━━━━━━━━━━╯',
  '',
  '👹 {user} HAS ENTERED THE DOMAIN.',
  '',
  '> Welcome to {group}.',
  '',
  '🩸 DOMAIN RULES:',
  '',
  '> {rules}',
  '',
  FOOTER,
].join('\n');
export const DEFAULT_GOODBYE_TEMPLATE = [
  '╭━━━〔 ☠️ DOMAIN DEPARTURE 〕━━━╮',
  '┃ 🩸 SOUL REMOVED: {user}',
  '╰━━━━━━━━━━━━━━━━━━━━╯',
  '',
  '💀 {user} HAS LEFT THE DOMAIN.',
  '',
  '> One less soul. The King remains unmoved.',
  '',
  FOOTER,
].join('\n');


const DEFAULT_PROFANITY_WORDS = [
  'fuck',
  'shit',
  'bitch',
  'bastard',
  'asshole',
  'cunt',
  'dickhead',
  'motherfucker',
  'fucking',
  'fucked',
  'fucker',
  'fuckers',
  'fuckwit',
  'fuckface',
  'fuckhead',
  'fuckboy',
  'fuckoff',
  'clusterfuck',
  'dumbfuck',
  'fuckup',
  'fck',
  'fcking',
  'fuk',
  'fuking',
  'fukin',
  'fuckin',
  'fvck',
  'fvcking',
  'motherfuckers',
  'motherfucking',
  'mothafucker',
  'mothafucka',
  'mofo',
  'mfker',
  'shitty',
  'shitting',
  'bullshit',
  'horseshit',
  'dipshit',
  'shithead',
  'shitbag',
  'shitface',
  'shitstain',
  'shitshow',
  'apeshit',
  'batshit',
  'jackshit',
  'chickenshit',
  'shite',
  'shyt',
  'bitches',
  'bitchy',
  'bitching',
  'sonofabitch',
  'sob',
  'biatch',
  'bich',
  'bastards',
  'assholes',
  'arsehole',
  'arseholes',
  'asswipe',
  'asshat',
  'assclown',
  'asslicker',
  'dumbass',
  'jackass',
  'smartass',
  'wiseass',
  'fatass',
  'hardass',
  'lazyass',
  'badass',
  'kickass',
  'ahole',
  'azzhole',
  'cunts',
  'cuntface',
  'cuntbag',
  'dickheads',
  'dickwad',
  'dickweed',
  'dickbag',
  'dickface',
  'dickless',
  'cocksucker',
  'cocksuckers',
  'cockhead',
  'cockface',
  'prick',
  'pricks',
  'prickhead',
  'twat',
  'twats',
  'twatface',
  'wanker',
  'wankers',
  'wankstain',
  'tosser',
  'tossers',
  'bellend',
  'knobhead',
  'knobend',
  'pisshead',
  'pissoff',
  'pissed',
  'pissant',
  'douche',
  'douchebag',
  'douchebags',
  'douchecanoe',
  'scumbag',
  'dirtbag',
  'sleazebag',
  'scum',
  'scumbags',
  'whore',
  'whores',
  'slut',
  'sluts',
  'skank',
  'skanks',
  'slag',
  'bollocks',
  'bugger',
  'buggery',
  'bloodyhell',
  'goddamn',
  'goddamned',
  'goddamnit',
  'goddammit',
  'damnit',
  'dammit',
  'idiot',
  'idiots',
  'idiotic',
  'moron',
  'morons',
  'moronic',
  'fool',
  'fools',
  'foolish',
  'imbecile',
  'imbeciles',
  'dunce',
  'nitwit',
  'halfwit',
  'dimwit',
  'dimwits',
  'nitwits',
  'numbskull',
  'numskull',
  'bonehead',
  'blockhead',
  'airhead',
  'meathead',
  'lamebrain',
  'birdbrain',
  'peabrain',
  'knucklehead',
  'chucklehead',
  'simpleton',
  'ignoramus',
  'buffoon',
  'buffoons',
  'cretin',
  'cretins',
  'twit',
  'twits',
  'nincompoop',
  'doofus',
  'goofball',
  'dingbat',
  'dingus',
  'dolt',
  'dullard',
  'pinhead',
  'thickhead',
  'fathead',
  'shitforbrains',
  'loser',
  'losers',
  'jerk',
  'jerks',
  'jerkoff',
  'jerkface',
  'tool',
  'tools',
  'clown',
  'clowns',
  'punk',
  'punks',
  'git',
  'prat',
  'prats',
  'plonker',
  'pillock',
  'muppet',
  'numpty',
  'berk',
  'wazzock',
  'arse',
  'arses',
  'tosspot',
  'dickweeded',
  'fucknugget',
  'shitheadedness',
  'pissflap',
  'cockwomble',
  'knobjockey',
  'twatwaffle',
  'assbag',
  'assnugget',
  'fuckstick',
  'shitheel',
  'dirtbaggery',
  'scuzzbag',
  'sleaze',
  'sleazeball',
  'dirtball',
  'scuzzball',
  'lowlife',
  'dirtbagging',
  'bastardly',
  'bitchass',
  'bitchmade',
  'fuckass',
  'shitass',
  'dumbshit',
  'stupidass',
  'lameass',
  'weakass',
  'brokeass',
  'sorryass',
  'uglyass',
  'crazyass',
  'fuckery',
  'tomfoolery',
  'horseshithead',
  'bullshitter',
  'bullshitters',
  'craphead',
  'craphole',
  'dickhole',
  'assface',
  'buttface',
  'butthead',
  'butthole',
  'buttmunch',
  'buttwipe',
  'choad',
  'dillhole',
  'dipstick',
  'dingleberry',
  'fartface',
  'fartknocker',
  'gobshite',
  'numbnuts',
  'nutjob',
  'nutcase',
  'screwup',
  'screwball',
  'shithead',
];

// const DEFAULT_PROFANITY_WORDS = [
//   'fuck',
//   'shit',
//   'bitch',
//   'bastard',
//   'asshole',
//   'cunt',
//   'dickhead',
//   'motherfucker',
// ];

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function int(value, fallback, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizePrefix(value, fallback = '!') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 3 || /\s/.test(trimmed)) return fallback;
  return trimmed;
}

function normalizeJid(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!/^[^@\s]+@[^@\s]+$/.test(trimmed)) return null;
  const [user, domain] = trimmed.split('@');
  return `${user.split(':')[0]}@${domain}`;
}

export function inspectOwnerJid(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return { configured: false, jid: null, reason: 'missing' };
  }
  const trimmed = String(value).trim();
  if (!/^[^@\s]+@[^@\s]+$/.test(trimmed)) {
    return { configured: true, jid: null, reason: 'malformed' };
  }
  const [user, domain] = trimmed.split('@');
  const local = user.split(':')[0];
  if (!local || !domain) {
    return { configured: true, jid: null, reason: 'malformed' };
  }
  const jid = `${local}@${domain}`;
  if (jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) {
    return { configured: true, jid: null, reason: 'not-private' };
  }
  if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) {
    return { configured: true, jid: null, reason: 'unsupported-domain' };
  }
  return { configured: true, jid, reason: null };
}

export function normalizeOwnerJid(value) {
  return inspectOwnerJid(value).jid;
}

export function createConfig(env = process.env) {
  const authMethod = String(env.AUTH_METHOD || (env.PAIRING_NUMBER ? 'pairing' : 'qr')).toLowerCase();
  const pairingNumber = String(env.PAIRING_NUMBER || '').replace(/[^\d]/g, '');

  return Object.freeze({
    rootDir: ROOT_DIR,
    botName: BOT_NAME,
    ownerDisplay: OWNER_DISPLAY,
    footer: FOOTER,
    version: packageJson.version,
    baileysVersion: packageJson.dependencies['@whiskeysockets/baileys'],
    prefix: normalizePrefix(env.PREFIX),
    ownerJid: normalizeOwnerJid(env.OWNER_JID),
    dbPath: path.resolve(ROOT_DIR, env.DB_PATH || 'data/nexus-core.db'),
    sessionDir: path.resolve(ROOT_DIR, env.SESSION_DIR || 'data/session'),
    instanceLockFile: '.nexus.lock',
    commandsDir: path.resolve(ROOT_DIR, 'commands'),
    logLevel: String(env.LOG_LEVEL || 'info').toLowerCase(),
    timezone: env.TIMEZONE || 'UTC',
    locale: env.LOCALE || 'en-GB',
    auth: Object.freeze({
      method: authMethod === 'pairing' ? 'pairing' : 'qr',
      pairingNumber,
    }),
    reconnect: Object.freeze({
      baseDelayMs: int(env.RECONNECT_BASE_MS, 3000, { min: 500, max: 60000 }),
      maxDelayMs: int(env.RECONNECT_MAX_MS, 60000, { min: 1000, max: 300000 }),
      maxAttempts: int(env.RECONNECT_MAX_ATTEMPTS, 12, { min: 1, max: 100 }),
      jitter: 0.2,
    }),
    rateLimit: Object.freeze({
      windowMs: int(env.RATE_WINDOW_MS, 10000, { min: 1000, max: 60000 }),
      maxCommands: int(env.RATE_MAX_COMMANDS, 8, { min: 1, max: 100 }),
      noticeCooldownMs: 15000,
    }),
    executionTimeoutMs: int(env.EXECUTION_TIMEOUT_MS, 20000, { min: 1000, max: 120000 }),
    groupMetadataTtlMs: int(env.GROUP_METADATA_TTL_MS, 15000, { min: 1000, max: 120000 }),
    security: Object.freeze({
      spamWindowMs: int(env.SPAM_WINDOW_MS, 6000, { min: 1000, max: 60000 }),
      spamThreshold: int(env.SPAM_THRESHOLD, 7, { min: 3, max: 50 }),
      profanityWords: String(env.PROFANITY_WORDS || '')
        .split(',')
        .map((word) => word.trim().toLowerCase())
        .filter(Boolean)
        .concat(DEFAULT_PROFANITY_WORDS),
      actionCooldownMs: int(env.SECURITY_ACTION_COOLDOWN_MS, 30000, { min: 5000, max: 300000 }),
      maxMentions: int(env.MAX_MENTIONS, 500, { min: 10, max: 500 }),
    }),
    welcome: Object.freeze({
      defaultText: env.DEFAULT_WELCOME_TEXT || DEFAULT_WELCOME_TEMPLATE,
      defaultGoodbyeText: env.DEFAULT_GOODBYE_TEXT || DEFAULT_GOODBYE_TEMPLATE,
    }),
    
    ai: Object.freeze({
      provider: String(
        env.AI_PROVIDER ||
          (env.GROQ_API_KEY || env.GROQ_API_KEY_2 ? 'groq' : 'custom'),
      ).trim().toLowerCase(),
      
      groqApiKey: env.GROQ_API_KEY || '',
      groqApiKey2: env.GROQ_API_KEY_2 || '',
      cerebrasApiKey: env.CEREBRAS_API_KEY || '',
      
      
    
      // Legacy custom OpenAI-compatible provider support.
      baseUrl: (env.AI_BASE_URL || '').replace(/\/+$/, ''),
      apiKey: env.AI_API_KEY || '',
      model: env.AI_MODEL || '',
    
      timeoutMs: int(env.AI_TIMEOUT_MS, 30000, {
        min: 3000,
        max: 120000,
      }),
      maxTokens: int(env.AI_MAX_TOKENS, 700, {
        min: 64,
        max: 4000,
      }),
    }),

    odin: Object.freeze({
      apiKey: env.GROQ_API_KEY_ODIN || '',
    }),
    omen: Object.freeze({
      apiKey: env.GROQ_API_KEY_OMEN || '',
    }),
    isis: Object.freeze({
      unsplashAccessKey: env.UNSPLASH_ACCESS_KEY || '',
    }),

    media: Object.freeze({
      imageApiUrl: (env.IMAGE_API_URL || '').replace(/\/+$/, ''),
      imageApiKey: env.IMAGE_API_KEY || '',
      imageModel: env.IMAGE_MODEL || '',
      timeoutMs: int(env.MEDIA_TIMEOUT_MS, 45000, { min: 5000, max: 120000 }),
      waifuApiUrl: (env.WAIFU_API_URL || 'https://api.waifu.pics').replace(/\/+$/, ''),
    }),
    soundSticker: Object.freeze({
      maxDurationSeconds: int(env.SOUND_STICKER_MAX_SECONDS, 25, { min: 1, max: 60 }),
      maxInputBytes: int(env.SOUND_STICKER_MAX_INPUT_BYTES, 64 * 1024 * 1024, {
        min: 1024 * 1024,
        max: 200 * 1024 * 1024,
      }),
      maxStickerBytes: 500 * 1024,
      maxAudioBytes: 2 * 1024 * 1024,
      maxConcurrent: int(env.SOUND_STICKER_MAX_CONCURRENT, 1, { min: 1, max: 4 }),
      processTimeoutMs: int(env.SOUND_STICKER_PROCESS_TIMEOUT_MS, 60000, {
        min: 1000,
        max: 90000,
      }),
      jobTimeoutMs: int(env.SOUND_STICKER_JOB_TIMEOUT_MS, 110000, {
        min: 10000,
        max: 115000,
      }),
      ffmpegPath: String(env.FFMPEG_PATH || 'ffmpeg'),
      ffprobePath: String(env.FFPROBE_PATH || 'ffprobe'),
      resendCacheSize: 200,
      resendCacheTtlMs: 60 * 60 * 1000,
    }),
    translation: Object.freeze({
      apiUrl: (env.TRANSLATE_API_URL || '').replace(/\/+$/, ''),
      apiKey: env.TRANSLATE_API_KEY || '',
      timeoutMs: int(env.TRANSLATE_TIMEOUT_MS, 15000, { min: 3000, max: 60000 }),
    }),
    weather: Object.freeze({
      geocodeUrl: 'https://geocoding-api.open-meteo.com/v1/search',
      forecastUrl: 'https://api.open-meteo.com/v1/forecast',
      timeoutMs: int(env.WEATHER_TIMEOUT_MS, 15000, { min: 3000, max: 60000 }),
    }),
    shrine: Object.freeze({
      slogan: 'The King of Curses does not ask for obedience. He assumes it.',
    }),
    debug: bool(env.DEBUG, false),
  });
}
