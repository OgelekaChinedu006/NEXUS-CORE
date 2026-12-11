import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import { CommandError } from '../lib/helpers.js';
import { checkPermissions } from '../lib/permissions.js';
import {
  deliverVV3Media,
  resolveVV3Recipients,
} from '../commands/sovereign/vv3.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const logger = createLogger({ level: 'silent' });
const OWNER = 'owner@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const MEMBER1 = '111@s.whatsapp.net';
const MEMBER2 = '222@s.whatsapp.net';
const MEMBER3 = '333@s.whatsapp.net';
const LID1 = '1000@lid';
const IMAGE = Buffer.from('fake-vv3-image');

let registryPromise;
function registry() {
  registryPromise ??= loadCommands(path.join(ROOT, 'commands'), logger);
  return registryPromise;
}

function viewOnceWrap(inner, wrapper = 'viewOnceMessage') {
  return { [wrapper]: { message: inner } };
}

function quotedImage() {
  return viewOnceWrap({
    imageMessage: { mimetype: 'image/jpeg', caption: 'hidden' },
  });
}

function quotedVideo() {
  return viewOnceWrap({
    videoMessage: { mimetype: 'video/mp4', caption: 'hidden video' },
  }, 'viewOnceMessageV2');
}

function quotedAudio(ptt = false) {
  return viewOnceWrap({
    audioMessage: { mimetype: ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg', ptt },
  }, 'viewOnceMessageV2Extension');
}

function context(overrides = {}) {
  const replies = [];
  const sent = [];
  const ctx = {
    prefix: '!',
    args: [],
    argsText: '',
    isGroup: true,
    isOwner: true,
    chatJid: GROUP,
    senderJid: OWNER,
    sock: {
      async sendMessage(jid, content) {
        sent.push({ jid, content });
        return { key: { id: `sent-${sent.length}` } };
      },
    },
    groupMeta: {
      participants: [
        { id: MEMBER1 },
        { id: MEMBER2 },
        { id: MEMBER3 },
        { id: LID1, phoneNumber: MEMBER1 },
      ],
    },
    mentions: [],
    quoted: { message: quotedImage() },
    downloadViewOnce: async () => IMAGE,
    reply: async (text) => {
      replies.push(text);
      return { ok: true };
    },
    logger,
    ...overrides,
  };
  return { ctx, replies, sent };
}

test('vv3 is registered with owner and group restrictions, no aliases, and VV2 conventions', async () => {
  const loaded = await registry();
  const vv3 = loaded.get('vv3');
  assert.ok(vv3);
  assert.equal(vv3.category, 'sovereign');
  assert.equal(vv3.usage, 'vv3 @user1 @user2');
  assert.deepEqual(vv3.permissions, ['group', 'owner']);
  assert.deepEqual(vv3.aliases, []);
  assert.equal(vv3.cooldownMs, 3000);
  assert.equal(vv3.timeoutMs, 45000);

  assert.equal(checkPermissions({
    required: vv3.permissions,
    isGroup: false,
    isOwner: true,
  }).allowed, false);
  assert.equal(checkPermissions({
    required: vv3.permissions,
    isGroup: true,
    isOwner: false,
  }).allowed, false);
  assert.equal(checkPermissions({
    required: vv3.permissions,
    isGroup: true,
    isOwner: true,
  }).allowed, true);

  const sovereign = loaded.categories().find(({ id }) => id === 'sovereign');
  assert.ok(sovereign.commands.some((command) => command.name === 'vv3'));
});

test('vv3 rejects non-group and non-owner invocation before recovery', async () => {
  const vv3 = (await registry()).get('vv3');

  await assert.rejects(
    () => vv3.execute(context({ isGroup: false }).ctx),
    /only works inside a group/,
  );
  await assert.rejects(
    () => vv3.execute(context({ isOwner: false }).ctx),
    /Sovereign owner/,
  );
});

test('vv3 rejects missing quote and unsupported media', async () => {
  const vv3 = (await registry()).get('vv3');

  await assert.rejects(
    () => vv3.execute(context({ mentions: [MEMBER1], quoted: null }).ctx),
    { code: 'COMMAND_USAGE' },
  );
  await assert.rejects(
    () => vv3.execute(context({ mentions: [MEMBER1], quoted: null }).ctx),
    /Reply directly/,
  );
  await assert.rejects(
    () => vv3.execute(context({
      mentions: [MEMBER1],
      quoted: { message: { conversation: 'plain' } },
    }).ctx),
    /not a view-once/,
  );
  await assert.rejects(
    () => vv3.execute(context({
      mentions: [MEMBER1],
      quoted: { message: viewOnceWrap({ documentMessage: {} }) },
    }).ctx),
    /not a view-once/,
  );
});

test('vv3 rejects zero mentions and more than three unique recipients', async () => {
  const vv3 = (await registry()).get('vv3');
  await assert.rejects(
    () => vv3.execute(context({ mentions: [] }).ctx),
    { code: 'COMMAND_USAGE' },
  );
  const many = context({
    mentions: ['111@s.whatsapp.net', '222@s.whatsapp.net', '333@s.whatsapp.net', '444@s.whatsapp.net'],
  });
  many.ctx.groupMeta.participants.push({ id: '444@s.whatsapp.net' });
  await assert.rejects(
    () => vv3.execute(many.ctx),
    { code: 'COMMAND_USAGE' },
  );
});

test('vv3 normalizes duplicates and resolves participant phone JIDs', async () => {
  const recipientSet = await resolveVV3Recipients(context({
    mentions: ['111:7@s.whatsapp.net', '111@s.whatsapp.net', '222@s.whatsapp.net'],
  }).ctx);
  assert.deepEqual(recipientSet, [MEMBER1, MEMBER2]);

  const lidSet = await resolveVV3Recipients(context({
    mentions: [LID1],
  }).ctx);
  assert.deepEqual(lidSet, [MEMBER1]);
});

test('vv3 rejects malformed, unresolved, group, broadcast and foreign mentions', async () => {
  for (const mention of [
    'not-a-jid',
    '999@s.whatsapp.net',
    GROUP,
    '120363999999999999@broadcast',
  ]) {
    await assert.rejects(
      () => resolveVV3Recipients(context({ mentions: [mention] }).ctx),
      CommandError,
    );
  }
});

test('vv3 resolves LIDs through participant aliases or Baileys LID mapping', async () => {
  const aliasContext = context({
    mentions: [LID1],
  }).ctx;
  assert.deepEqual(await resolveVV3Recipients(aliasContext), [MEMBER1]);

  const mappedLid = '2000@lid';
  const mappedPhone = '444@s.whatsapp.net';
  const mappedContext = context({
    mentions: [mappedLid],
    groupMeta: {
      participants: [{ id: mappedLid }, { id: mappedPhone }],
    },
  }).ctx;
  mappedContext.sock.signalRepository = {
    lidMapping: {
      async getPNForLID(lid) {
        assert.equal(lid, mappedLid);
        return mappedPhone;
      },
    },
  };
  assert.deepEqual(await resolveVV3Recipients(mappedContext), [mappedPhone]);

  const missingContext = context({
    mentions: [mappedLid],
    groupMeta: { participants: [{ id: mappedLid }] },
  }).ctx;
  await assert.rejects(
    () => resolveVV3Recipients(missingContext),
    /resolvable individual/,
  );
});

test('vv3 sends one private image payload per unique recipient', async () => {
  const vv3 = (await registry()).get('vv3');
  const { ctx, replies, sent } = context({
    mentions: [MEMBER1, MEMBER1, MEMBER2],
  });
  await vv3.execute(ctx);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(({ jid }) => jid), [MEMBER1, MEMBER2]);
  assert.equal(sent[0].content.image, IMAGE);
  assert.equal(sent[0].content.mimetype, 'image/jpeg');
  assert.equal(sent.every(({ jid }) => jid !== GROUP), true);
  assert.match(replies[0], /sent to 2 recipients/);
  assert.doesNotMatch(replies[0], /111@s.whatsapp.net|222@s.whatsapp.net|fake-vv3-image/);
});

test('vv3 supports video, audio and voice private payloads', async () => {
  const vv3 = (await registry()).get('vv3');

  for (const [quoted, expectedKey, extra] of [
    [quotedVideo(), 'video', null],
    [quotedAudio(false), 'audio', false],
    [quotedAudio(true), 'audio', true],
  ]) {
    const { ctx, sent } = context({
      mentions: [MEMBER1],
      quoted: { message: quoted },
    });
    ctx.downloadViewOnce = async () => IMAGE;
    await vv3.execute(ctx);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].content[expectedKey], IMAGE);
    if (extra !== null) assert.equal(sent[0].content.ptt, extra);
  }
});

test('vv3 continues after a recipient failure and reports a partial count', async () => {
  const vv3 = (await registry()).get('vv3');
  const attempts = [];
  const { ctx, replies } = context({
    mentions: [MEMBER1, MEMBER2, MEMBER3],
  });
  ctx.sock.sendMessage = async (jid, content) => {
    attempts.push(jid);
    if (jid === MEMBER2) throw new Error('private send failed');
    return { key: { id: jid } };
  };

  await vv3.execute(ctx);
  assert.deepEqual(attempts, [MEMBER1, MEMBER2, MEMBER3]);
  assert.deepEqual(new Set(attempts), new Set([MEMBER1, MEMBER2, MEMBER3]));
  assert.match(replies[0], /2 sent, 1 failed/);
  assert.doesNotMatch(replies[0], /MEMBER|@s.whatsapp.net|fake-vv3-image/);
});

test('vv3 reports total delivery failure without fallback or media in the group', async () => {
  const vv3 = (await registry()).get('vv3');
  const attempts = [];
  const { ctx, replies } = context({
    mentions: [MEMBER1, MEMBER2],
  });
  ctx.replyContent = async () => {
    throw new Error('must not send media through replyContent');
  };
  ctx.sock.sendMessage = async (jid) => {
    attempts.push(jid);
    return null;
  };

  await assert.rejects(
    () => vv3.execute(ctx),
    /delivery failed for all recipients/,
  );
  assert.deepEqual(attempts, [MEMBER1, MEMBER2]);
  assert.equal(attempts.includes(GROUP), false);
  assert.equal(replies.length, 0);
});

test('vv3 recovery happens only after complete recipient validation', async () => {
  const vv3 = (await registry()).get('vv3');
  let downloadCalls = 0;
  const { ctx } = context({
    mentions: [MEMBER1, '999@s.whatsapp.net'],
    downloadViewOnce: async () => {
      downloadCalls += 1;
      return IMAGE;
    },
  });
  await assert.rejects(() => vv3.execute(ctx), /resolvable individual/);
  assert.equal(downloadCalls, 0);
});

test('deliverVV3Media is sequential and does not retry successful recipients', async () => {
  const attempts = [];
  const { ctx } = context({});
  ctx.sock.sendMessage = async (jid) => {
    attempts.push(jid);
    if (jid === MEMBER2) throw new Error('failed');
    return { key: { id: jid } };
  };

  const outcome = await deliverVV3Media(ctx, [MEMBER1, MEMBER2, MEMBER3], {
    image: IMAGE,
  });
  assert.deepEqual(attempts, [MEMBER1, MEMBER2, MEMBER3]);
  assert.deepEqual(outcome.successful, [MEMBER1, MEMBER3]);
  assert.deepEqual(outcome.failed, [MEMBER2]);
});
