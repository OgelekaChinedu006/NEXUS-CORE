import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import { encryptMediaRetryRequest, getMediaKeys } from '@whiskeysockets/baileys';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import { CommandError } from '../lib/helpers.js';
import {
  buildQuotedWAMessage,
  DELIVERY_FAILED,
  MISSING_QUOTE,
  OWNER_MISSING,
  RETRIEVAL_FAILED,
  UNSUPPORTED,
  VV_SUCCESS_MESSAGE,
  downloadViewOnceBuffer,
  inspectViewOnceMessage,
  ownerRevealCaption,
  recoverQuotedViewOnce,
  resolveOwnerDestination,
  toSendContent,
} from '../lib/view-once.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const logger = createLogger({ level: 'silent' });
const OWNER = 'owner@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const SENDER = 'member@s.whatsapp.net';
const IMAGE = Buffer.from('fake-image');
const VIDEO = Buffer.from('fake-video');
const AUDIO = Buffer.from('fake-audio');
const QUOTED_ID = 'quoted-message-id';

let registryPromise;
function registry() {
  registryPromise ??= loadCommands(path.join(ROOT, 'commands'), logger);
  return registryPromise;
}

function viewOnceWrap(inner, wrapper = 'viewOnceMessage') {
  return { [wrapper]: { message: inner } };
}

function quotedImage(overrides = {}, wrapper = 'viewOnceMessage') {
  return viewOnceWrap(
    {
      imageMessage: {
        mimetype: 'image/jpeg',
        caption: 'hidden still',
        ...overrides,
      },
    },
    wrapper,
  );
}

function quotedVideo(overrides = {}, wrapper = 'viewOnceMessageV2') {
  return viewOnceWrap(
    {
      videoMessage: {
        mimetype: 'video/mp4',
        caption: 'hidden motion',
        ...overrides,
      },
    },
    wrapper,
  );
}

function quotedAudio({ ptt = false, ...overrides } = {}, wrapper = 'viewOnceMessageV2Extension') {
  return viewOnceWrap(
    {
      audioMessage: {
        mimetype: ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
        ptt,
        ...overrides,
      },
    },
    wrapper,
  );
}

function quotedSticker({ isAnimated = false, ...overrides } = {}, wrapper = 'viewOnceMessage') {
  return viewOnceWrap(
    {
      stickerMessage: {
        mimetype: 'image/webp',
        isAnimated,
        ...overrides,
      },
    },
    wrapper,
  );
}

async function encryptMedia(buffer, type) {
  const mediaKey = randomBytes(32);
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type);
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
  return { mediaKey, encrypted: Buffer.concat([ciphertext, mac]) };
}

async function withMediaFetch(respond, callback) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const response = await respond(String(input), options);
    return response === undefined ? originalFetch(input, options) : response;
  };
  try {
    return await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function context(overrides = {}) {
  const replies = [];
  const contents = [];
  const sent = [];
  const ctx = {
    prefix: '!',
    args: [],
    argsText: '',
    senderJid: OWNER,
    botJid: 'bot@s.whatsapp.net',
    chatJid: GROUP,
    isGroup: true,
    isOwner: true,
    isSudo: false,
    config: { ownerJid: OWNER, ownerDisplay: 'The Sovereign' },
    groupMeta: { subject: 'Test Domain' },
    quoted: null,
    logger,
    sock: {
      async sendMessage(jid, content) {
        sent.push({ jid, content });
        return { key: { id: `owner-${sent.length}` } };
      },
    },
    reply: async (text) => {
      replies.push({ text });
      return { ok: true };
    },
    replyContent: async (content) => {
      contents.push(content);
      return { key: { id: `chat-${contents.length}` } };
    },
    downloadViewOnce: async () => IMAGE,
    ...overrides,
  };
  return { ctx, replies, contents, sent };
}

test('vv and vv2 are independently registered under Sovereign without aliases or duplicates', async () => {
  const loaded = await registry();
  const vv = loaded.get('vv');
  const vv2 = loaded.get('vv2');

  assert.ok(vv);
  assert.ok(vv2);
  assert.notEqual(vv, vv2);
  assert.equal(vv.category, 'sovereign');
  assert.equal(vv2.category, 'sovereign');
  assert.deepEqual(vv.permissions, ['owner']);
  assert.deepEqual(vv2.permissions, ['owner']);
  assert.deepEqual(vv.aliases, []);
  assert.deepEqual(vv2.aliases, []);
  assert.equal(vv.usage, 'vv');
  assert.equal(vv2.usage, 'vv2');
  assert.equal(vv.cooldownMs, 3000);
  assert.equal(vv2.cooldownMs, 3000);
  assert.equal(vv.timeoutMs, 45000);
  assert.equal(vv2.timeoutMs, 45000);
  assert.equal(loaded.get('vv'), vv);
  assert.equal(loaded.get('vv2'), vv2);

  const sovereign = loaded.all().filter((command) => command.category === 'sovereign');
  assert.equal(sovereign.filter((command) => command.name === 'vv').length, 1);
  assert.equal(sovereign.filter((command) => command.name === 'vv2').length, 1);
});

test('buildQuotedWAMessage reconstructs the original quoted key without a synthetic ID', () => {
  const message = { imageMessage: { mediaKey: Buffer.alloc(32) } };
  const ctx = {
    botJid: 'bot@s.whatsapp.net',
    chatJid: GROUP,
    quoted: {
      message,
      stanzaId: QUOTED_ID,
      remoteJid: GROUP,
      participant: 'member:17@s.whatsapp.net',
    },
  };

  assert.deepEqual(buildQuotedWAMessage(ctx), {
    key: {
      id: QUOTED_ID,
      remoteJid: GROUP,
      participant: SENDER,
      fromMe: false,
    },
    message,
  });

  assert.deepEqual(
    buildQuotedWAMessage({
      chatJid: GROUP,
      quoted: { message, key: { id: QUOTED_ID, remoteJid: GROUP, fromMe: true } },
    }).key,
    { id: QUOTED_ID, remoteJid: GROUP, fromMe: true },
  );

  for (const fromMe of [true, false]) {
    const privateQuote = buildQuotedWAMessage({
      chatJid: OWNER,
      quoted: {
        message,
        stanzaId: QUOTED_ID,
        remoteJid: OWNER,
        key: { id: QUOTED_ID, remoteJid: OWNER, fromMe },
      },
    });
    assert.deepEqual(privateQuote.key, {
      id: QUOTED_ID,
      remoteJid: OWNER,
      fromMe,
    });

    const retry = encryptMediaRetryRequest(privateQuote.key, Buffer.alloc(32, 1), 'bot@s.whatsapp.net');
    const retryRequest = retry.content.find((node) => node.tag === 'rmr');
    assert.deepEqual(retryRequest.attrs, {
      jid: OWNER,
      from_me: String(fromMe),
      participant: undefined,
    });
  }
});

test('the Baileys downloader decrypts wrapped image, video, audio, voice and sticker media', async () => {
  const cases = [
    { kind: 'image', type: 'image', media: quotedImage(), expected: Buffer.from('image bytes') },
    { kind: 'video', type: 'video', media: quotedVideo(), expected: Buffer.from('video bytes') },
    { kind: 'audio', type: 'audio', media: quotedAudio(), expected: Buffer.from('audio bytes') },
    {
      kind: 'static sticker',
      type: 'sticker',
      media: quotedSticker(),
      expected: Buffer.from('static sticker bytes'),
    },
    {
      kind: 'animated sticker',
      type: 'sticker',
      media: quotedSticker({ isAnimated: true }),
      expected: Buffer.from('animated sticker bytes'),
    },
    {
      kind: 'voice',
      type: 'audio',
      media: { ephemeralMessage: { message: quotedAudio({ ptt: true }) } },
      expected: Buffer.from('voice bytes'),
    },
  ];
  const responses = new Map();
  const contexts = [];

  for (const [index, item] of cases.entries()) {
    const { mediaKey, encrypted } = await encryptMedia(item.expected, item.type);
    const directPath = `/mms/${item.type}/test-${index}`;
    const nested = inspectViewOnceMessage(item.media);
    assert.equal(nested.ok, true);
    Object.assign(nested.media, {
      directPath,
      mediaKey,
      ...(index === 0 ? {} : { url: `https://mmg.whatsapp.net${directPath}` }),
    });
    responses.set(`https://mmg.whatsapp.net${directPath}`, encrypted);
    contexts.push({ item, inspected: nested, directPath });
  }

  await withMediaFetch(async (url) => {
    const encrypted = responses.get(url);
    return encrypted ? new Response(encrypted) : undefined;
  }, async () => {
    for (const { item, inspected } of contexts) {
      const quotedMessage = item.media;
      const ctx = {
        chatJid: GROUP,
        botJid: 'bot@s.whatsapp.net',
        quoted: {
          message: quotedMessage,
          stanzaId: QUOTED_ID,
          remoteJid: GROUP,
          participant: SENDER,
        },
      };
      const recovered = await downloadViewOnceBuffer(inspected, {
        sock: {},
        quotedMessage,
        ctx,
      });
      assert.deepEqual(recovered, item.expected, `${item.kind} payload`);
    }
  });
});

test('missing media location triggers a refresh using the reconstructed quoted key', async () => {
  const { mediaKey, encrypted } = await encryptMedia(IMAGE, 'image');
  const quotedMessage = quotedImage({ mediaKey });
  const inspected = inspectViewOnceMessage(quotedMessage);
  const expectedKey = {
    id: QUOTED_ID,
    remoteJid: GROUP,
    participant: SENDER,
    fromMe: false,
  };
  let refreshCount = 0;

  await withMediaFetch(async (url) => {
    if (url === 'https://mmg.whatsapp.net/mms/image/refreshed') return new Response(encrypted);
    return undefined;
  }, async () => {
    const recovered = await downloadViewOnceBuffer(inspected, {
      quotedMessage,
      ctx: {
        botJid: 'bot@s.whatsapp.net',
        chatJid: GROUP,
        quoted: {
          message: quotedMessage,
          stanzaId: QUOTED_ID,
          remoteJid: GROUP,
          participant: SENDER,
        },
      },
      sock: {
        async updateMediaMessage(message) {
          refreshCount += 1;
          assert.deepEqual(message.key, expectedKey);
          const updated = structuredClone(message);
          const inner = updated.message.viewOnceMessage.message.imageMessage;
          inner.directPath = '/mms/image/refreshed';
          inner.url = 'https://mmg.whatsapp.net/mms/image/refreshed';
          return updated;
        },
      },
    });
    assert.deepEqual(recovered, IMAGE);
  });
  assert.equal(refreshCount, 1);
});

test('directPath-only media downloads through Baileys content decryption', async () => {
  const { mediaKey, encrypted } = await encryptMedia(IMAGE, 'image');
  const directPath = '/mms/image/directpath-only';
  const quotedMessage = quotedImage({ mediaKey, directPath });
  const inspected = inspectViewOnceMessage(quotedMessage);

  await withMediaFetch(async (url) => {
    if (url === `https://mmg.whatsapp.net${directPath}`) return new Response(encrypted);
    return undefined;
  }, async () => {
    const recovered = await downloadViewOnceBuffer(inspected, {
      quotedMessage,
      sock: {},
      ctx: {
        chatJid: GROUP,
        botJid: 'bot@s.whatsapp.net',
        quoted: {
          message: quotedMessage,
          stanzaId: QUOTED_ID,
          remoteJid: GROUP,
          participant: SENDER,
        },
      },
    });
    assert.deepEqual(recovered, IMAGE);
  });
});

test('HTTP 500 fails once without a duplicate download or media refresh', async () => {
  const { mediaKey } = await encryptMedia(IMAGE, 'image');
  const directPath = '/mms/image/server-error';
  const quotedMessage = quotedImage({
    mediaKey,
    directPath,
    url: `https://mmg.whatsapp.net${directPath}`,
  });
  const inspected = inspectViewOnceMessage(quotedMessage);
  let fetches = 0;
  let refreshes = 0;

  await withMediaFetch(async (url) => {
    if (url === `https://mmg.whatsapp.net${directPath}`) {
      fetches += 1;
      return new Response('', { status: 500 });
    }
    return undefined;
  }, async () => {
    await assert.rejects(
      () =>
        downloadViewOnceBuffer(inspected, {
          quotedMessage,
          ctx: {
            chatJid: GROUP,
            botJid: 'bot@s.whatsapp.net',
            quoted: {
              message: quotedMessage,
              stanzaId: QUOTED_ID,
              remoteJid: GROUP,
              participant: SENDER,
            },
          },
          sock: {
            async updateMediaMessage() {
              refreshes += 1;
              throw new Error('HTTP 500 must not request a re-upload');
            },
          },
        }),
      (error) => {
        assert.equal(error instanceof CommandError, true);
        assert.equal(error.message, RETRIEVAL_FAILED);
        assert.equal(error.cause?.output?.statusCode, 500);
        return true;
      },
    );
  });

  assert.equal(fetches, 1);
  assert.equal(refreshes, 0);
});

for (const status of [404, 410]) {
  test(`directPath-only ${status} triggers one Baileys refresh and retries successfully`, async () => {
    const { mediaKey, encrypted } = await encryptMedia(VIDEO, 'video');
    const expiredPath = `/mms/video/expired-${status}`;
    const refreshedPath = `/mms/video/refreshed-${status}`;
    const quotedMessage = quotedVideo({ mediaKey, directPath: expiredPath });
    const inspected = inspectViewOnceMessage(quotedMessage);
    const fetches = [];
    let refreshes = 0;

    await withMediaFetch(async (url) => {
      fetches.push(url);
      if (url === `https://mmg.whatsapp.net${expiredPath}`) {
        return new Response('', { status });
      }
      if (url === `https://mmg.whatsapp.net${refreshedPath}`) {
        return new Response(encrypted);
      }
      return undefined;
    }, async () => {
      const recovered = await downloadViewOnceBuffer(inspected, {
        quotedMessage,
        ctx: {
          chatJid: GROUP,
          botJid: 'bot@s.whatsapp.net',
          quoted: {
            message: quotedMessage,
            stanzaId: QUOTED_ID,
            remoteJid: GROUP,
            participant: SENDER,
          },
        },
        sock: {
          async updateMediaMessage(message) {
            refreshes += 1;
            assert.deepEqual(message.key, {
              id: QUOTED_ID,
              remoteJid: GROUP,
              participant: SENDER,
              fromMe: false,
            });
            const updated = structuredClone(message);
            const refreshedMedia = updated.message.viewOnceMessageV2.message.videoMessage;
            assert.deepEqual(Buffer.from(refreshedMedia.mediaKey), mediaKey);
            assert.equal(refreshedMedia.mimetype, 'video/mp4');
            refreshedMedia.directPath = refreshedPath;
            return updated;
          },
        },
      });
      assert.deepEqual(recovered, VIDEO);
    });

    assert.equal(refreshes, 1);
    assert.deepEqual(fetches, [
      `https://mmg.whatsapp.net${expiredPath}`,
      `https://mmg.whatsapp.net${refreshedPath}`,
    ]);
  });
}

test('failed directPath-only refresh is attempted once and does not retry indefinitely', async () => {
  const { mediaKey } = await encryptMedia(AUDIO, 'audio');
  const directPath = '/mms/audio/expired';
  const quotedMessage = quotedAudio({ mediaKey, directPath });
  const inspected = inspectViewOnceMessage(quotedMessage);
  let fetches = 0;
  let refreshes = 0;

  await withMediaFetch(async (url) => {
    if (url === `https://mmg.whatsapp.net${directPath}`) {
      fetches += 1;
      return new Response('', { status: 410 });
    }
    return undefined;
  }, async () => {
    await assert.rejects(
      () =>
        downloadViewOnceBuffer(inspected, {
          quotedMessage,
          ctx: {
            chatJid: GROUP,
            botJid: 'bot@s.whatsapp.net',
            quoted: {
              message: quotedMessage,
              stanzaId: QUOTED_ID,
              remoteJid: GROUP,
              participant: SENDER,
            },
          },
          sock: {
            async updateMediaMessage() {
              refreshes += 1;
              throw new Error('device unavailable');
            },
          },
        }),
      (error) => {
        assert.equal(error instanceof CommandError, true);
        assert.equal(error.message, RETRIEVAL_FAILED);
        return true;
      },
    );
  });

  assert.equal(fetches, 1);
  assert.equal(refreshes, 1);
});

test('private directPath retry is suppressed when the original fromMe value is unknown', async () => {
  const { mediaKey } = await encryptMedia(IMAGE, 'image');
  const directPath = '/mms/image/private-unknown-key';
  const quotedMessage = quotedImage({ mediaKey, directPath });
  const inspected = inspectViewOnceMessage(quotedMessage);
  let refreshes = 0;

  await withMediaFetch(async (url) => {
    if (url === `https://mmg.whatsapp.net${directPath}`) {
      return new Response('', { status: 404 });
    }
    return undefined;
  }, async () => {
    await assert.rejects(
      () =>
        downloadViewOnceBuffer(inspected, {
          quotedMessage,
          ctx: {
            chatJid: OWNER,
            botJid: 'bot@s.whatsapp.net',
            quoted: {
              message: quotedMessage,
              stanzaId: QUOTED_ID,
              remoteJid: OWNER,
            },
          },
          sock: {
            async updateMediaMessage() {
              refreshes += 1;
              throw new Error('must not issue a retry with an unknown key');
            },
          },
        }),
      (error) => {
        assert.equal(error instanceof CommandError, true);
        assert.equal(error.message, RETRIEVAL_FAILED);
        return true;
      },
    );
  });

  assert.equal(refreshes, 0);
});

test('Baileys re-uploads expired media using the original quote key', async () => {
  const { mediaKey, encrypted } = await encryptMedia(VIDEO, 'video');
  const quotedMessage = quotedVideo({
    mediaKey,
    directPath: '/mms/video/expired',
    url: 'https://mmg.whatsapp.net/mms/video/expired',
  });
  const inspected = inspectViewOnceMessage(quotedMessage);
  const requests = [];

  await withMediaFetch(async (url) => {
    if (url.endsWith('/mms/video/expired')) return new Response('', { status: 404 });
    if (url.endsWith('/mms/video/reuploaded')) return new Response(encrypted);
    return undefined;
  }, async () => {
    const recovered = await downloadViewOnceBuffer(inspected, {
      quotedMessage,
      ctx: {
        botJid: 'bot@s.whatsapp.net',
        chatJid: GROUP,
        quoted: {
          message: quotedMessage,
          stanzaId: QUOTED_ID,
          remoteJid: GROUP,
          participant: SENDER,
        },
      },
      sock: {
        async updateMediaMessage(message) {
          requests.push(message.key);
          const updated = structuredClone(message);
          const inner = updated.message.viewOnceMessageV2.message.videoMessage;
          inner.directPath = '/mms/video/reuploaded';
          inner.url = 'https://mmg.whatsapp.net/mms/video/reuploaded';
          return updated;
        },
      },
    });
    assert.deepEqual(recovered, VIDEO);
  });

  assert.deepEqual(requests, [
    { id: QUOTED_ID, remoteJid: GROUP, participant: SENDER, fromMe: false },
  ]);
});

test('missing media location without a usable re-upload key fails retrieval', async () => {
  const { mediaKey } = await encryptMedia(IMAGE, 'image');
  const quotedMessage = quotedImage({ mediaKey });
  const inspected = inspectViewOnceMessage(quotedMessage);

  await assert.rejects(
    () => downloadViewOnceBuffer(inspected, { quotedMessage, sock: {} }),
    (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.message, RETRIEVAL_FAILED);
      return true;
    },
  );
});

test('inspectViewOnceMessage unwraps view-once wrappers, ephemeral nesting and flagged media', () => {
  const image = inspectViewOnceMessage(quotedImage());
  assert.equal(image.ok, true);
  assert.equal(image.kind, 'image');
  assert.equal(image.mimetype, 'image/jpeg');
  assert.equal(image.caption, 'hidden still');

  const video = inspectViewOnceMessage({
    ephemeralMessage: { message: quotedVideo() },
  });
  assert.equal(video.ok, true);
  assert.equal(video.kind, 'video');
  assert.equal(video.mimetype, 'video/mp4');

  const voice = inspectViewOnceMessage(
    quotedAudio({ ptt: true }, 'viewOnceMessageV2Extension'),
  );
  assert.equal(voice.ok, true);
  assert.equal(voice.kind, 'voice');
  assert.equal(voice.ptt, true);

  const flagged = inspectViewOnceMessage({
    imageMessage: { viewOnce: true, mimetype: 'image/png' },
  });
  assert.equal(flagged.ok, true);
  assert.equal(flagged.kind, 'image');
  assert.equal(flagged.mimetype, 'image/png');
});

test('inspectViewOnceMessage recognizes wrapped stickers but not ordinary stickers', () => {
  const staticSticker = inspectViewOnceMessage(quotedSticker());
  assert.equal(staticSticker.ok, true);
  assert.equal(staticSticker.kind, 'sticker');
  assert.equal(staticSticker.downloadType, 'sticker');
  assert.equal(staticSticker.mimetype, 'image/webp');
  assert.equal(staticSticker.isAnimated, false);

  const animatedSticker = inspectViewOnceMessage(quotedSticker({ isAnimated: true }));
  assert.equal(animatedSticker.ok, true);
  assert.equal(animatedSticker.kind, 'sticker');
  assert.equal(animatedSticker.downloadType, 'sticker');
  assert.equal(animatedSticker.isAnimated, true);

  assert.equal(
    inspectViewOnceMessage({ stickerMessage: { mimetype: 'image/webp', isAnimated: true } }).ok,
    false,
  );
});

test('inspectViewOnceMessage rejects missing, plain and unsupported messages', () => {
  assert.equal(inspectViewOnceMessage(null).ok, false);
  assert.equal(inspectViewOnceMessage({ conversation: 'nope' }).reason, UNSUPPORTED);
  assert.equal(
    inspectViewOnceMessage({ imageMessage: { mimetype: 'image/jpeg' } }).reason,
    UNSUPPORTED,
  );
  assert.equal(
    inspectViewOnceMessage(viewOnceWrap({ documentMessage: { mimetype: 'application/pdf' } })).reason,
    UNSUPPORTED,
  );
});

test('recoverQuotedViewOnce requires a quoted view-once message and a usable buffer', async () => {
  await assert.rejects(() => recoverQuotedViewOnce({ quoted: null }), (error) => {
    assert.equal(error instanceof CommandError, true);
    assert.equal(error.code, 'COMMAND_USAGE');
    assert.equal(error.message, MISSING_QUOTE);
    return true;
  });

  await assert.rejects(
    () => recoverQuotedViewOnce({ quoted: { message: { conversation: 'text' } } }),
    (error) => {
      assert.equal(error.code, 'COMMAND_USAGE');
      assert.equal(error.message, UNSUPPORTED);
      return true;
    },
  );

  await assert.rejects(
    () =>
      recoverQuotedViewOnce({
        quoted: { message: quotedImage() },
        downloadViewOnce: async () => {
          throw new Error('cdn down');
        },
      }),
    (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.code, 'COMMAND_ERROR');
      assert.equal(error.message, RETRIEVAL_FAILED);
      return true;
    },
  );

  await assert.rejects(
    () =>
      recoverQuotedViewOnce({
        quoted: { message: quotedImage() },
        downloadViewOnce: async () => Buffer.alloc(0),
      }),
    /could not be retrieved/,
  );

  const recovered = await recoverQuotedViewOnce({
    quoted: { message: quotedImage() },
    downloadViewOnce: async () => IMAGE,
  });
  assert.equal(recovered.kind, 'image');
  assert.equal(recovered.buffer, IMAGE);
});

test('!vv delivers recovered image, video and audio to the current chat then the exact success line', async () => {
  const loaded = await registry();
  const command = loaded.get('vv');

  const imageCase = context({
    quoted: { message: quotedImage(), participant: SENDER },
    downloadViewOnce: async () => IMAGE,
  });
  await command.execute(imageCase.ctx);
  assert.equal(imageCase.contents.length, 1);
  assert.equal(imageCase.contents[0].image, IMAGE);
  assert.equal(imageCase.contents[0].mimetype, 'image/jpeg');
  assert.equal(imageCase.contents[0].caption, 'hidden still');
  assert.equal(imageCase.replies.length, 1);
  assert.equal(imageCase.replies[0].text, VV_SUCCESS_MESSAGE);
  assert.equal(imageCase.replies[0].text, 'Nothing stays hidden before the King.');
  assert.equal(imageCase.sent.length, 0);

  const videoCase = context({
    quoted: { message: quotedVideo() },
    downloadViewOnce: async () => VIDEO,
  });
  await command.execute(videoCase.ctx);
  assert.equal(videoCase.contents[0].video, VIDEO);
  assert.equal(videoCase.contents[0].mimetype, 'video/mp4');
  assert.equal(videoCase.replies.at(-1).text, VV_SUCCESS_MESSAGE);

  const audioCase = context({
    quoted: { message: quotedAudio({ ptt: true }) },
    downloadViewOnce: async () => AUDIO,
  });
  await command.execute(audioCase.ctx);
  assert.equal(audioCase.contents[0].audio, AUDIO);
  assert.equal(audioCase.contents[0].ptt, true);
  assert.equal(audioCase.replies.at(-1).text, VV_SUCCESS_MESSAGE);
});

test('!vv does not claim success when the quote, media, download or delivery fails', async () => {
  const loaded = await registry();
  const command = loaded.get('vv');

  const missing = context();
  await assert.rejects(() => command.execute(missing.ctx), CommandError);
  assert.equal(missing.contents.length, 0);
  assert.equal(missing.replies.length, 0);

  const unsupported = context({ quoted: { message: { conversation: 'plain' } } });
  await assert.rejects(() => command.execute(unsupported.ctx), /not a view-once/);
  assert.equal(unsupported.contents.length, 0);
  assert.doesNotMatch(JSON.stringify(unsupported.replies), /Nothing stays hidden/);

  const downloadFail = context({
    quoted: { message: quotedImage() },
    downloadViewOnce: async () => {
      throw new Error('expired');
    },
  });
  await assert.rejects(() => command.execute(downloadFail.ctx), /could not be retrieved/);
  assert.equal(downloadFail.contents.length, 0);
  assert.equal(downloadFail.replies.length, 0);

  const deliveryThrow = context({
    quoted: { message: quotedImage() },
    replyContent: async () => {
      throw new Error('send failed');
    },
  });
  await assert.rejects(() => command.execute(deliveryThrow.ctx), (error) => {
    assert.equal(error.message, DELIVERY_FAILED);
    assert.equal(error.code, 'COMMAND_ERROR');
    return true;
  });
  assert.equal(deliveryThrow.replies.length, 0);

  const deliveryNull = context({
    quoted: { message: quotedImage() },
    replyContent: async () => null,
  });
  await assert.rejects(() => command.execute(deliveryNull.ctx), /could not be delivered/);
  assert.equal(deliveryNull.replies.length, 0);
});

test('!vv2 delivers recovered media only to the configured owner DM', async () => {
  const loaded = await registry();
  const command = loaded.get('vv2');
  const { ctx, replies, contents, sent } = context({
    quoted: { message: quotedImage(), participant: SENDER },
    downloadViewOnce: async () => IMAGE,
  });

  await command.execute(ctx);

  assert.equal(contents.length, 0);
  assert.equal(replies.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, OWNER);
  assert.equal(sent[0].content.image, IMAGE);
  assert.equal(sent[0].content.mimetype, 'image/jpeg');
  assert.match(sent[0].content.caption, /Recovered view-once image/);
  assert.match(sent[0].content.caption, new RegExp(`Origin: ${GROUP}`));
  assert.match(sent[0].content.caption, /Group: Test Domain/);
  assert.match(sent[0].content.caption, new RegExp(`Sender: ${SENDER}`));
  assert.match(sent[0].content.caption, /hidden still/);
  assert.doesNotMatch(JSON.stringify(replies), /Nothing stays hidden/);
});

test('!vv2 sends supported video and voice to the owner without touching the origin chat', async () => {
  const loaded = await registry();
  const command = loaded.get('vv2');

  const videoCase = context({
    quoted: { message: quotedVideo(), participant: SENDER },
    downloadViewOnce: async () => VIDEO,
  });
  await command.execute(videoCase.ctx);
  assert.equal(videoCase.contents.length, 0);
  assert.equal(videoCase.replies.length, 0);
  assert.equal(videoCase.sent[0].jid, OWNER);
  assert.equal(videoCase.sent[0].content.video, VIDEO);

  const audioCase = context({
    quoted: { message: quotedAudio(), participant: SENDER },
    downloadViewOnce: async () => AUDIO,
  });
  await command.execute(audioCase.ctx);
  assert.equal(audioCase.contents.length, 0);
  assert.equal(audioCase.replies.length, 0);
  assert.equal(audioCase.sent[0].jid, OWNER);
  assert.equal(audioCase.sent[0].content.audio, AUDIO);
  assert.equal(audioCase.sent[0].content.ptt, false);
  assert.equal(audioCase.sent[1].jid, OWNER);
  assert.match(audioCase.sent[1].content.text, /Recovered view-once audio/);

  const voiceCase = context({
    quoted: { message: quotedAudio({ ptt: true }), participant: SENDER },
    downloadViewOnce: async () => AUDIO,
  });
  await command.execute(voiceCase.ctx);
  assert.equal(voiceCase.contents.length, 0);
  assert.equal(voiceCase.replies.length, 0);
  assert.equal(voiceCase.sent[0].jid, OWNER);
  assert.equal(voiceCase.sent[0].content.audio, AUDIO);
  assert.equal(voiceCase.sent[0].content.ptt, true);
  assert.equal(voiceCase.sent[1].jid, OWNER);
  assert.match(voiceCase.sent[1].content.text, /Recovered view-once voice/);
  assert.match(voiceCase.sent[1].content.text, new RegExp(`Origin: ${GROUP}`));
});

test('!vv2 fails safely when the owner JID is missing or invalid and never leaks media', async () => {
  const loaded = await registry();
  const command = loaded.get('vv2');

  for (const ownerJid of [null, '', 'not-a-jid', GROUP]) {
    const { ctx, replies, contents, sent } = context({
      config: { ownerJid },
      quoted: { message: quotedImage() },
    });
    await assert.rejects(() => command.execute(ctx), (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.message, OWNER_MISSING);
      return true;
    });
    assert.equal(contents.length, 0);
    assert.equal(replies.length, 0);
    assert.equal(sent.length, 0);
  }
});

test('!vv2 retrieval and delivery failures do not send media or a success report to the origin', async () => {
  const loaded = await registry();
  const command = loaded.get('vv2');

  const missing = context({ quoted: null });
  await assert.rejects(() => command.execute(missing.ctx), /Reply directly/);
  assert.equal(missing.sent.length, 0);
  assert.equal(missing.contents.length, 0);
  assert.equal(missing.replies.length, 0);

  const downloadFail = context({
    quoted: { message: quotedImage() },
    downloadViewOnce: async () => {
      throw new Error('gone');
    },
  });
  await assert.rejects(() => command.execute(downloadFail.ctx), /could not be retrieved/);
  assert.equal(downloadFail.sent.length, 0);
  assert.equal(downloadFail.contents.length, 0);

  const deliveryFail = context({
    quoted: { message: quotedImage() },
    sock: {
      async sendMessage() {
        throw new Error('dm closed');
      },
    },
  });
  await assert.rejects(() => command.execute(deliveryFail.ctx), /could not be delivered/);
  assert.equal(deliveryFail.contents.length, 0);
  assert.equal(deliveryFail.replies.length, 0);
});

test('owner destination and send payload helpers stay strict', () => {
  assert.equal(resolveOwnerDestination({ config: { ownerJid: OWNER } }), OWNER);
  assert.throws(() => resolveOwnerDestination({ config: { ownerJid: null } }), CommandError);
  assert.throws(() => resolveOwnerDestination({ config: { ownerJid: GROUP } }), CommandError);

  const payload = toSendContent({
    kind: 'image',
    buffer: IMAGE,
    mimetype: 'image/jpeg',
    caption: 'kept',
  });
  assert.deepEqual(payload, { image: IMAGE, mimetype: 'image/jpeg', caption: 'kept' });

  assert.deepEqual(
    toSendContent({
      kind: 'sticker',
      buffer: IMAGE,
      mimetype: 'image/webp',
      isAnimated: false,
      caption: 'not supported by sticker messages',
    }),
    { sticker: IMAGE, mimetype: 'image/webp', isAnimated: false },
  );
  assert.deepEqual(
    toSendContent({
      kind: 'sticker',
      buffer: VIDEO,
      mimetype: 'image/webp',
      isAnimated: true,
    }),
    { sticker: VIDEO, mimetype: 'image/webp', isAnimated: true },
  );

  const caption = ownerRevealCaption(
    { chatJid: GROUP, isGroup: true, groupMeta: { subject: 'Test Domain' }, quoted: { participant: SENDER } },
    { kind: 'image', caption: 'hidden still' },
  );
  assert.match(caption, /Recovered view-once image/);
  assert.match(caption, /hidden still/);
  assert.doesNotMatch(caption, /unknown timestamp/i);
});
