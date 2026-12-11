import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import { NexusDatabase } from '../lib/database.js';
import { checkPermissions } from '../lib/permissions.js';
import { createHandler } from '../handler/handler.js';
import sweepCommand from '../commands/domain/sweep.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363000000000001@g.us';
const ADMIN = '222@s.whatsapp.net';
const OTHER_ADMIN = '333@s.whatsapp.net';
const MEMBER = '111@s.whatsapp.net';
const OTHER_MEMBER = '444@s.whatsapp.net';
const BOT = '999@s.whatsapp.net';
const OWNER = 'owner@s.whatsapp.net';
const CREATOR = 'creator@s.whatsapp.net';
const logger = createLogger({ level: 'silent' });

function makeGroupMeta() {
  return {
    owner: CREATOR,
    participants: [
      { id: ADMIN, admin: 'admin' },
      { id: OTHER_ADMIN, admin: 'admin' },
      { id: MEMBER },
      { id: OTHER_MEMBER },
      { id: BOT, admin: 'admin' },
      { id: CREATOR, admin: 'superadmin' },
      { id: OWNER },
    ],
  };
}

function setup(t, overrides = {}) {
  const db = new NexusDatabase(':memory:');
  const replies = [];
  const sent = [];
  let activeSends = 0;
  let maxActiveSends = 0;
  const failingIds = new Set();
  const ctx = {
    prefix: '!',
    args: ['@111', '30m'],
    argsText: '@111 30m',
    senderJid: ADMIN,
    botJid: BOT,
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
    isGroup: true,
    isOwner: false,
    isSudo: false,
    isAdmin: true,
    isBotAdmin: true,
    chatJid: GROUP,
    config: {
      ownerJid: OWNER,
      locale: 'en-GB',
      timezone: 'UTC',
    },
    groupMeta: makeGroupMeta(),
    db,
    sweepConfirmations: new Map(),
    sock: {
      async sendMessage(jid, content) {
        activeSends += 1;
        maxActiveSends = Math.max(maxActiveSends, activeSends);
        sent.push({ jid, content });
        await new Promise((resolve) => setTimeout(resolve, 2));
        activeSends -= 1;
        if (failingIds.has(content?.delete?.id)) throw new Error(`delete failed: ${content.delete.id}`);
        return { key: { id: `relay-${sent.length}` } };
      },
    },
    logger,
    reply: async (text, options) => {
      replies.push({ text, options });
      return { ok: true };
    },
    ...overrides,
  };
  t.after(() => db.close());
  return { ctx, db, replies, sent, failingIds, maxActiveSends: () => maxActiveSends };
}

function seed(db, {
  groupJid = GROUP,
  senderJid = MEMBER,
  senderAliases = [MEMBER],
  id = `MESSAGE-${Math.random()}`,
  ageSeconds = 10,
  key = {},
} = {}) {
  const now = Math.floor(Date.now() / 1000);
  return db.messageHistory.index({
    groupJid,
    senderJid,
    senderAliases,
    key: {
      id,
      remoteJid: groupJid,
      participant: senderJid,
      fromMe: false,
      ...key,
    },
    messageTimestamp: now - ageSeconds,
    observedAt: now,
  });
}

function requestContext(ctx, {
  args = ['@111', '30m'],
  targetJid = MEMBER,
  targetJids = [targetJid],
  mentions = args[0]?.startsWith('@') ? [targetJid] : [],
  ...overrides
} = {}) {
  Object.assign(ctx, {
    args,
    argsText: args.join(' '),
    targetJid,
    targetJids,
    mentions,
    ...overrides,
  });
  return ctx;
}

function extractToken(text) {
  const match = text.match(/sweep confirm ([0-9a-f-]{36})/i);
  assert.ok(match, 'preview should include a confirmation token');
  return match[1];
}

test('sweep command registers with the required metadata and permissions', async () => {
  const commands = await loadCommands(path.resolve(import.meta.dirname, '..', 'commands'), logger);
  const command = commands.get('sweep');
  assert.ok(command);
  assert.equal(command.name, 'sweep');
  assert.equal(command.category, 'domain');
  assert.equal(command.usage, 'sweep <@user> <duration>');
  assert.deepEqual(command.permissions, ['admin', 'botAdmin']);
});

test('sweep requires a group and existing admin plus bot-admin permissions', async (t) => {
  const { ctx } = setup(t, { isGroup: false });
  await assert.rejects(() => sweepCommand.execute(ctx), /only works inside a group/i);

  const base = {
    required: sweepCommand.permissions,
    isGroup: true,
    groupMeta: makeGroupMeta(),
    senderJid: MEMBER,
    botJid: BOT,
  };
  assert.equal(checkPermissions(base).allowed, false);
  assert.equal(checkPermissions({ ...base, senderJid: ADMIN }).allowed, true);
  assert.equal(checkPermissions({
    ...base,
    senderJid: ADMIN,
    groupMeta: { ...makeGroupMeta(), participants: makeGroupMeta().participants
      .map((participant) => participant.id === BOT ? { id: BOT } : participant) },
  }).allowed, false);
});

test('sweep resolves mention, reply and explicit-JID targets', async (t) => {
  for (const variant of [
    { args: ['@111', '30m'], targetJid: MEMBER, mentions: [MEMBER] },
    { args: ['30m'], targetJid: MEMBER, mentions: [] },
    { args: [MEMBER, '30m'], targetJid: MEMBER, mentions: [] },
  ]) {
    const { ctx, db, replies } = setup(t);
    seed(db, { id: `RESOLVE-${variant.args.join('-')}` });
    requestContext(ctx, variant);
    await sweepCommand.execute(ctx);
    assert.match(replies[0].text, /MATCHING HISTORY RECORDS: 1/);
  }
});

test('sweep accepts seconds, minutes and hours durations', async (t) => {
  for (const [duration, expected] of [['20s', '20s'], ['30m', '30m'], ['2h', '2h']]) {
    const { ctx, replies } = setup(t);
    requestContext(ctx, { args: ['@111', duration] });
    await sweepCommand.execute(ctx);
    assert.match(replies[0].text, new RegExp(`REQUESTED WINDOW: ${expected}`));
  }
});

test('sweep rejects multiple, missing, ambiguous and protected targets', async (t) => {
  const { ctx } = setup(t);
  requestContext(ctx, { targetJids: [MEMBER, OTHER_MEMBER] });
  await assert.rejects(() => sweepCommand.execute(ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /one group participant/i);
    return true;
  });

  const missing = setup(t);
  requestContext(missing.ctx, { targetJid: null, targetJids: [], args: ['30m'], mentions: [] });
  await assert.rejects(() => sweepCommand.execute(missing.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /Mention the target|reply to their message/i);
    return true;
  });

  const notParticipant = setup(t);
  requestContext(notParticipant.ctx, {
    args: [OTHER_GROUP, '30m'],
    targetJid: 'outsider@s.whatsapp.net',
    targetJids: ['outsider@s.whatsapp.net'],
    mentions: [],
  });
  await assert.rejects(() => sweepCommand.execute(notParticipant.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /not a current participant/i);
    return true;
  });

  const ambiguous = setup(t, {
    groupMeta: {
      ...makeGroupMeta(),
      participants: [
        ...makeGroupMeta().participants,
        { id: '123@lid', phoneNumber: MEMBER },
      ],
    },
  });
  await assert.rejects(() => sweepCommand.execute(ambiguous.ctx), (error) => {
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.match(error.message, /ambiguous/i);
    return true;
  });

  for (const protectedTarget of [ADMIN, BOT, OWNER, CREATOR]) {
    const fixture = setup(t);
    requestContext(fixture.ctx, {
      args: [protectedTarget, '30m'],
      targetJid: protectedTarget,
      targetJids: [protectedTarget],
      mentions: [],
    });
    await assert.rejects(() => sweepCommand.execute(fixture.ctx), (error) => {
      assert.notEqual(error.code, 'COMMAND_USAGE');
      return true;
    });
  }
});

test('sweep rejects invalid duration and accepts exactly 24 hours', async (t) => {
  const invalid = setup(t);
  requestContext(invalid.ctx, { args: ['@111', '24h1m'] });
  await assert.rejects(() => sweepCommand.execute(invalid.ctx), {
    code: 'COMMAND_USAGE',
  });
  await assert.rejects(() => sweepCommand.execute(invalid.ctx), /maximum 24 hours/i);

  const maximum = setup(t);
  requestContext(maximum.ctx, { args: ['@111', '24h'] });
  await sweepCommand.execute(maximum.ctx);
  assert.match(maximum.replies[0].text, /REQUESTED WINDOW: 1d/);
});

test('sweep missing target or duration uses the usage outcome', async (t) => {
  const missingTarget = setup(t);
  requestContext(missingTarget.ctx, {
    args: ['30m'],
    targetJid: null,
    targetJids: [],
    mentions: [],
  });
  await assert.rejects(() => sweepCommand.execute(missingTarget.ctx), {
    code: 'COMMAND_USAGE',
  });

  const missingDuration = setup(t);
  requestContext(missingDuration.ctx, {
    args: ['@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
  });
  await assert.rejects(() => sweepCommand.execute(missingDuration.ctx), {
    code: 'COMMAND_USAGE',
  });

  const malformedConfirmation = setup(t);
  requestContext(malformedConfirmation.ctx, {
    args: ['confirm'],
    targetJid: null,
    targetJids: [],
    mentions: [],
  });
  await assert.rejects(() => sweepCommand.execute(malformedConfirmation.ctx), {
    code: 'COMMAND_USAGE',
  });
});

test('sweep isolates history by group and participant identity aliases', async (t) => {
  const aliasGroupMeta = makeGroupMeta();
  aliasGroupMeta.participants = aliasGroupMeta.participants.filter((participant) => participant.id !== MEMBER);
  aliasGroupMeta.participants.push({ id: '123@lid', phoneNumber: MEMBER });
  const { ctx, db, replies } = setup(t, { groupMeta: aliasGroupMeta });
  seed(db, {
    id: 'ALIAS-MATCH',
    senderJid: '123@lid',
    senderAliases: ['123@lid', MEMBER],
    key: { participant: '123@lid' },
  });
  seed(db, { groupJid: OTHER_GROUP, id: 'OTHER-GROUP-MESSAGE' });
  seed(db, {
    id: 'OTHER-PARTICIPANT',
    senderJid: OTHER_MEMBER,
    senderAliases: [OTHER_MEMBER],
    key: { participant: OTHER_MEMBER },
  });
  requestContext(ctx, {
    args: [MEMBER, '30m'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [],
  });

  await sweepCommand.execute(ctx);

  assert.match(replies[0].text, /MATCHING HISTORY RECORDS: 1/);
});

test('sweep reports empty history and incomplete coverage honestly', async (t) => {
  const { ctx, replies } = setup(t);
  await sweepCommand.execute(ctx);
  assert.match(replies[0].text, /MATCHING HISTORY RECORDS: 0/);
  assert.match(replies[0].text, /INCOMPLETE HISTORY/);
  assert.match(replies[0].text, /Offline or unobserved messages cannot be recovered/);
});

test('sweep reports missing keys and does not attempt them', async (t) => {
  const { ctx, db, replies, sent } = setup(t);
  seed(db, {
    id: 'MISSING-KEY',
    key: { remoteJid: null, participant: null },
  });
  await sweepCommand.execute(ctx);
  assert.match(replies[0].text, /MATCHING HISTORY RECORDS: 1/);
  assert.match(replies[0].text, /USABLE DELETION KEYS: 0/);
  assert.match(replies[0].text, /MISSING \/ UNUSABLE KEYS: 1/);
  assert.equal(sent.length, 0);
});

test('sweep sends successful deletion relay requests using stored keys', async (t) => {
  const { ctx, db, replies, sent } = setup(t);
  seed(db, {
    id: 'DELETE-OK',
    key: { participant: MEMBER, fromMe: false },
  });
  await sweepCommand.execute(ctx);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].content.delete, {
    id: 'DELETE-OK',
    remoteJid: GROUP,
    participant: MEMBER,
    fromMe: false,
  });
  assert.match(replies[0].text, /SUCCESSFUL RELAY REQUESTS: 1/);
  assert.match(replies[0].text, /not confirmation that WhatsApp deleted the message/i);
});

test('sweep continues after individual failures and executes sequentially', async (t) => {
  const { ctx, db, replies, sent, failingIds, maxActiveSends } = setup(t);
  for (let index = 0; index < 3; index += 1) seed(db, { id: `SEQUENTIAL-${index}` });
  failingIds.add('SEQUENTIAL-1');

  await sweepCommand.execute(ctx);

  assert.equal(sent.length, 3);
  assert.equal(maxActiveSends(), 1);
  assert.match(replies[0].text, /DELETION ATTEMPTS: 3/);
  assert.match(replies[0].text, /SUCCESSFUL RELAY REQUESTS: 2/);
  assert.match(replies[0].text, /FAILED RELAY REQUESTS: 1/);
  assert.match(replies[0].text, /delete failed: SEQUENTIAL-1/);
});

test('more than 20 usable keys require a bound confirmation and cannot be replayed', async (t) => {
  const { ctx, db, replies, sent } = setup(t);
  for (let index = 0; index < 21; index += 1) seed(db, { id: `CONFIRM-${index}` });

  await sweepCommand.execute(ctx);
  const token = extractToken(replies[0].text);
  assert.match(replies[0].text, /No deletion requests have been sent/);
  assert.equal(sent.length, 0);

  requestContext(ctx, {
    args: ['confirm', token, '@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
  });
  await sweepCommand.execute(ctx);
  assert.equal(sent.length, 21);
  assert.match(replies[1].text, /SUCCESSFUL RELAY REQUESTS: 21/);
  await assert.rejects(() => sweepCommand.execute(ctx), /invalid or has already been used/i);
});

test('sweep confirmation expires after its deadline', async (t) => {
  const { ctx, db, replies } = setup(t);
  for (let index = 0; index < 21; index += 1) seed(db, { id: `EXPIRE-${index}` });
  await sweepCommand.execute(ctx);
  const token = extractToken(replies[0].text);
  ctx.sweepConfirmations.get(token).expiresAt = Date.now() - 1;
  requestContext(ctx, {
    args: ['confirm', token, '@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
  });
  await assert.rejects(() => sweepCommand.execute(ctx), /expired/i);
});

test('sweep confirmation storage stays bounded and keeps the newest preview', async (t) => {
  const { ctx, db, replies } = setup(t);
  for (let index = 0; index < 21; index += 1) seed(db, { id: `CAP-${index}` });
  for (let index = 0; index < 500; index += 1) {
    ctx.sweepConfirmations.set(`old-${index}`, { expiresAt: Date.now() + 60_000 });
  }

  await sweepCommand.execute(ctx);

  assert.equal(ctx.sweepConfirmations.size, 500);
  const token = extractToken(replies[0].text);
  assert.equal(ctx.sweepConfirmations.has(token), true);
  assert.equal(ctx.sweepConfirmations.has('old-0'), false);
});

test('sweep confirmation rejects a changed result fingerprint', async (t) => {
  const { ctx, db, replies, sent } = setup(t);
  for (let index = 0; index < 21; index += 1) seed(db, { id: `CHANGED-${index}` });
  await sweepCommand.execute(ctx);
  const token = extractToken(replies[0].text);
  const pending = ctx.sweepConfirmations.get(token);
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: MEMBER,
    senderAliases: [MEMBER],
    key: { id: 'ADDED-AFTER-PREVIEW', remoteJid: GROUP, participant: MEMBER },
    messageTimestamp: pending.endSeconds,
    observedAt: pending.endSeconds,
  });
  requestContext(ctx, {
    args: ['confirm', token, '@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
  });
  await assert.rejects(() => sweepCommand.execute(ctx), /history changed after preview/i);
  assert.equal(sent.length, 0);
  assert.equal(ctx.sweepConfirmations.has(token), false);
});

test('sweep confirmation is isolated by group, administrator and target', async (t) => {
  const { ctx, db, replies } = setup(t);
  for (let index = 0; index < 21; index += 1) seed(db, { id: `ISOLATE-${index}` });
  await sweepCommand.execute(ctx);
  const token = extractToken(replies[0].text);

  requestContext(ctx, {
    args: ['confirm', token, '@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
    chatJid: OTHER_GROUP,
  });
  await assert.rejects(() => sweepCommand.execute(ctx), /another group or administrator/i);
  ctx.chatJid = GROUP;

  requestContext(ctx, {
    args: ['confirm', token, '@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
    senderJid: OTHER_ADMIN,
  });
  await assert.rejects(() => sweepCommand.execute(ctx), /another group or administrator/i);
  ctx.senderJid = ADMIN;

  requestContext(ctx, {
    args: ['confirm', token, '@444'],
    targetJid: OTHER_MEMBER,
    targetJids: [OTHER_MEMBER],
    mentions: [OTHER_MEMBER],
  });
  await assert.rejects(() => sweepCommand.execute(ctx), /different participant/i);
  assert.equal(ctx.sweepConfirmations.has(token), true);
});

test('a fresh Handler confirmation map invalidates previews after restart', async (t) => {
  const { ctx, db, replies, sent } = setup(t);
  const createTestHandler = () => createHandler({
    config: { groupMetadataTtlMs: 1_000 },
    db,
    logger,
    registry: {},
    connection: {},
    services: {},
    games: { shutdown() {} },
  });
  const firstHandler = createTestHandler();
  t.after(() => firstHandler.shutdown());
  ctx.sweepConfirmations = firstHandler.sweepConfirmations;
  for (let index = 0; index < 21; index += 1) seed(db, { id: `RESTART-${index}` });
  await sweepCommand.execute(ctx);
  const token = extractToken(replies[0].text);
  const restartedHandler = createTestHandler();
  t.after(() => restartedHandler.shutdown());
  requestContext(ctx, {
    args: ['confirm', token, '@111'],
    targetJid: MEMBER,
    targetJids: [MEMBER],
    mentions: [MEMBER],
    sweepConfirmations: restartedHandler.sweepConfirmations,
  });
  await assert.rejects(() => sweepCommand.execute(ctx), /invalid or has already been used/i);
  assert.equal(sent.length, 0);
});

test('sweep command refuses to proceed when history query fails', async (t) => {
  const { ctx } = setup(t);
  ctx.db.messageHistory.findForSweep = () => {
    throw new Error('history read failed');
  };
  await assert.rejects(() => sweepCommand.execute(ctx), /could not be queried.*history read failed/i);
});

test('sweep uses the history store’s group coverage and warns it is observational', async (t) => {
  const { ctx, db, replies } = setup(t);
  seed(db, { id: 'COVERAGE-ROW', ageSeconds: 60 });
  seed(db, {
    id: 'OLDER-COVERAGE-ROW',
    senderJid: OTHER_MEMBER,
    senderAliases: [OTHER_MEMBER],
    ageSeconds: 2_000,
    key: { participant: OTHER_MEMBER },
  });
  await sweepCommand.execute(ctx);
  assert.match(replies[0].text, /indexed group history reaches the requested window start/i);
  assert.match(replies[0].text, /cannot prove every message was observed/i);
  assert.match(replies[0].text, /offline or unobserved messages cannot be recovered/i);
});
