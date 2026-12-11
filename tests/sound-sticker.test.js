import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { proto } from '@whiskeysockets/baileys';
import { loadCommands } from '../lib/registry.js';
import { createLogger } from '../lib/logger.js';
import { CommandError } from '../lib/helpers.js';
import {
  clearStickerAudioRegistrations,
  createAudioRegistrationCache,
  encodeAndVerifySoundSticker,
  installStickerAudioPatch,
  registerStickerAudio,
  SOUND_STICKER_AUDIO_FIELD,
  SOUND_STICKER_AUDIO_TAG,
} from '../lib/sound-sticker-protobuf.js';
import {
  clipDuration,
  cleanupOrphanedSoundStickerDirs,
  findQuotedVideo,
  inspectAnimatedWebp,
  probeVideo,
  SOUND_STICKER_LIMITS,
  SoundStickerService,
  validateOutputs,
  writeMediaStream,
} from '../services/sound-sticker.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function chunk(name, data) {
  const padding = data.length & 1;
  const result = Buffer.alloc(8 + data.length + padding);
  result.write(name, 0, 'ascii');
  result.writeUInt32LE(data.length, 4);
  data.copy(result, 8);
  return result;
}

function animatedWebp(durationMs = 2000) {
  const extended = Buffer.alloc(10);
  extended[0] = 0x02;
  extended.writeUIntLE(511, 4, 3);
  extended.writeUIntLE(511, 7, 3);
  const animation = Buffer.alloc(6);
  const frameHeader = Buffer.alloc(16);
  frameHeader.writeUIntLE(durationMs, 12, 3);
  const image = chunk('VP8 ', Buffer.from([1]));
  const frame = chunk('ANMF', Buffer.concat([frameHeader, image]));
  const body = Buffer.concat([
    Buffer.from('WEBP'),
    chunk('VP8X', extended),
    chunk('ANIM', animation),
    frame,
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function readWireFields(buffer) {
  let offset = 0;
  const fields = [];
  const varint = () => {
    let value = 0n;
    let shift = 0n;
    for (;;) {
      const byte = buffer[offset++];
      if (byte === undefined) throw new Error('truncated test protobuf');
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return Number(value);
      shift += 7n;
    }
  };
  while (offset < buffer.length) {
    const tag = varint();
    const number = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      varint();
      fields.push({ number, wireType });
    } else if (wireType === 2) {
      const length = varint();
      const payload = buffer.subarray(offset, offset + length);
      offset += length;
      fields.push({ number, wireType, payload });
    } else if (wireType === 1 || wireType === 5) {
      offset += wireType === 1 ? 8 : 4;
      fields.push({ number, wireType });
    } else {
      throw new Error(`unexpected test wire type ${wireType}`);
    }
  }
  return fields;
}

function soundStickerConfig(overrides = {}) {
  return {
    soundSticker: {
      maxDurationSeconds: 25,
      maxInputBytes: 1024 * 1024,
      maxStickerBytes: SOUND_STICKER_LIMITS.maxStickerBytes,
      maxAudioBytes: SOUND_STICKER_LIMITS.maxAudioBytes,
      maxConcurrent: 1,
      processTimeoutMs: 1000,
      jobTimeoutMs: 5000,
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      ...overrides,
    },
  };
}

function commandMessage() {
  return {
    key: { id: 'command-id', remoteJid: '120363000000000000@g.us', fromMe: false },
    message: { conversation: '!resonate' },
  };
}

function quotedVideo() {
  return {
    message: {
      videoMessage: {
        mediaKey: Buffer.alloc(32, 1),
        directPath: '/v/t62/media',
      },
    },
    stanzaId: 'video-id',
    participant: 'member@s.whatsapp.net',
  };
}

function makeService(tempRoot, overrides = {}) {
  return new SoundStickerService(
    soundStickerConfig(),
    createLogger({ level: 'silent' }),
    {
      createTempDir: () => mkdtemp(path.join(tempRoot, 'job-')),
      ...overrides,
    },
  );
}

test('registry exposes resonate and soundsticker in THE RELIC', async () => {
  const registry = await loadCommands(path.join(ROOT, 'commands'), createLogger({ level: 'silent' }));
  const command = registry.get('resonate');
  assert.ok(command);
  assert.equal(registry.get('soundsticker'), command);
  assert.equal(command.category, 'media');
  assert.deepEqual(command.aliases, ['soundsticker']);
  assert.equal(command.usage, 'Reply to a video with !resonate');
  assert.equal(registry.categories().find(({ id }) => id === 'media').label, 'THE RELIC');
});

test('quoted video extraction accepts the verified video payload and common wrappers only', () => {
  const video = { mediaKey: Buffer.alloc(32), directPath: '/v/test' };
  assert.equal(findQuotedVideo({ videoMessage: video }), video);
  assert.equal(findQuotedVideo({ ephemeralMessage: { message: { videoMessage: video } } }), video);
  assert.equal(findQuotedVideo({ conversation: 'not media' }), null);
  assert.equal(findQuotedVideo({ viewOnceMessage: { message: { videoMessage: video } } }), null);
  assert.throws(() => clipDuration(0, 25), CommandError);
});

test('duration is trimmed to the configured cap', () => {
  assert.equal(clipDuration(18.5, 25), 18.5);
  assert.equal(clipDuration(61, 25), 25);
  assert.equal(clipDuration(61, 60), 60);
});

test('a missing configured FFprobe path reports the correct runtime dependency', async () => {
  await assert.rejects(
    probeVideo('/tmp/unused-video', {
      ffprobePath: '/definitely/missing/ffprobe',
      processTimeoutMs: 1000,
    }, Date.now() + 2000),
    /FFprobe is unavailable/,
  );
});

test('download stream enforces the input-size limit', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nexus-sound-sticker-download-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(
    writeMediaStream(
      Readable.from([Buffer.alloc(8)]),
      path.join(root, 'video'),
      { maxBytes: 4, timeoutMs: 1000 },
    ),
    /input-size limit/,
  );
});

test('animated WebP inspection requires animation control and frame image payloads', () => {
  const info = inspectAnimatedWebp(animatedWebp());
  assert.equal(info.animated, true);
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
  assert.equal(info.frames, 1);
  assert.equal(info.durationMs, 2000);
  assert.equal(inspectAnimatedWebp(Buffer.from('not-webp')), null);
});

test('output validation checks size, WebP structure, Ogg/Opus encoding, and synchronization', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nexus-sound-sticker-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stickerPath = path.join(root, 'sticker.webp');
  const audioPath = path.join(root, 'audio.ogg');
  await writeFile(stickerPath, animatedWebp(2000));
  await writeFile(audioPath, Buffer.from('OggSvalid-test-data'));

  const config = soundStickerConfig().soundSticker;
  let verified = false;
  const output = await validateOutputs(
    stickerPath,
    audioPath,
    config,
    Date.now() + 5000,
    async () => ({ codec: 'opus', sampleRate: 48000, channels: 1, duration: 2 }),
    async () => { verified = true; },
  );
  assert.equal(verified, true);
  assert.equal(output.sticker.duration, 2);

  await writeFile(audioPath, Buffer.from('OggSvalid-test-data'));
  await assert.rejects(
    validateOutputs(
      stickerPath,
      audioPath,
      { ...config, maxStickerBytes: 1 },
      Date.now() + 5000,
      async () => ({ codec: 'opus', sampleRate: 48000, channels: 1, duration: 2 }),
      async () => {},
    ),
    /500 KiB/,
  );
  await assert.rejects(
    validateOutputs(
      stickerPath,
      audioPath,
      config,
      Date.now() + 5000,
      async () => ({ codec: 'aac', sampleRate: 48000, channels: 1, duration: 2 }),
      async () => {},
    ),
    /does not match/,
  );
});

test('audio registration encodes exactly one field 26 and is idempotently patched', () => {
  clearStickerAudioRegistrations();
  installStickerAudioPatch();
  installStickerAudioPatch();
  assert.equal(SOUND_STICKER_AUDIO_FIELD, 26);
  assert.equal(SOUND_STICKER_AUDIO_TAG, 210);

  const hash = Buffer.alloc(32, 7);
  const audio = Buffer.from(proto.Message.AudioMessage.encode(
    proto.Message.AudioMessage.create({
      mimetype: 'audio/ogg; codecs=opus',
      seconds: 4,
      ptt: true,
    }),
  ).finish());
  registerStickerAudio(hash, audio);

  const message = proto.Message.create({
    stickerMessage: { fileSha256: hash, isAnimated: true, width: 512, height: 512 },
  });
  const encoded = encodeAndVerifySoundSticker(message, hash);
  const sticker = readWireFields(encoded).find((field) => field.number === 26)?.payload;
  const embedded = readWireFields(sticker).filter((field) => field.number === 26 && field.wireType === 2);
  assert.equal(embedded.length, 1);
  assert.deepEqual(embedded[0].payload, audio);

  const unrelated = proto.Message.StickerMessage.encode(
    proto.Message.StickerMessage.create({ fileSha256: Buffer.alloc(32, 8), isAnimated: true }),
  ).finish();
  assert.equal(readWireFields(Buffer.from(unrelated)).some((field) => field.number === 26), false);
  clearStickerAudioRegistrations();
});

test('audio registration cache is bounded and removes expired values', () => {
  let now = 0;
  const cache = createAudioRegistrationCache({ maxEntries: 2, ttlMs: 10, now: () => now });
  cache.set('a', Buffer.from('one'));
  cache.set('b', Buffer.from('two'));
  now = 1;
  cache.set('c', Buffer.from('three'));
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a'), undefined);
  now = 10;
  assert.equal(cache.cleanup(), 1);
  now = 20;
  assert.equal(cache.cleanup(), 0);
  cache.set('x', Buffer.from('x'));
  cache.clear();
  assert.equal(cache.size, 0);
});

test('processing rejects a video without audio and cleans its temporary directory', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nexus-sound-sticker-test-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const service = makeService(tempRoot, {
    assertMediaTools: async () => {},
    downloadQuotedVideo: async (_video, destination) => writeFile(destination, Buffer.from('video')),
    probeVideo: async () => ({
      duration: 2,
      hasAudio: false,
      video: { codec_type: 'video' },
    }),
  });

  await assert.rejects(
    service.process({
      socket: {},
      chatJid: commandMessage().key.remoteJid,
      videoMessage: quotedVideo().message.videoMessage,
      commandMessage: commandMessage(),
      rememberSent() {},
    }),
    (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.code, 'COMMAND_USAGE');
      assert.match(error.message, /no audio track/);
      return true;
    },
  );
  assert.deepEqual(await readdir(tempRoot), []);
  await service.dispose();
});

test('orphaned sound-sticker directories are cleaned while active and permanent files are preserved', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nexus-temp-maintenance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const orphan = path.join(root, 'nexus-sound-sticker-orphan');
  const active = path.join(root, 'nexus-sound-sticker-active');
  const recent = path.join(root, 'nexus-sound-sticker-recent');
  const permanent = path.join(root, 'nexus-sound-sticker-config.json');
  await mkdir(orphan);
  await mkdir(active);
  await mkdir(recent);
  await writeFile(permanent, 'do not remove');

  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(orphan, old, old);

  const result = await cleanupOrphanedSoundStickerDirs({
    rootDir: root,
    activeDirs: new Set([active]),
    maxAgeMs: 2 * 60 * 60 * 1000,
    now: Date.now(),
  });
  assert.equal(result.removed, 1);
  assert.equal(result.failed, 0);
  assert.equal((await readdir(root)).includes('nexus-sound-sticker-orphan'), false);
  assert.equal((await readdir(root)).includes('nexus-sound-sticker-active'), true);
  assert.equal((await readdir(root)).includes('nexus-sound-sticker-recent'), true);
  assert.equal((await readdir(root)).includes('nexus-sound-sticker-config.json'), true);
});

test('a processing failure does not leave temporary files or send a message', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nexus-sound-sticker-test-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  let relays = 0;
  const service = makeService(tempRoot, {
    assertMediaTools: async () => { throw new CommandError('FFmpeg is unavailable.'); },
  });

  await assert.rejects(
    service.process({
      socket: { relayMessage: async () => { relays += 1; } },
      chatJid: commandMessage().key.remoteJid,
      videoMessage: quotedVideo().message.videoMessage,
      commandMessage: commandMessage(),
      rememberSent() {},
    }),
    (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.code, 'COMMAND_ERROR');
      assert.match(error.message, /FFmpeg is unavailable/);
      return true;
    },
  );
  assert.equal(relays, 0);
  assert.deepEqual(await readdir(tempRoot), []);
  await service.dispose();
});

test('a trimmed video is uploaded and relayed as one verified sound-sticker message', async (t) => {
  clearStickerAudioRegistrations();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'nexus-sound-sticker-test-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const stickerHash = Buffer.alloc(32, 4);
  const audioHash = Buffer.alloc(32, 5);
  const mediaKey = Buffer.alloc(32, 6);
  const relayed = [];
  const remembered = [];
  const durations = [];
  const service = makeService(tempRoot, {
    assertMediaTools: async () => {},
    downloadQuotedVideo: async (_video, destination) => writeFile(destination, Buffer.from('video')),
    probeVideo: async () => ({
      duration: 45,
      hasAudio: true,
      video: { codec_type: 'video' },
    }),
    encodeSticker: async (_input, output, duration) => {
      durations.push(duration);
      await writeFile(output, animatedWebp(2000));
      return { duration: 2, size: 100 };
    },
    extractAudio: async (_input, output, duration) => {
      durations.push(duration);
      await writeFile(output, Buffer.from('OggSvalid-test-data'));
    },
    validateOutputs: async () => ({
      sticker: { duration: 2, size: 100 },
      audio: { codec: 'opus', sampleRate: 48000, channels: 1, duration: 2 },
    }),
    createWaveform: async () => Uint8Array.from({ length: 64 }, () => 1),
    prepareWAMessageMedia: async (content) => {
      if (content.audio) {
        return {
          audioMessage: {
            url: 'https://mmg.whatsapp.net/audio',
            fileSha256: audioHash,
            fileLength: 19,
            mediaKey,
            fileEncSha256: Buffer.alloc(32, 7),
            directPath: '/v/t62/audio',
            mediaKeyTimestamp: 123,
          },
        };
      }
      return { stickerMessage: { fileSha256: stickerHash } };
    },
  });
  const socket = {
    user: { id: 'bot@s.whatsapp.net' },
    waUploadToServer: async () => {},
    relayMessage: async (jid, message, options) => relayed.push({ jid, message, options }),
  };
  const command = commandMessage();

  await service.createAndSend({
    socket,
    chatJid: command.key.remoteJid,
    quoted: quotedVideo(),
    commandMessage: command,
    rememberSent: (id, message) => remembered.push({ id, message }),
  });

  assert.deepEqual(durations, [25, 2]);
  assert.equal(relayed.length, 1);
  assert.equal(relayed[0].message.stickerMessage.isAnimated, true);
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].id, relayed[0].options.messageId);
  const encoded = Buffer.from(proto.Message.encode(relayed[0].message).finish());
  const stickerBytes = readWireFields(encoded).find((field) => field.number === 26)?.payload;
  assert.equal(readWireFields(stickerBytes).filter((field) => field.number === 26).length, 1);
  await service.dispose();
});

test('invalid quoted media is rejected before creating a job', async () => {
  const service = new SoundStickerService(
    soundStickerConfig(),
    createLogger({ level: 'silent' }),
    { createTempDir: async () => { throw new Error('must not create a directory'); } },
  );
  await assert.rejects(
    service.createAndSend({
      socket: {},
      chatJid: 'chat@s.whatsapp.net',
      quoted: { message: { conversation: 'text' } },
      commandMessage: commandMessage(),
      rememberSent() {},
    }),
    (error) => {
      assert.equal(error instanceof CommandError, true);
      assert.equal(error.code, 'COMMAND_USAGE');
      assert.match(error.message, /Reply to a video/);
      return true;
    },
  );
  await service.dispose();
});

test('dispose rejects new jobs and waits for active jobs to finish', async () => {
  const service = new SoundStickerService(
    soundStickerConfig(),
    createLogger({ level: 'silent' }),
  );
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  service.process = async () => {
    started();
    await gate;
  };
  const args = {
    socket: { waUploadToServer() {}, relayMessage() {} },
    chatJid: 'chat@s.whatsapp.net',
    quoted: quotedVideo(),
    commandMessage: commandMessage(),
    rememberSent() {},
  };

  const activeJob = service.createAndSend(args);
  await startedPromise;
  let disposed = false;
  const disposal = service.dispose().then(() => { disposed = true; });
  await Promise.resolve();
  assert.equal(disposed, false);
  await assert.rejects(service.createAndSend(args), /shutting down/);

  release();
  await Promise.all([activeJob, disposal]);
  assert.equal(disposed, true);
});
