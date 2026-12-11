import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { lstat, mkdtemp, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import {
  downloadContentFromMessage,
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';
import { CommandError, commandUsageError } from '../lib/helpers.js';
import {
  clearStickerAudioRegistrations,
  encodeAndVerifySoundSticker,
  installStickerAudioPatch,
  registerStickerAudio,
  unregisterStickerAudio,
} from '../lib/sound-sticker-protobuf.js';

const execFileAsync = promisify(execFile);
const MAX_STICKER_BYTES = 500 * 1024;
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';
const STICKER_ENCODINGS = Object.freeze([
  { fps: 12, quality: 50 },
  { fps: 10, quality: 40 },
  { fps: 8, quality: 30 },
  { fps: 6, quality: 20 },
  { fps: 5, quality: 12 },
]);
const DEFAULT_CONFIG = Object.freeze({
  maxDurationSeconds: 25,
  maxInputBytes: 64 * 1024 * 1024,
  maxStickerBytes: MAX_STICKER_BYTES,
  maxAudioBytes: MAX_AUDIO_BYTES,
  maxConcurrent: 1,
  processTimeoutMs: 60000,
  jobTimeoutMs: 110000,
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
});

export const SOUND_STICKER_TEMP_RETENTION_MS = 2 * 60 * 60 * 1000;

export async function cleanupOrphanedSoundStickerDirs({
  rootDir = os.tmpdir(),
  activeDirs = new Set(),
  maxAgeMs = SOUND_STICKER_TEMP_RETENTION_MS,
  now = Date.now(),
  readdirImpl = readdir,
  lstatImpl = lstat,
  rmImpl = rm,
} = {}) {
  const root = path.resolve(rootDir);
  const active = new Set(
    [...activeDirs].map((entry) => path.resolve(String(entry))),
  );
  let removed = 0;
  let entries = [];
  try {
    entries = await readdirImpl(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed, failed: 0 };
    throw error;
  }

  let failed = 0;
  for (const entry of entries) {
    if (!entry?.name || !entry.name.startsWith('nexus-sound-sticker-')) continue;
    const candidate = path.resolve(root, entry.name);
    if (path.dirname(candidate) !== root || active.has(candidate)) continue;
    try {
      const info = await lstatImpl(candidate);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (now - info.mtimeMs < maxAgeMs) continue;
      await rmImpl(candidate, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      if (error?.code !== 'ENOENT') failed += 1;
    }
  }
  return { removed, failed };
}

const VIDEO_WRAPPERS = Object.freeze([
  'ephemeralMessage',
  'documentWithCaptionMessage',
  'associatedChildMessage',
]);

function remainingMs(deadline) {
  const value = deadline - Date.now();
  if (value <= 0) throw new CommandError('Sound-sticker processing timed out. Try a shorter video.');
  return value;
}

function withTimeout(promise, timeoutMs, message, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new CommandError(message));
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runProcess(
  binary,
  args,
  { timeoutMs, maxBuffer = 4 * 1024 * 1024, toolName = 'FFmpeg' } = {},
) {
  try {
    const result = await execFileAsync(binary, args, {
      encoding: 'buffer',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer,
    });
    return {
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || ''),
      stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr || ''),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new CommandError(`${toolName} is unavailable. Install it or configure its binary path.`);
    }
    if (error?.code === 'ETIMEDOUT' || error?.killed) {
      throw new CommandError('Media processing timed out. Try a shorter or smaller video.');
    }
    throw new CommandError('Media processing failed. Try another video.');
  }
}

function processOptions(config, deadline, maxBuffer) {
  return {
    timeoutMs: Math.max(1, Math.min(config.processTimeoutMs, remainingMs(deadline))),
    maxBuffer,
  };
}

async function assertMediaTools(config, deadline) {
  const options = processOptions(config, deadline, 8 * 1024 * 1024);
  await runProcess(config.ffmpegPath, ['-hide_banner', '-version'], options);
  await runProcess(config.ffprobePath, ['-hide_banner', '-version'], {
    ...options,
    toolName: 'FFprobe',
  });
  const { stdout } = await runProcess(
    config.ffmpegPath,
    ['-hide_banner', '-encoders'],
    options,
  );
  const encoders = stdout.toString('utf8');
  const missing = ['libwebp', 'libopus'].filter(
    (name) => !encoders.split('\n').some((line) => line.trim().split(/\s+/).includes(name)),
  );
  if (missing.length) {
    throw new CommandError(`FFmpeg is missing required encoder(s): ${missing.join(', ')}.`);
  }
}

export function findQuotedVideo(quotedMessage) {
  let current = quotedMessage;
  for (let depth = 0; current && depth <= 5; depth += 1) {
    if (current.videoMessage) return current.videoMessage;
    const wrapper = VIDEO_WRAPPERS.find((name) => current[name]?.message);
    if (!wrapper) return null;
    current = current[wrapper].message;
  }
  return null;
}

export async function writeMediaStream(stream, destination, { maxBytes, timeoutMs }) {
  const handle = await open(destination, 'wx', 0o600);
  let written = 0;
  const timer = setTimeout(() => {
    stream.destroy?.(new Error('Media download timed out'));
  }, timeoutMs);
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk);
      written += buffer.length;
      if (written > maxBytes) {
        stream.destroy?.();
        throw commandUsageError('The quoted video exceeds the configured input-size limit.');
      }
      let offset = 0;
      while (offset < buffer.length) {
        const result = await handle.write(buffer, offset, buffer.length - offset, null);
        if (result.bytesWritten === 0) throw new Error('Could not write downloaded media.');
        offset += result.bytesWritten;
      }
    }
    if (written === 0) throw new CommandError('The quoted video download was empty.');
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError('Could not download the quoted video. Send it again and retry.');
  } finally {
    clearTimeout(timer);
    stream.destroy?.();
    await handle.close();
  }
}

async function downloadQuotedVideo(videoMessage, destination, { maxBytes, timeoutMs }) {
  if (!videoMessage?.mediaKey || (!videoMessage?.directPath && !videoMessage?.url)) {
    throw new CommandError('The quoted video no longer has downloadable media. Send it again and retry.');
  }

  let expired = false;
  const pendingStream = downloadContentFromMessage(videoMessage, 'video').then((stream) => {
    if (expired) stream.destroy?.();
    return stream;
  });
  let stream;
  try {
    stream = await withTimeout(
      pendingStream,
      timeoutMs,
      'Downloading the quoted video timed out. Try again.',
      () => {
        expired = true;
      },
    );
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError('Could not download the quoted video. It may have expired; send it again and retry.');
  }
  await writeMediaStream(stream, destination, { maxBytes, timeoutMs });
}

async function probeJson(binary, args, config, deadline) {
  const { stdout } = await runProcess(
    binary,
    args,
    {
      ...processOptions(config, deadline, 2 * 1024 * 1024),
      toolName: 'FFprobe',
    },
  );
  try {
    return JSON.parse(stdout.toString('utf8'));
  } catch {
    throw new CommandError('Could not read the media streams in the quoted video.');
  }
}

export async function probeVideo(file, config, deadline) {
  const info = await probeJson(config.ffprobePath, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type,width,height',
    '-of', 'json',
    file,
  ], config, deadline);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const duration = Number(info.format?.duration);
  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    hasAudio: streams.some((stream) => stream.codec_type === 'audio'),
    video: streams.find((stream) => stream.codec_type === 'video') || null,
  };
}

export function clipDuration(duration, maxSeconds) {
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new CommandError('Could not determine the quoted video duration.');
  }
  return Math.min(duration, maxSeconds);
}

async function encodeSticker(input, output, duration, config, deadline) {
  for (const { fps, quality } of STICKER_ENCODINGS) {
    await runProcess(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-t', duration.toFixed(3),
      '-an',
      '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', String(quality),
      '-compression_level', '4',
      '-loop', '0',
      output,
    ], processOptions(config, deadline));
    const result = await validateWebpFile(output, config.maxStickerBytes);
    if (result) return result;
  }
  throw new CommandError('This video cannot be encoded within WhatsApp’s 500 KiB sticker limit.');
}

export function inspectAnimatedWebp(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }

  const info = { width: null, height: null, animated: false, frames: 0, durationMs: 0 };
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const data = offset + 8;
    const end = data + size;
    if (end > buffer.length) return null;
    if (type === 'VP8X' && size >= 10) {
      info.animated = Boolean(buffer[data] & 0x02);
      info.width = 1 + buffer.readUIntLE(data + 4, 3);
      info.height = 1 + buffer.readUIntLE(data + 7, 3);
    } else if (type === 'ANIM' && size >= 6) {
      info.hasAnimationControl = true;
    } else if (type === 'ANMF' && size >= 24) {
      let frameOffset = data + 16;
      let hasImageChunk = false;
      while (frameOffset + 8 <= end) {
        const frameType = buffer.toString('ascii', frameOffset, frameOffset + 4);
        const frameSize = buffer.readUInt32LE(frameOffset + 4);
        const frameData = frameOffset + 8;
        if (frameData + frameSize > end) return null;
        if ((frameType === 'VP8 ' || frameType === 'VP8L') && frameSize > 0) hasImageChunk = true;
        frameOffset = frameData + frameSize + (frameSize & 1);
      }
      if (!hasImageChunk) return null;
      info.frames += 1;
      info.durationMs += buffer.readUIntLE(data + 12, 3);
    }
    offset = end + (size & 1);
  }
  return info.hasAnimationControl ? info : null;
}

async function validateWebpFile(file, maxBytes) {
  const metadata = await stat(file);
  if (metadata.size <= 0 || metadata.size > maxBytes) return null;
  const info = inspectAnimatedWebp(await readFile(file));
  if (!info?.animated || info.frames < 1 || info.width !== 512 || info.height !== 512 || info.durationMs < 1) {
    throw new CommandError('FFmpeg did not produce a valid 512×512 animated WebP sticker.');
  }
  return { ...info, duration: info.durationMs / 1000, size: metadata.size };
}

async function decodeWebpFile(file, config, deadline) {
  await runProcess(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-i', file,
    '-f', 'null',
    '-',
  ], processOptions(config, deadline));
}

async function extractAudio(input, output, duration, config, deadline) {
  await runProcess(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-map', '0:a:0',
    '-vn',
    '-af', `aresample=48000:first_pts=0,apad=whole_dur=${duration.toFixed(3)}`,
    '-t', duration.toFixed(3),
    '-ac', '1',
    '-ar', '48000',
    '-c:a', 'libopus',
    '-b:a', '32k',
    '-map_metadata', '-1',
    '-f', 'ogg',
    output,
  ], processOptions(config, deadline));
}

async function probeAudio(file, config, deadline) {
  const info = await probeJson(config.ffprobePath, [
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration',
    '-of', 'json',
    file,
  ], config, deadline);
  const stream = info.streams?.[0];
  return {
    codec: stream?.codec_name,
    sampleRate: Number(stream?.sample_rate),
    channels: Number(stream?.channels),
    duration: Number(info.format?.duration),
  };
}

export async function validateOutputs(
  stickerPath,
  audioPath,
  config,
  deadline,
  audioProbe = probeAudio,
  stickerVerifier = decodeWebpFile,
) {
  const stickerInfo = await validateWebpFile(stickerPath, config.maxStickerBytes);
  if (!stickerInfo) throw new CommandError('The generated sticker exceeds WhatsApp’s 500 KiB size limit.');
  await stickerVerifier(stickerPath, config, deadline);
  const audioStat = await stat(audioPath);
  if (audioStat.size < 4 || audioStat.size > config.maxAudioBytes) {
    throw new CommandError('The extracted audio is empty or exceeds its size limit.');
  }
  const audioHeader = await readFile(audioPath);
  if (audioHeader.toString('ascii', 0, 4) !== 'OggS') {
    throw new CommandError('FFmpeg did not produce valid Ogg audio.');
  }
  const audioInfo = await audioProbe(audioPath, config, deadline);
  if (
    audioInfo.codec !== 'opus' ||
    audioInfo.sampleRate !== 48000 ||
    audioInfo.channels !== 1 ||
    !Number.isFinite(audioInfo.duration) ||
    Math.abs(audioInfo.duration - stickerInfo.duration) > 0.1
  ) {
    throw new CommandError('The extracted Opus audio does not match the sticker animation duration.');
  }
  return { sticker: stickerInfo, audio: { ...audioInfo, size: audioStat.size } };
}

export function waveformFromPcm(pcm, bars = 64) {
  const samples = Math.floor(pcm.length / 2);
  const levels = new Array(bars).fill(0);
  if (samples === 0) return Uint8Array.from(levels);
  const perBar = Math.max(1, Math.floor(samples / bars));
  for (let bar = 0; bar < bars; bar += 1) {
    const from = bar * perBar;
    const to = Math.min(samples, from + perBar);
    let total = 0;
    for (let index = from; index < to; index += 1) total += Math.abs(pcm.readInt16LE(index * 2));
    levels[bar] = to > from ? total / (to - from) : 0;
  }
  const peak = Math.max(...levels) || 1;
  return Uint8Array.from(levels.map((level) => Math.round((level / peak) * 100)));
}

async function createWaveform(audioPath, config, deadline) {
  const { stdout } = await runProcess(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-i', audioPath,
    '-map', '0:a:0',
    '-f', 's16le',
    '-ac', '1',
    '-ar', '8000',
    'pipe:1',
  ], processOptions(config, deadline, 2 * 1024 * 1024));
  return waveformFromPcm(stdout);
}

function ownJidFor(socket, chatJid) {
  const me = socket.user || {};
  return chatJid.endsWith('@lid') && me.lid ? me.lid : me.id;
}

class BoundedSemaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }

  async run(operation) {
    if (this.active >= this.limit && this.waiters.length >= this.limit * 2) {
      throw new CommandError('Sound-sticker processors are busy. Try again shortly.');
    }
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    try {
      return await operation();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

export class SoundStickerService {
  constructor(config, logger, dependencies = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config.soundSticker };
    this.logger = logger;
    this.dependencies = dependencies;
    this.semaphore = new BoundedSemaphore(this.config.maxConcurrent);
    this.toolsReady = null;
    this.activeJobs = new Set();
    this.activeWorkDirs = new Set();
    this.disposed = false;
    installStickerAudioPatch();
  }

  async cleanupOrphanedWorkDirs({ now = Date.now(), maxAgeMs } = {}) {
    return cleanupOrphanedSoundStickerDirs({
      rootDir: os.tmpdir(),
      activeDirs: this.activeWorkDirs,
      now,
      maxAgeMs,
    });
  }

  async createAndSend({
    socket,
    chatJid,
    quoted,
    commandMessage,
    rememberSent,
  }) {
    if (this.disposed) {
      throw new CommandError('Sound-sticker processing is shutting down. Try again later.');
    }
    const videoMessage = findQuotedVideo(quoted?.message);
    if (!videoMessage) {
      throw commandUsageError('Reply to a video with !resonate to create a sound sticker.');
    }
    if (!socket?.waUploadToServer || typeof socket.relayMessage !== 'function') {
      throw new CommandError('The WhatsApp connection is not ready to upload a sound sticker.');
    }
    if (!commandMessage?.key || typeof rememberSent !== 'function') {
      throw new CommandError('Sound-sticker sending is not fully configured.');
    }

    const deadline = Date.now() + this.config.jobTimeoutMs;
    const job = this.semaphore.run(() => this.process({
      socket, chatJid, videoMessage, commandMessage, rememberSent, deadline,
    }));
    this.activeJobs.add(job);
    try {
      return await job;
    } finally {
      this.activeJobs.delete(job);
    }
  }

  async process({
    socket,
    chatJid,
    videoMessage,
    commandMessage,
    rememberSent,
    deadline = Date.now() + this.config.jobTimeoutMs,
  }) {
    const createTempDir = this.dependencies.createTempDir ||
      (() => mkdtemp(path.join(os.tmpdir(), 'nexus-sound-sticker-')));
    const workDir = await createTempDir();
    this.activeWorkDirs.add(path.resolve(workDir));
    const inputPath = path.join(workDir, 'input-video');
    const stickerPath = path.join(workDir, 'sticker.webp');
    const audioPath = path.join(workDir, 'audio.ogg');
    let registeredHash = null;
    let relayStarted = false;

    try {
      if (!this.toolsReady) {
        const check = this.dependencies.assertMediaTools || assertMediaTools;
        this.toolsReady = Promise.resolve(check(this.config, deadline));
      }
      try {
        await withTimeout(
          this.toolsReady,
          remainingMs(deadline),
          'Checking FFmpeg timed out.',
        );
      } catch (error) {
        this.toolsReady = null;
        throw error;
      }

      const download = this.dependencies.downloadQuotedVideo || downloadQuotedVideo;
      await download(videoMessage, inputPath, {
        maxBytes: this.config.maxInputBytes,
        timeoutMs: Math.min(this.config.processTimeoutMs, remainingMs(deadline)),
      });

      const probe = this.dependencies.probeVideo || probeVideo;
      const videoInfo = await probe(inputPath, this.config, deadline);
      if (!videoInfo.video) {
        throw commandUsageError('The quoted media does not contain a video stream.');
      }
      if (!videoInfo.hasAudio) {
        throw commandUsageError('That video has no audio track, so it cannot become a sound sticker.');
      }
      const duration = clipDuration(videoInfo.duration, this.config.maxDurationSeconds);

      const encode = this.dependencies.encodeSticker || encodeSticker;
      const animation = await encode(inputPath, stickerPath, duration, this.config, deadline);
      const extract = this.dependencies.extractAudio || extractAudio;
      await extract(inputPath, audioPath, animation.duration, this.config, deadline);

      const validate = this.dependencies.validateOutputs || validateOutputs;
      const output = await validate(stickerPath, audioPath, this.config, deadline);
      const seconds = Math.max(1, Math.round(output.sticker.duration));
      const prepareMedia = this.dependencies.prepareWAMessageMedia || prepareWAMessageMedia;
      const audioUpload = await withTimeout(
        prepareMedia(
          { audio: await readFile(audioPath), mimetype: AUDIO_MIMETYPE, seconds },
          { upload: socket.waUploadToServer },
        ),
        remainingMs(deadline),
        'Uploading the sound-sticker audio timed out.',
      );
      const stickerUpload = await withTimeout(
        prepareMedia(
          { sticker: await readFile(stickerPath), isAnimated: true },
          { upload: socket.waUploadToServer },
        ),
        remainingMs(deadline),
        'Uploading the sound-sticker animation timed out.',
      );

      const audio = audioUpload?.audioMessage;
      const sticker = stickerUpload?.stickerMessage;
      if (!audio?.url || !audio?.fileSha256 || !audio?.mediaKey || !audio?.fileEncSha256 || !sticker?.fileSha256) {
        throw new CommandError('WhatsApp returned incomplete sound-sticker upload metadata.');
      }
      sticker.isAnimated = true;
      sticker.width = 512;
      sticker.height = 512;

      const waveformFn = this.dependencies.createWaveform || createWaveform;
      const waveform = await waveformFn(audioPath, this.config, deadline);
      const audioBytes = Buffer.from(proto.Message.AudioMessage.encode(
        proto.Message.AudioMessage.create({
          url: audio.url,
          mimetype: AUDIO_MIMETYPE,
          fileSha256: audio.fileSha256,
          fileLength: audio.fileLength,
          seconds,
          ptt: true,
          mediaKey: audio.mediaKey,
          fileEncSha256: audio.fileEncSha256,
          directPath: audio.directPath,
          mediaKeyTimestamp: audio.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
          waveform,
        }),
      ).finish());

      registerStickerAudio(sticker.fileSha256, audioBytes);
      registeredHash = sticker.fileSha256;
      const generateMessage = this.dependencies.generateWAMessageFromContent || generateWAMessageFromContent;
      const message = generateMessage(
        chatJid,
        { stickerMessage: sticker },
        { quoted: commandMessage, userJid: ownJidFor(socket, chatJid) },
      );
      const verify = this.dependencies.encodeAndVerifySoundSticker || encodeAndVerifySoundSticker;
      verify(message.message, sticker.fileSha256);

      rememberSent(message.key.id, message.message, message.key);
      relayStarted = true;
      await withTimeout(
        socket.relayMessage(chatJid, message.message, { messageId: message.key.id }),
        remainingMs(deadline),
        'Sending the sound sticker timed out.',
      );

      this.logger?.info?.(
        `Sound sticker sent (${output.sticker.duration.toFixed(2)}s, ${output.sticker.size} bytes).`,
      );
    } catch (error) {
      if (registeredHash && !relayStarted) unregisterStickerAudio(registeredHash);
      throw error;
    } finally {
      try {
        await rm(workDir, { recursive: true, force: true });
      } finally {
        this.activeWorkDirs.delete(path.resolve(workDir));
      }
    }
  }

  async dispose() {
    this.disposed = true;
    await Promise.allSettled(this.activeJobs);
    clearStickerAudioRegistrations();
    this.toolsReady = null;
  }
}

export const SOUND_STICKER_LIMITS = Object.freeze({
  maxStickerBytes: MAX_STICKER_BYTES,
  maxAudioBytes: MAX_AUDIO_BYTES,
});
