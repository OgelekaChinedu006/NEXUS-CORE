import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import { MALICE_SETTING_KEY, NexusDatabase } from '../lib/database.js';
import { CommandError } from '../lib/helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const logger = createLogger({ level: 'silent' });

const PRIORITY_COMMANDS = [
  'arise', 'beg', 'pulse', 'manifest', 'eternity', 'sovereign', 'territory', 'dominion',
  'footprint', 'soulscan', 'vessel', 'oracle', 'sigil',
  'cleave', 'silence', 'unsilence', 'release', 'ascend', 'crush', 'dismantle', 'summon', 'shadowtag', 'converge',
  'condemn', 'pardon', 'domainlink',
  'malevolent', 'profanity', 'overwhelm', 'vigil', 'judgment', 'welcome', 'departure',
  'linkrune', 'mentionrune', 'spamrune', 'botrune', 'callrune', 'mediarune',
  'farewell', 'law', 'doctrine',
  'regime', 'edictor', 'bind', 'unbind', 'mode', 'reawaken', 'alliance', 'absence', 'malice',
];

let registryPromise;
function registry() {
  registryPromise ??= loadCommands(path.join(ROOT, 'commands'), logger);
  return registryPromise;
}

function baseConfig(overrides = {}) {
  return {
    prefix: '!',
    ownerJid: 'owner@s.whatsapp.net',
    ownerDisplay: 'The Sovereign',
    botName: 'TEST CORE',
    version: '1.0.0',
    baileysVersion: '7.0.0-rc14',
    locale: 'en-GB',
    timezone: 'UTC',
    shrine: { slogan: 'The King does not ask.' },
    security: { maxMentions: 500 },
    ...overrides,
  };
}

function context(overrides = {}) {
  const replies = [];
  const ctx = {
    prefix: '!',
    args: [],
    argsText: '',
    senderJid: 'admin@s.whatsapp.net',
    botJid: 'bot@s.whatsapp.net',
    targetJid: null,
    targetJids: [],
    isGroup: true,
    isOwner: false,
    isSudo: false,
    isAdmin: true,
    isBotAdmin: true,
    chatJid: '120363000000000000@g.us',
    config: baseConfig(),
    groupMeta: {
      owner: 'creator@s.whatsapp.net',
      participants: [
        { id: 'admin@s.whatsapp.net', admin: 'admin' },
        { id: 'member@s.whatsapp.net' },
        { id: 'bot@s.whatsapp.net', admin: 'admin' },
        { id: 'creator@s.whatsapp.net', admin: 'superadmin' },
      ],
    },
    group: { max_warnings: 3, welcome_enabled: 0, goodbye_enabled: 0, rules: null, sealed: 0 },
    connection: {},
    registry: null,
    logger,
    markUsage: () => {},
    reply: async (text, options = {}) => {
      replies.push({ text, options });
      return { ok: true };
    },
    ...overrides,
  };
  return { ctx, replies };
}

test('registry loads every command with complete metadata and no alias conflicts', async () => {
  const loaded = await registry();
  assert.ok(loaded.size >= PRIORITY_COMMANDS.length);
  for (const command of loaded.all()) {
    assert.match(command.name, /^[a-z][a-z0-9]{1,31}$/);
    assert.ok(command.description.length >= 3);
    assert.ok(command.category);
    assert.ok(command.usage);
    assert.equal(typeof command.execute, 'function');
    assert.ok(Array.isArray(command.aliases));
    assert.ok(command.permissions.length > 0);
    assert.match(command.source, /commands[\\/]/);
  }
});

test('every roadmap priority command is implemented and loadable', async () => {
  const loaded = await registry();
  for (const name of PRIORITY_COMMANDS) {
    assert.ok(loaded.get(name), `missing priority command: ${name}`);
  }
});

test('atlas-rune commands load exactly once from commands/atlas-rune', async () => {
  const loaded = await registry();
  const runeNames = [
    'linkrune', 'mentionrune', 'spamrune', 'botrune', 'callrune', 'groupstatusrune', 'mediarune',
  ];
  const categories = loaded.categories();
  const atlas = categories.find((category) => category.id === 'atlas-rune');
  assert.ok(atlas);
  assert.equal(atlas.label, 'ATLAS RUNES');
  assert.equal(atlas.commands.length, runeNames.length);
  assert.deepEqual(atlas.commands.map((command) => command.name).sort(), [...runeNames].sort());
  for (const name of runeNames) {
    const command = loaded.get(name);
    assert.equal(command.category, 'atlas-rune');
    assert.match(command.source, /commands[\\/]atlas-rune[\\/]/);
    assert.doesNotMatch(command.source, /commands[\\/]security[\\/]/);
    assert.doesNotMatch(command.source, /commands[\\/]sovereign[\\/]/);
  }
  assert.equal(loaded.get('anti-media'), loaded.get('mediarune'));
  assert.deepEqual(loaded.get('mediarune').aliases, ['anti-media']);
  assert.equal(loaded.get('malevolent').category, 'security');
  assert.equal(loaded.get('overwhelm').category, 'security');
  assert.equal(loaded.get('lockdown').category, 'domain');
  assert.match(loaded.get('malevolent').source, /commands[\\/]security[\\/]malevolent\.js$/);
  assert.doesNotMatch(loaded.get('malevolent').source, /security[\\/]security/);
});

test('arise renders a menu whose advertised count matches the registry', async () => {
  const loaded = await registry();
  assert.equal(loaded.get('arise'), loaded.get('menu'));
  assert.equal(loaded.get('arise'), loaded.get('commands'));
  assert.equal(loaded.get('shrine'), null);
  const { ctx, replies } = context({ registry: loaded, args: [], argsText: '' });
  await loaded.get('arise').execute(ctx);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /THE IMPERIAL INDEX/);
  assert.match(replies[0].text, /TEN DOMAINS/);
  assert.match(replies[0].text, /ONE SOVEREIGN/);
  assert.match(replies[0].text, /^╔═══〔 𖤍 〕/);
  const expectedEntries = [
    "║ Ⅰ 𓂀 ╔══〔 THE SHRINE 〕══╗\n║    └─⟡ The King's Origin",
    '║ Ⅱ ♜ ╔══〔 DOMAIN 〕══╗\n║    └─⟡ Territorial Authority',
    '║ Ⅲ ⛨ ╔══〔 SECURITY 〕══╗\n║    └─⟡ Laws and Defense',
    '║ Ⅳ ♛ ╔══〔 SOVEREIGN 〕══╗\n║    └─⟡ Absolute Authority',
    '║ Ⅴ ᛟ ╔══〔 ATLAS RUNES 〕══╗\n║    └─⟡ Ancient Inscriptions',
    '║ Ⅵ ◈ ╔══〔 ECONOMY 〕══╗\n║    └─⟡ The Royal Treasury',
    '║ Ⅶ ⌬ ╔══〔 CHAOS 〕══╗\n║    └─⟡ Trials and Games',
    '║ Ⅷ ☼ ╔══〔 THE ORACLE 〕══╗\n║    └─⟡ Divine Intelligence',
    '║ Ⅸ 𖤍 ╔══〔 THE RELIC 〕══╗\n║    └─⟡ Media and Relics',
    '║ Ⅹ ⚙ ╔══〔 UTILITIES 〕══╗\n║    └─⟡ Sovereign Instruments',
  ];
  for (const entry of expectedEntries) assert.ok(replies[0].text.includes(entry), entry);
  assert.doesNotMatch(replies[0].text, /!arise/);
  assert.doesNotMatch(replies[0].text, /!beg/);
  assert.doesNotMatch(replies[0].text, /DOMAIN CONTROL|THE CHAOS REALM|THE ORACLE SANCTUM|THE RELIC SANCTUM/);
});

test('arise image captions keep one command per line under the 1024 limit', async () => {
  const loaded = await registry();
  const contents = [];
  const { ctx, replies } = context({ registry: loaded, args: [], argsText: '' });
  ctx.replyContent = async (content) => {
    contents.push(content);
    return { ok: true };
  };
  await loaded.get('arise').execute(ctx);
  assert.equal(replies.length, 0);
  assert.equal(contents.length, 1);
  assert.ok(contents[0].image?.url);
  const caption = contents[0].caption;
  assert.ok(caption.length <= 1024);
  assert.match(caption, /THE IMPERIAL INDEX/);
  assert.doesNotMatch(caption, /!arise/);
});

test('arise filters categories and rejects unknown categories', async () => {
  const loaded = await registry();
  const filtered = context({
    registry: loaded,
    args: ['sovereign'],
    argsText: 'sovereign',
  });
  await loaded.get('arise').execute(filtered.ctx);
  assert.match(filtered.replies[0].text, /SOVEREIGN/);
  assert.match(filtered.replies[0].text, /!regime/);

  const unknown = context({ registry: loaded, args: ['nope'], argsText: 'nope' });
  await loaded.get('arise').execute(unknown.ctx);
  assert.match(unknown.replies[0].text, /UNKNOWN DOMAIN/);
  assert.match(unknown.replies[0].text, /Available domains/);
  assert.match(unknown.replies[0].text, /!the shrine/);
  assert.match(unknown.replies[0].text, /!atlas-runes/);
  assert.match(unknown.replies[0].text, /!utilities/);
});

test('arise renders every populated category submenu with only its registered commands', async () => {
  const loaded = await registry();
  const categoryTriggers = {
    general: 'the shrine',
    domain: 'domain',
    security: 'security',
    sovereign: 'sovereign',
    'atlas-rune': 'atlas-runes',
    economy: 'economy',
    fun: 'chaos',
    ai: 'oracle',
    media: 'relic',
    utility: 'utilities',
  };
  const categoryIdentities = {
    general: 'THE SHRINE',
    domain: 'DOMAIN',
    security: 'SECURITY',
    sovereign: 'SOVEREIGN',
    'atlas-rune': 'ATLAS RUNES',
    economy: 'ECONOMY',
    fun: 'CHAOS',
    ai: 'THE ORACLE',
    media: 'THE RELIC',
    utility: 'UTILITIES',
  };
  assert.equal(loaded.categories().length, 10);

  for (const category of loaded.categories()) {
    const trigger = categoryTriggers[category.id];
    const { ctx, replies } = context({
      registry: loaded,
      args: [trigger],
      argsText: trigger,
    });
    await loaded.get('arise').execute(ctx);
    assert.equal(replies.length, 1);
    assert.ok(replies[0].text.length <= 1024);
    assert.ok(replies[0].text.includes(`· ${categoryIdentities[category.id]}`));
    assert.doesNotMatch(replies[0].text, /DOMAIN CONTROL|THE CHAOS REALM|THE ORACLE SANCTUM|THE RELIC SANCTUM/);

    const names = new Set(category.commands.map((command) => command.name));
    for (const command of category.commands) {
      assert.match(replies[0].text, new RegExp(`!${command.name}(?:\\n|$)`));
    }
    for (const other of loaded.categories()) {
      if (other.id === category.id) continue;
      for (const command of other.commands) {
        if (!names.has(command.name)) {
          assert.doesNotMatch(replies[0].text, new RegExp(`!${command.name}(?:\\n|$)`));
        }
      }
    }
  }
});

test('category command conflicts preserve vigil wealth and sovereign-info access', async () => {
  const loaded = await registry();
  assert.equal(loaded.get('vigil').aliases.includes('security'), true);
  assert.equal(loaded.get('wealth').aliases.includes('economy'), true);
  assert.equal(loaded.get('sovereign').aliases.includes('sovereign-info'), true);
  assert.equal(loaded.get('vigil').aliases.includes('security-status'), true);
  assert.equal(loaded.get('wealth').aliases.includes('economy-status'), true);
  assert.equal(loaded.get('oracle').aliases.includes('oracle-info'), true);
  assert.equal(loaded.get('sovereign-info'), loaded.get('sovereign'));
  assert.equal(loaded.get('vigil'), loaded.get('security'));
  assert.equal(loaded.get('wealth'), loaded.get('economy'));
  assert.equal(loaded.get('oracle-info'), loaded.get('oracle'));
  assert.equal(loaded.get('security-status'), loaded.get('vigil'));
  assert.equal(loaded.get('economy-status'), loaded.get('wealth'));
});

test('category submenu caption keeps the shared image delivery path', async () => {
  const loaded = await registry();
  const contents = [];
  const { ctx, replies } = context({
    registry: loaded,
    args: ['oracle'],
    argsText: 'oracle',
  });
  ctx.replyContent = async (content) => {
    contents.push(content);
    return { ok: true };
  };
  await loaded.get('arise').execute(ctx);
  assert.equal(replies.length, 0);
  assert.equal(contents.length, 1);
  assert.ok(contents[0].image?.url);
  assert.match(contents[0].caption, /· THE ORACLE/);
  assert.match(contents[0].caption, /!thoth/);
});

test('beg reports precise usage and rejects unknown commands', async () => {
  const loaded = await registry();
  const known = context({ registry: loaded, args: ['cleave'], argsText: 'cleave' });
  await loaded.get('beg').execute(known.ctx);
  assert.match(known.replies[0].text, /CLEAVE/);
  assert.match(known.replies[0].text, /!cleave <@user> \[reason\]/);
  assert.match(known.replies[0].text, /group admins/);

  const unknown = context({ registry: loaded, args: ['fake'], argsText: 'fake' });
  await loaded.get('beg').execute(unknown.ctx);
  assert.match(unknown.replies[0].text, /NO SUCH CURSE/);
});

test('regime changes and resets the global prefix while rejecting invalid prefixes', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('regime');
  const { ctx, replies } = context({ db, isOwner: true });

  ctx.args = ['status'];
  await command.execute(ctx);
  assert.match(replies.at(-1).text, /GLOBAL PREFIX: !/);

  ctx.args = ['prefix', '#'];
  await command.execute(ctx);
  assert.equal(db.getSetting('prefix'), '#');
  assert.match(replies.at(-1).text, /GLOBAL PREFIX: #/);

  ctx.args = ['prefix', 'reset'];
  await command.execute(ctx);
  assert.equal(db.getSetting('prefix', '!'), '!');

  ctx.args = ['prefix', 'too long'];
  await assert.rejects(() => command.execute(ctx), CommandError);
});

test('bind and unbind manage sudo users without blessing the owner or bot', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const bind = loaded.get('bind');
  const unbind = loaded.get('unbind');
  const { ctx, replies } = context({ db, isOwner: true, commandName: 'bind', command: bind });

  ctx.args = [];
  ctx.targetJid = 'member@s.whatsapp.net';
  await bind.execute(ctx);
  assert.equal(db.isOperator('member@s.whatsapp.net'), true);
  assert.match(replies.at(-1).text, /USER BOUND/);

  ctx.args = ['list'];
  ctx.targetJid = null;
  await bind.execute(ctx);
  assert.match(replies.at(-1).text, /BOUND USERS/);
  assert.match(replies.at(-1).text, /@member/);

  ctx.commandName = 'unbind';
  ctx.command = unbind;
  ctx.args = [];
  ctx.targetJid = 'member@s.whatsapp.net';
  await unbind.execute(ctx);
  assert.equal(db.isOperator('member@s.whatsapp.net'), false);
  assert.match(replies.at(-1).text, /USER UNBOUND/);

  ctx.commandName = 'bind';
  ctx.command = bind;
  ctx.args = [];
  ctx.targetJid = 'owner@s.whatsapp.net';
  await assert.rejects(() => bind.execute(ctx), /Sovereign/);

  ctx.targetJid = 'bot@s.whatsapp.net';
  await assert.rejects(() => bind.execute(ctx), /vessel cannot be bound/);

  ctx.args = [];
  ctx.targetJid = null;
  await assert.rejects(() => bind.execute(ctx), /bind @user/);

  ctx.commandName = 'unbind';
  ctx.command = unbind;
  await assert.rejects(() => unbind.execute(ctx), /unbind @user/);

  ctx.commandName = 'bind';
  ctx.command = bind;
  ctx.args = ['list'];
  ctx.targetJid = 'member@s.whatsapp.net';
  await bind.execute(ctx);
  assert.match(replies.at(-1).text, /BOUND USERS/);
});

test('operator and alliance commands reject trailing arguments without mutating state', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const isUsage = (error) => error instanceof CommandError && error.code === 'COMMAND_USAGE';
  const target = 'member@s.whatsapp.net';

  const bind = loaded.get('bind');
  const malformedBind = context({
    db,
    isOwner: true,
    args: [target, 'extra'],
    targetJid: target,
  });
  await assert.rejects(() => bind.execute(malformedBind.ctx), isUsage);
  assert.equal(db.isOperator(target), false);

  const unbind = loaded.get('unbind');
  db.addOperator(target, 'owner@s.whatsapp.net');
  const malformedUnbind = context({
    db,
    isOwner: true,
    args: [target, 'extra'],
    targetJid: target,
  });
  await assert.rejects(() => unbind.execute(malformedUnbind.ctx), isUsage);
  assert.equal(db.isOperator(target), true);

  const alliance = loaded.get('alliance');
  const malformedList = context({ db, args: ['list', 'extra'] });
  await assert.rejects(() => alliance.execute(malformedList.ctx), isUsage);

  const malformedAdd = context({
    db,
    args: ['add', target, 'extra'],
    targetJid: target,
  });
  await assert.rejects(() => alliance.execute(malformedAdd.ctx), isUsage);
  assert.equal(db.isAlly(malformedAdd.ctx.chatJid, target), false);

  db.addAlly(malformedAdd.ctx.chatJid, target, malformedAdd.ctx.senderJid);
  const malformedRemove = context({
    db,
    args: ['remove', target, 'extra'],
    targetJid: target,
  });
  await assert.rejects(() => alliance.execute(malformedRemove.ctx), isUsage);
  assert.equal(db.isAlly(malformedRemove.ctx.chatJid, target), true);
});

test('reply-target operator and alliance commands reject trailing arguments but retain valid forms', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const target = 'member@s.whatsapp.net';
  const isUsage = (error) => error instanceof CommandError && error.code === 'COMMAND_USAGE';
  const replyToTarget = { participant: target };

  const malformedBind = context({
    db,
    isOwner: true,
    args: ['extra'],
    targetJid: target,
    quoted: replyToTarget,
  });
  await assert.rejects(() => loaded.get('bind').execute(malformedBind.ctx), isUsage);
  assert.equal(db.isOperator(target), false);
  assert.equal(malformedBind.replies.length, 0);

  const validBind = context({ db, isOwner: true, targetJid: target, quoted: replyToTarget });
  await loaded.get('bind').execute(validBind.ctx);
  assert.equal(db.isOperator(target), true);

  const malformedUnbind = context({
    db,
    isOwner: true,
    args: ['extra'],
    targetJid: target,
    quoted: replyToTarget,
  });
  await assert.rejects(() => loaded.get('unbind').execute(malformedUnbind.ctx), isUsage);
  assert.equal(db.isOperator(target), true);
  assert.equal(malformedUnbind.replies.length, 0);

  const validUnbind = context({ db, isOwner: true, targetJid: target, quoted: replyToTarget });
  await loaded.get('unbind').execute(validUnbind.ctx);
  assert.equal(db.isOperator(target), false);

  const malformedAlliance = context({
    db,
    args: ['add', 'extra'],
    targetJid: target,
    quoted: replyToTarget,
  });
  await assert.rejects(() => loaded.get('alliance').execute(malformedAlliance.ctx), isUsage);
  assert.equal(db.isAlly(malformedAlliance.ctx.chatJid, target), false);
  assert.equal(malformedAlliance.replies.length, 0);

  const validAlliance = context({
    db,
    args: ['add'],
    targetJid: target,
    quoted: replyToTarget,
  });
  await loaded.get('alliance').execute(validAlliance.ctx);
  assert.equal(db.isAlly(validAlliance.ctx.chatJid, target), true);
});

test('legacy sudo and edictor aliases stay compatible and owner-protected', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('edictor');
  assert.equal(loaded.get('sudo'), command);
  assert.equal(loaded.get('operators'), command);
  assert.equal(loaded.get('bind'), command);
  assert.notEqual(loaded.get('unbind'), command);
  assert.deepEqual(command.permissions, ['owner']);
  assert.deepEqual(loaded.get('unbind').permissions, ['owner']);

  const { ctx, replies } = context({ db, isOwner: true, commandName: 'sudo', command });
  ctx.args = ['add'];
  ctx.targetJid = 'member@s.whatsapp.net';
  await command.execute(ctx);
  assert.equal(db.isOperator('member@s.whatsapp.net'), true);
  assert.match(replies.at(-1).text, /USER BOUND/);

  ctx.commandName = 'edictor';
  ctx.args = ['list'];
  ctx.targetJid = null;
  await command.execute(ctx);
  assert.match(replies.at(-1).text, /@member/);

  ctx.args = ['remove'];
  ctx.targetJid = 'member@s.whatsapp.net';
  await command.execute(ctx);
  assert.equal(db.isOperator('member@s.whatsapp.net'), false);
});

test('arise menu shows bind and unbind but hides edictor and sudo', async () => {
  const loaded = await registry();
  const { ctx, replies } = context({ registry: loaded, args: ['sovereign'], argsText: 'sovereign' });
  await loaded.get('arise').execute(ctx);
  const text = replies[0].text;
  assert.match(text, /!bind/);
  assert.match(text, /!unbind/);
  assert.match(text, /!mode/);
  assert.doesNotMatch(text, /!edictor/);
  assert.doesNotMatch(text, /!sudo/);
  assert.doesNotMatch(text, /!operators/);
});

test('mode displays, validates and persists the global operating mode', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('mode');
  assert.deepEqual(command.permissions, ['owner']);
  const { ctx, replies } = context({ db, isOwner: true });

  ctx.args = [];
  await command.execute(ctx);
  assert.match(replies.at(-1).text, /CURRENT: COVENANT/);
  assert.match(replies.at(-1).text, /Only the Sovereign and bound users are heard/);
  assert.match(replies.at(-1).text, /The vessel answers every soul/);
  assert.match(replies.at(-1).text, /Only the Sovereign is heard/);

  ctx.args = ['veil'];
  await command.execute(ctx);
  assert.equal(db.getSetting('access_mode'), 'veil');
  assert.match(replies.at(-1).text, /CURRENT: VEIL/);

  ctx.args = ['not-a-mode'];
  await command.execute(ctx);
  assert.equal(db.getSetting('access_mode'), 'veil');
  assert.match(replies.at(-1).text, /not a known mode/);

  ctx.args = ['awaken'];
  await command.execute(ctx);
  assert.equal(db.getSetting('access_mode'), 'awaken');

  ctx.args = ['covenant'];
  await command.execute(ctx);
  assert.equal(db.getSetting('access_mode'), 'covenant');
});

test('absence toggles the handler flag and rewrites the notice', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('absence');
  const { ctx } = context({ db, isOwner: true });

  ctx.args = ['message', 'The', 'King', 'is', 'gone'];
  ctx.argsText = 'message The King is gone';
  await command.execute(ctx);
  assert.equal(db.getSetting('absence_message'), 'The King is gone');

  ctx.args = ['on'];
  await command.execute(ctx);
  assert.equal(db.getSettingBool('absence_enabled'), true);

  ctx.args = ['off'];
  await command.execute(ctx);
  assert.equal(db.getSettingBool('absence_enabled'), false);

  ctx.args = ['reset'];
  await command.execute(ctx);
  assert.equal(db.getSetting('absence_message'), null);
  assert.equal(db.getSettingBool('absence_enabled'), false);
});

test('malice registers its feedback alias as an owner-only SOVEREIGN command', async () => {
  const loaded = await registry();
  const command = loaded.get('malice');

  assert.ok(command);
  assert.equal(loaded.get('feedback'), command);
  assert.deepEqual(command.aliases, ['feedback']);
  assert.equal(command.category, 'sovereign');
  assert.deepEqual(command.permissions, ['owner']);
});

test('edict marks its missing-message instruction as usage', async () => {
  const loaded = await registry();
  let usageMarked = false;
  const { ctx, replies } = context({
    argsText: '',
    markUsage: () => {
      usageMarked = true;
    },
  });

  await loaded.get('edict').execute(ctx);

  assert.equal(usageMarked, true);
  assert.match(replies[0].text, /EMPTY EDICT/);
  assert.match(replies[0].text, /Speak the words you want the domain to hear/);
});

test('malice handles status, toggles, repeated states and invalid usage', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('malice');
  const { ctx, replies } = context({ db, isOwner: true });

  let maliceWrites = 0;
  const setSetting = db.setSetting.bind(db);
  db.setSetting = (key, value) => {
    if (key === MALICE_SETTING_KEY) maliceWrites += 1;
    return setSetting(key, value);
  };

  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);

  ctx.args = ['status'];
  await command.execute(ctx);
  assert.match(replies.at(-1).text, /GLOBAL STATUS: OFF/);
  assert.match(replies.at(-1).text, /SCOPE: GLOBAL/);

  ctx.args = ['on'];
  await command.execute(ctx);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), true);
  assert.equal(maliceWrites, 1);

  await command.execute(ctx);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), true);
  assert.equal(maliceWrites, 1);
  assert.match(replies.at(-1).text, /already ON/);

  ctx.args = ['off'];
  await command.execute(ctx);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);
  assert.equal(maliceWrites, 2);

  await command.execute(ctx);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);
  assert.equal(maliceWrites, 2);
  assert.match(replies.at(-1).text, /already OFF/);

  ctx.args = [];
  await command.execute(ctx);
  assert.match(replies.at(-1).text, /!malice <on\|off\|status>/);

  ctx.args = ['invalid'];
  await command.execute(ctx);
  assert.match(replies.at(-1).text, /!feedback <on\|off\|status>/);

  ctx.args = ['on', 'extra'];
  await command.execute(ctx);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), false);
  assert.match(replies.at(-1).text, /Usage:/);
});

test('malice command state persists after reopening the database', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-malice-command-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = new NexusDatabase(filePath);
  t.after(() => {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const loaded = await registry();
  const command = loaded.get('malice');
  const { ctx } = context({ db, isOwner: true });
  ctx.args = ['on'];
  await command.execute(ctx);
  db.close();

  db = new NexusDatabase(filePath);
  assert.equal(db.getSettingBool(MALICE_SETTING_KEY, false), true);
  const { ctx: statusCtx, replies } = context({ db, isOwner: true, args: ['status'] });
  await command.execute(statusCtx);
  assert.match(replies[0].text, /GLOBAL STATUS: ON/);
});

test('alliance grants and revokes ward immunity only for present members', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('alliance');
  const { ctx } = context({ db });

  ctx.args = ['add'];
  ctx.targetJid = 'member@s.whatsapp.net';
  await command.execute(ctx);
  assert.equal(db.isAlly(ctx.chatJid, 'member@s.whatsapp.net'), true);

  ctx.args = ['list'];
  ctx.targetJid = null;
  await command.execute(ctx);
  assert.equal(db.listAllies(ctx.chatJid).length, 1);

  ctx.args = ['remove'];
  ctx.targetJid = 'member@s.whatsapp.net';
  await command.execute(ctx);
  assert.equal(db.isAlly(ctx.chatJid, 'member@s.whatsapp.net'), false);

  ctx.args = ['add'];
  ctx.targetJid = 'outsider@s.whatsapp.net';
  await assert.rejects(() => command.execute(ctx), /not present/);
});

test('alliance and moderation commands resolve verified LID and phone aliases safely', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const memberLid = 'member@lid';
  const ownerLid = 'owner@lid';
  const botLid = 'bot@lid';
  const founderLid = 'founder@lid';
  const groupMeta = {
    owner: 'creator@s.whatsapp.net',
    participants: [
      { id: 'admin@lid', phoneNumber: 'admin@s.whatsapp.net', admin: 'admin' },
      { id: memberLid, phoneNumber: 'member@s.whatsapp.net', admin: 'admin' },
      { id: ownerLid, phoneNumber: 'owner@s.whatsapp.net', admin: 'superadmin' },
      { id: botLid, phoneNumber: 'bot@s.whatsapp.net', admin: 'admin' },
      { id: founderLid, phoneNumber: 'creator@s.whatsapp.net', admin: 'superadmin' },
    ],
  };
  const calls = [];
  const sock = {
    async groupParticipantsUpdate(jid, targets, action) {
      calls.push({ jid, targets, action });
      return [];
    },
    async sendMessage() {
      return { key: { id: 'notice' } };
    },
  };

  const alliance = loaded.get('alliance');
  const memberAlliance = context({
    db,
    groupMeta,
    args: ['add', '@member'],
    mentions: ['member@s.whatsapp.net'],
    targetJid: 'member@s.whatsapp.net',
  });
  await alliance.execute(memberAlliance.ctx);
  assert.equal(db.isAlly(memberAlliance.ctx.chatJid, memberLid), true);

  for (const protectedAlias of [ownerLid, botLid]) {
    const protectedAlliance = context({
      db,
      groupMeta,
      args: ['add', protectedAlias],
      targetJid: protectedAlias,
    });
    await assert.rejects(() => alliance.execute(protectedAlliance.ctx), (error) => {
      assert.equal(error.code, 'COMMAND_ERROR');
      return true;
    });
    assert.equal(db.isAlly(protectedAlliance.ctx.chatJid, protectedAlias), false);
  }

  const absentAlias = context({
    db,
    groupMeta,
    args: ['add', 'unverified'],
    targetJid: 'unverified@lid',
  });
  await assert.rejects(() => alliance.execute(absentAlias.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });

  db.protection.grantExalt({
    groupMeta,
    targetJid: 'member@s.whatsapp.net',
  });
  for (const [name, action] of [
    ['cleave', 'remove'],
    ['exile', 'remove'],
    ['crush', 'demote'],
  ]) {
    const targetContext = context({
      db,
      groupMeta,
      targetJid: 'member@s.whatsapp.net',
      sock,
    });
    await loaded.get(name).execute(targetContext.ctx);
    assert.deepEqual(calls.at(-1), {
      jid: targetContext.ctx.chatJid,
      targets: [memberLid],
      action,
    });
  }

  for (const protectedAlias of [ownerLid, founderLid, 'admin@lid']) {
    const protectedTarget = context({
      db,
      groupMeta,
      targetJid: protectedAlias,
      sock,
    });
    await assert.rejects(
      () => loaded.get('cleave').execute(protectedTarget.ctx),
      (error) => {
        assert.equal(error.code, 'COMMAND_ERROR');
        return true;
      },
    );
  }
  assert.equal(calls.length, 3);
});

test('ambiguous participant aliases fail closed for alliance and moderation commands', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const ownerAlias = 'owner@lid';
  const ownerJid = 'owner@s.whatsapp.net';
  const unrelated = 'unrelated@lid';
  const ownerAliasMeta = {
    owner: 'creator@s.whatsapp.net',
    participants: [
      { id: 'admin@s.whatsapp.net', admin: 'admin' },
      { id: 'bot@s.whatsapp.net', admin: 'admin' },
      { id: unrelated, lid: ownerAlias },
      { id: ownerAlias, phoneNumber: ownerJid, admin: 'superadmin' },
      { id: 'creator@s.whatsapp.net', admin: 'superadmin' },
    ],
  };
  const calls = [];
  const sock = {
    async groupParticipantsUpdate(jid, targets, action) {
      calls.push({ jid, targets, action });
      return [];
    },
    async sendMessage() {
      return { key: { id: 'notice' } };
    },
  };

  const protectedAlliance = context({
    db,
    groupMeta: ownerAliasMeta,
    args: ['add', ownerAlias],
    targetJid: ownerAlias,
  });
  await assert.rejects(() => loaded.get('alliance').execute(protectedAlliance.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });
  assert.equal(db.isAlly(protectedAlliance.ctx.chatJid, unrelated), false);

  for (const name of ['cleave', 'exile', 'crush', 'condemn']) {
    const protectedContext = context({
      db,
      groupMeta: ownerAliasMeta,
      targetJid: ownerAlias,
      sock,
    });
    await assert.rejects(() => loaded.get(name).execute(protectedContext.ctx), (error) => {
      assert.equal(error.code, 'COMMAND_USAGE');
      return true;
    });
  }
  assert.equal(calls.length, 0);
  assert.equal(db.isBannedFromGroup('120363000000000000@g.us', ownerAlias), false);
  assert.equal(db.countWarnings('120363000000000000@g.us', ownerAlias), 0);

  const sharedAlias = 'shared@lid';
  const ambiguousMeta = {
    owner: 'creator@s.whatsapp.net',
    participants: [
      { id: 'admin@s.whatsapp.net', admin: 'admin' },
      { id: 'bot@s.whatsapp.net', admin: 'admin' },
      { id: 'member-a@lid', lid: sharedAlias },
      { id: 'member-b@lid', lid: sharedAlias },
      { id: 'creator@s.whatsapp.net', admin: 'superadmin' },
    ],
  };
  const ambiguousAlliance = context({
    db,
    groupMeta: ambiguousMeta,
    args: ['add', sharedAlias],
    targetJid: sharedAlias,
  });
  await assert.rejects(() => loaded.get('alliance').execute(ambiguousAlliance.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });
  assert.equal(db.isAlly(ambiguousAlliance.ctx.chatJid, 'member-a@lid'), false);
  assert.equal(db.isAlly(ambiguousAlliance.ctx.chatJid, 'member-b@lid'), false);

  for (const name of ['cleave', 'exile', 'crush', 'condemn']) {
    const ambiguousContext = context({
      db,
      groupMeta: ambiguousMeta,
      targetJid: sharedAlias,
      sock,
    });
    await assert.rejects(() => loaded.get(name).execute(ambiguousContext.ctx), (error) => {
      assert.equal(error.code, 'COMMAND_USAGE');
      return true;
    });
  }
  assert.equal(calls.length, 0);
  assert.equal(db.isBannedFromGroup('120363000000000000@g.us', 'member-a@lid'), false);
  assert.equal(db.isBannedFromGroup('120363000000000000@g.us', 'member-b@lid'), false);
  assert.equal(db.countWarnings('120363000000000000@g.us', 'member-a@lid'), 0);
  assert.equal(db.countWarnings('120363000000000000@g.us', 'member-b@lid'), 0);
});

test('condemn requires a current participant and keeps warning database errors operational', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  db.ensureGroup('120363000000000000@g.us', 'Test Domain');
  const loaded = await registry();
  const command = loaded.get('condemn');
  const isUsage = (error) => error instanceof CommandError && error.code === 'COMMAND_USAGE';

  for (const targetJid of [null, '120363000000000000@g.us', 'absent@s.whatsapp.net']) {
    const { ctx } = context({
      db,
      targetJid,
      sock: { async sendMessage() { return { key: { id: 'notice' } }; } },
    });
    await assert.rejects(() => command.execute(ctx), isUsage);
  }
  assert.equal(db.countWarnings(context().ctx.chatJid, 'absent@s.whatsapp.net'), 0);

  const validTarget = context({
    db,
    targetJid: 'member@s.whatsapp.net',
    sock: { async sendMessage() { return { key: { id: 'notice' } }; } },
  });
  await command.execute(validTarget.ctx);
  assert.equal(db.countWarnings(validTarget.ctx.chatJid, 'member@s.whatsapp.net'), 1);

  db.addWarning = () => {
    throw new Error('injected warning database failure');
  };
  await assert.rejects(() => command.execute(validTarget.ctx), (error) => {
    assert.notEqual(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /injected warning database failure/);
    return true;
  });
});

test('doctrine updates the warning limit within safe bounds', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  db.ensureGroup('120363000000000000@g.us');
  const loaded = await registry();
  const command = loaded.get('doctrine');
  const { ctx } = context({ db });

  ctx.args = ['5'];
  await command.execute(ctx);
  assert.equal(db.getGroup(ctx.chatJid).max_warnings, 5);

  ctx.args = ['reset'];
  await command.execute(ctx);
  assert.equal(db.getGroup(ctx.chatJid).max_warnings, 3);

  ctx.args = ['0'];
  await assert.rejects(() => command.execute(ctx), (error) => {
    assert.ok(error instanceof CommandError);
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.equal(error.message, 'The warning limit must be a whole number from 2 to 10.');
    return true;
  });
});

test('law and farewell persist custom group text and reset to defaults', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  db.ensureGroup('120363000000000000@g.us');
  const loaded = await registry();
  const { ctx } = context({ db });

  ctx.args = ['Obey', 'the', 'throne'];
  ctx.argsText = 'Obey the throne';
  await loaded.get('law').execute(ctx);
  assert.equal(db.getGroup(ctx.chatJid).rules, 'Obey the throne');

  ctx.args = ['reset'];
  ctx.argsText = 'reset';
  await loaded.get('law').execute(ctx);
  assert.equal(db.getGroup(ctx.chatJid).rules, null);

  ctx.args = ['Gone', '{user}'];
  ctx.argsText = 'Gone {user}';
  await loaded.get('farewell').execute(ctx);
  const group = db.getGroup(ctx.chatJid);
  assert.equal(group.goodbye_text, 'Gone {user}');
  assert.equal(group.goodbye_enabled, 1);
});

test('reawaken replies before scheduling a single socket restart', async () => {
  const loaded = await registry();
  let restarted = 0;
  const { ctx, replies } = context({
    isOwner: true,
    connection: {
      starting: false,
      restart: async () => {
        restarted += 1;
      },
    },
  });
  await loaded.get('reawaken').execute(ctx);
  assert.match(replies[0].text, /REAWAKENING/);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(restarted, 1);
});

test('converge is a distinct group command and does not alias summon or shadowtag', async () => {
  const loaded = await registry();
  const command = loaded.get('converge');
  assert.ok(command);
  assert.equal(command.name, 'converge');
  assert.equal(command.category, 'domain');
  assert.deepEqual(command.aliases, []);
  assert.deepEqual(command.permissions, ['group']);
  assert.notEqual(command, loaded.get('summon'));
  assert.notEqual(command, loaded.get('shadowtag'));
  assert.notEqual(loaded.get('tagall'), command);
  assert.notEqual(loaded.get('tagadmins'), command);
});

test('converge mentions every eligible participant once in a single message and excludes the bot', async () => {
  const loaded = await registry();
  const { ctx, replies } = context({
    isAdmin: false,
    senderJid: 'member@s.whatsapp.net',
    argsText: 'Assemble now',
  });
  await loaded.get('converge').execute(ctx);
  assert.equal(replies.length, 1);
  const { text, options } = replies[0];
  assert.deepEqual(options.mentions, [
    'admin@s.whatsapp.net',
    'member@s.whatsapp.net',
    'creator@s.whatsapp.net',
  ]);
  assert.equal(options.mentions.includes('bot@s.whatsapp.net'), false);
  assert.match(text, /@admin/);
  assert.match(text, /@member/);
  assert.match(text, /@creator/);
  assert.doesNotMatch(text, /@bot\b/);
  assert.match(text, /WORD: Assemble now/);
  assert.match(text, /CONVERGE/);
});

test('converge rejects private chats, empty registers and unread metadata', async () => {
  const loaded = await registry();
  const command = loaded.get('converge');

  const privateChat = context({ isGroup: false, groupMeta: null, chatJid: 'member@s.whatsapp.net' });
  await command.execute(privateChat.ctx);
  assert.equal(privateChat.replies.length, 1);
  assert.match(privateChat.replies[0].text, /PRIVATE VOID/);
  assert.equal(privateChat.replies[0].options.mentions, undefined);

  const empty = context({ groupMeta: { participants: [{ id: 'bot@s.whatsapp.net', admin: 'admin' }] } });
  await command.execute(empty.ctx);
  assert.match(empty.replies[0].text, /EMPTY DOMAIN/);
  assert.equal(empty.replies[0].options.mentions, undefined);

  const missingMeta = context({ groupMeta: null });
  await command.execute(missingMeta.ctx);
  assert.match(missingMeta.replies[0].text, /DOMAIN UNREADABLE/);
});

test('converge respects the configured limit below, at and above its boundary', async () => {
  const loaded = await registry();
  for (const eligibleCount of [2, 3, 4]) {
    const participants = Array.from({ length: eligibleCount }, (_, index) => ({
      id: `user${index}@s.whatsapp.net`,
    }));
    participants.push({ id: 'bot@s.whatsapp.net', admin: 'admin' });
    const { ctx, replies } = context({
      groupMeta: { participants },
      config: baseConfig({ security: { maxMentions: 3 } }),
    });

    await loaded.get('converge').execute(ctx);
    assert.equal(replies.length, 1, `eligibleCount=${eligibleCount}`);
    if (eligibleCount <= 3) {
      assert.equal(replies[0].options.mentions.length, eligibleCount);
      assert.doesNotMatch(replies[0].text, /DOMAIN TOO VAST/);
    } else {
      assert.match(replies[0].text, /DOMAIN TOO VAST/);
      assert.match(replies[0].text, /SOULS: 4/);
      assert.match(replies[0].text, /SAFE LIMIT: 3/);
      assert.match(replies[0].text, /Temporary text command for this group: !summon/);
      assert.equal(replies[0].options.mentions, undefined);
    }
  }
});

test('summon is not restricted by the configured converge limit', async () => {
  const loaded = await registry();
  const participants = Array.from({ length: 5 }, (_, index) => ({
    id: `user${index}@s.whatsapp.net`,
  }));
  participants.push({ id: 'bot@s.whatsapp.net', admin: 'admin' });
  const { ctx, replies } = context({
    groupMeta: { participants },
    config: baseConfig({ security: { maxMentions: 3 } }),
  });
  await loaded.get('summon').execute(ctx);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].options.mentions, [
    'user0@s.whatsapp.net',
    'user1@s.whatsapp.net',
    'user2@s.whatsapp.net',
    'user3@s.whatsapp.net',
    'user4@s.whatsapp.net',
  ]);
  assert.match(replies[0].text, /@user0/);
  assert.match(replies[0].text, /@user4/);
});

test('summon and shadowtag keep their aliases and distinct access levels', async () => {
  const loaded = await registry();
  const summon = loaded.get('summon');
  const shadowtag = loaded.get('shadowtag');

  assert.equal(loaded.get('tagall'), summon);
  assert.equal(loaded.get('tagadmins'), shadowtag);
  assert.deepEqual(summon.aliases, ['tagall']);
  assert.deepEqual(shadowtag.aliases, ['tagadmins']);
  assert.deepEqual(summon.permissions, ['group']);
  assert.deepEqual(shadowtag.permissions, ['admin']);
  assert.equal(summon.category, 'domain');
  assert.equal(shadowtag.category, 'domain');

  const summoned = context({ argsText: 'Appear' });
  await summon.execute(summoned.ctx);
  assert.equal(summoned.replies.length, 1);
  assert.deepEqual(summoned.replies[0].options.mentions, [
    'admin@s.whatsapp.net',
    'member@s.whatsapp.net',
    'creator@s.whatsapp.net',
  ]);
  assert.match(summoned.replies[0].text, /SUMMONING/);
  assert.match(summoned.replies[0].text, /WORD: Appear/);

  const shadowed = context();
  await shadowtag.execute(shadowed.ctx);
  assert.equal(shadowed.replies.length, 1);
  assert.deepEqual(shadowed.replies[0].options.mentions, [
    'admin@s.whatsapp.net',
    'creator@s.whatsapp.net',
  ]);
  assert.match(shadowed.replies[0].text, /SHADOWTAG/);
  assert.doesNotMatch(shadowed.replies[0].text, /@member/);
});

test('command failures are exposed as typed CommandErrors', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const { ctx } = context({ db });
  ctx.args = ['add'];
  ctx.targetJid = 'member@s.whatsapp.net';
  ctx.groupMeta = { participants: [] };
  await assert.rejects(() => loaded.get('alliance').execute(ctx), (error) => {
    assert.ok(error instanceof CommandError);
    assert.equal(error.code, 'COMMAND_USAGE');
    return true;
  });
});

test('malformed targets are usage while protected moderation/operator targets remain failures', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const isUsage = (error) => error instanceof CommandError && error.code === 'COMMAND_USAGE';
  const isFailure = (error) => error instanceof CommandError && error.code === 'COMMAND_ERROR';

  const missingModerationTarget = context({ db });
  await assert.rejects(
    () => loaded.get('ascend').execute(missingModerationTarget.ctx),
    isUsage,
  );
  const nonUserModerationTarget = context({
    db,
    targetJid: '120363000000000000@g.us',
  });
  await assert.rejects(
    () => loaded.get('ascend').execute(nonUserModerationTarget.ctx),
    isUsage,
  );
  const unresolvedModerationTarget = context({
    db,
    targetJid: 'absent@s.whatsapp.net',
    groupMeta: { owner: 'creator@s.whatsapp.net', participants: [] },
  });
  await assert.rejects(
    () => loaded.get('ascend').execute(unresolvedModerationTarget.ctx),
    isUsage,
  );
  const protectedModerationTarget = context({ db, targetJid: 'owner@s.whatsapp.net' });
  await assert.rejects(
    () => loaded.get('ascend').execute(protectedModerationTarget.ctx),
    isFailure,
  );

  const allianceTarget = context({ db, args: ['add'] });
  await assert.rejects(() => loaded.get('alliance').execute(allianceTarget.ctx), isUsage);
  const protectedAllianceTarget = context({
    db,
    args: ['add'],
    targetJid: 'owner@s.whatsapp.net',
  });
  await assert.rejects(
    () => loaded.get('alliance').execute(protectedAllianceTarget.ctx),
    isFailure,
  );

  const missingBindTarget = context({ db, args: ['add'] });
  await assert.rejects(() => loaded.get('bind').execute(missingBindTarget.ctx), isUsage);
  const invalidUnbindTarget = context({ db, args: ['120363000000000000@g.us'] });
  await assert.rejects(() => loaded.get('unbind').execute(invalidUnbindTarget.ctx), isUsage);

  const unsupportedQuotedMedia = context({ db, quoted: { message: { conversation: 'plain text' } } });
  await assert.rejects(() => loaded.get('vv').execute(unsupportedQuotedMedia.ctx), isUsage);
  await assert.rejects(() => loaded.get('vv2').execute(unsupportedQuotedMedia.ctx), isUsage);
});

test('mediarune rejects unresolved reset mentions as usage', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const { ctx } = context({
    db,
    args: ['reset', '@missing'],
    mentions: [],
  });

  await assert.rejects(() => loaded.get('mediarune').execute(ctx), (error) => {
    assert.ok(error instanceof CommandError);
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /current group participant/);
    return true;
  });
});

test('individual silence supports mentions, replies, indefinite mode and every duration unit', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('silence');
  const target = 'member@s.whatsapp.net';
  const cases = [
    { duration: '30s', seconds: 30 },
    { duration: '30m', seconds: 30 * 60 },
    { duration: '2h', seconds: 2 * 60 * 60 },
  ];

  for (const { duration, seconds } of cases) {
    const { ctx } = context({
      db,
      targetJid: target,
      targetJids: [target],
      mentions: [target],
      args: ['@member', duration],
    });
    await command.execute(ctx);
    const record = db.individualSilences.getActive(ctx.chatJid, [target]);
    const storedDuration = record.expires_at - record.created_at;
    assert.ok(storedDuration === seconds || storedDuration === seconds - 1);
    assert.equal(record.moderator_jid, ctx.senderJid);
  }

  const replyTarget = context({
    db,
    targetJid: target,
    targetJids: [target],
    args: ['2h'],
    quoted: { participant: target },
  });
  await command.execute(replyTarget.ctx);
  assert.ok(db.individualSilences.getActive(replyTarget.ctx.chatJid, [target]).expires_at);

  const indefinite = context({
    db,
    targetJid: target,
    targetJids: [target],
    mentions: [target],
    args: ['@member'],
  });
  await command.execute(indefinite.ctx);
  assert.equal(db.individualSilences.getActive(indefinite.ctx.chatJid, [target]).expires_at, null);
});

test('individual silence rejects invalid durations and missing targets without muting the group', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const command = loaded.get('silence');
  const target = 'member@s.whatsapp.net';
  let groupUpdates = 0;
  const invalidDurations = ['0s', '-1m', '1d', '1.5h', '999999999999999999999999h'];

  for (const duration of invalidDurations) {
    const { ctx } = context({
      db,
      targetJid: target,
      targetJids: [target],
      mentions: [target],
      args: ['@member', duration],
    });
    ctx.sock = { groupSettingUpdate: async () => { groupUpdates += 1; } };
    await assert.rejects(() => command.execute(ctx), CommandError);
  }

  const missingTarget = context({ db, args: ['30m'], argsText: '30m' });
  missingTarget.ctx.sock = { groupSettingUpdate: async () => { groupUpdates += 1; } };
  await assert.rejects(() => command.execute(missingTarget.ctx), /Mention a group participant/);

  assert.equal(groupUpdates, 0);
  assert.equal(db.individualSilences.getActive(missingTarget.ctx.chatJid, [target]), null);
});

test('group-wide silence and release aliases keep their existing behavior', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const loaded = await registry();
  const silence = loaded.get('silence');
  const release = loaded.get('release');
  assert.equal(loaded.get('mute'), silence);
  assert.equal(loaded.get('unmute'), release);
  assert.deepEqual(silence.permissions, ['admin', 'botAdmin']);
  assert.deepEqual(release.permissions, ['admin', 'botAdmin']);

  const settings = [];
  const { ctx } = context({
    db,
    sock: {
      groupSettingUpdate: async (_groupJid, setting) => settings.push(setting),
    },
  });
  await loaded.get('mute').execute(ctx);
  await loaded.get('unmute').execute(ctx);
  assert.deepEqual(settings, ['announcement', 'not_announcement']);
  assert.equal(db.individualSilences.getActive(ctx.chatJid, ['member@s.whatsapp.net']), null);
});

test('unsilence removes only the target in this group and reports inactive targets', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const command = (await registry()).get('unsilence');
  const target = 'member@s.whatsapp.net';
  const { ctx, replies } = context({
    db,
    targetJid: target,
    targetJids: [target],
    mentions: [target],
    args: ['@member'],
  });
  db.individualSilences.set(ctx.chatJid, target, { moderatorJid: ctx.senderJid });
  db.individualSilences.set('120363000000000001@g.us', target, {
    moderatorJid: ctx.senderJid,
  });

  await command.execute(ctx);
  assert.equal(db.individualSilences.getActive(ctx.chatJid, [target]), null);
  assert.ok(db.individualSilences.getActive('120363000000000001@g.us', [target]));
  assert.match(replies[0].text, /UNSILENCED/);

  await command.execute(ctx);
  assert.match(replies[1].text, /not currently individually silenced/);

  const replyTarget = context({
    db,
    targetJid: target,
    targetJids: [target],
    quoted: { participant: target },
  });
  await command.execute(replyTarget.ctx);

  const missing = context({ db });
  await assert.rejects(() => command.execute(missing.ctx), /Mention the target, reply/);
});

test('individual silence commands require a current participant and keep target protections', async () => {
  const loaded = await registry();
  const silence = loaded.get('silence');
  const { ctx } = context({
    targetJid: 'outsider@s.whatsapp.net',
    targetJids: ['outsider@s.whatsapp.net'],
    args: ['outsider@s.whatsapp.net'],
  });
  await assert.rejects(() => silence.execute(ctx), /not a current participant/);

  const self = context({
    targetJid: 'admin@s.whatsapp.net',
    targetJids: ['admin@s.whatsapp.net'],
    args: ['admin@s.whatsapp.net'],
  });
  await assert.rejects(() => silence.execute(self.ctx), /cannot turn the curse on yourself/);
});

test('unsilence reports an expired record as inactive', async (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const command = (await registry()).get('unsilence');
  const target = 'member@s.whatsapp.net';
  const { ctx, replies } = context({
    db,
    targetJid: target,
    targetJids: [target],
    mentions: [target],
    args: ['@member'],
  });
  db.individualSilences.set(ctx.chatJid, target, {
    expiresAt: Math.floor(Date.now() / 1000) - 1,
    moderatorJid: ctx.senderJid,
  });

  await command.execute(ctx);

  assert.match(replies[0].text, /not currently individually silenced/);
  assert.equal(db.db.prepare(
    'SELECT COUNT(*) AS count FROM individual_silences WHERE group_jid = ? AND user_jid = ?',
  ).get(ctx.chatJid, target).count, 0);
});
