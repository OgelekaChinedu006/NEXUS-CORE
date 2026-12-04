import { proto } from '@whiskeysockets/baileys';

const STICKER_AUDIO_FIELD = 26;
const STICKER_AUDIO_TAG = (STICKER_AUDIO_FIELD << 3) | 2;
const PATCHED = Symbol.for('nexus-core.sound-sticker.encoder-patched');

export function createAudioRegistrationCache({
  maxEntries = 200,
  ttlMs = 60 * 60 * 1000,
  now = Date.now,
} = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('maxEntries must be a positive integer');
  }
  if (!Number.isFinite(ttlMs) || ttlMs < 1) {
    throw new RangeError('ttlMs must be a positive number');
  }

  const entries = new Map();
  const cleanup = () => {
    const time = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= time) entries.delete(key);
    }
    return entries.size;
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      cleanup();
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + ttlMs });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    delete(key) {
      return entries.delete(key);
    },
    cleanup,
    clear() {
      entries.clear();
    },
    get size() {
      cleanup();
      return entries.size;
    },
  };
}

const audioRegistrations = createAudioRegistrationCache();

function hashKey(hash) {
  if (!(hash instanceof Uint8Array) || hash.byteLength !== 32) return null;
  return Buffer.from(hash).toString('base64');
}

export function registerStickerAudio(stickerSha256, encodedAudioMessage) {
  const key = hashKey(stickerSha256);
  if (!key) throw new TypeError('Sticker fileSha256 must be exactly 32 bytes');
  if (!(encodedAudioMessage instanceof Uint8Array) || encodedAudioMessage.byteLength === 0) {
    throw new TypeError('Encoded AudioMessage must not be empty');
  }
  audioRegistrations.set(key, Buffer.from(encodedAudioMessage));
}

export function unregisterStickerAudio(stickerSha256) {
  const key = hashKey(stickerSha256);
  if (key) audioRegistrations.delete(key);
}

export function clearStickerAudioRegistrations() {
  audioRegistrations.clear();
}

export function cleanupStickerAudioRegistrations() {
  return audioRegistrations.cleanup();
}

export function installStickerAudioPatch(protoApi = proto) {
  const stickerType = protoApi?.Message?.StickerMessage;
  if (typeof stickerType?.encode !== 'function') {
    throw new Error('The installed Baileys StickerMessage encoder is unavailable.');
  }
  if (stickerType.encode[PATCHED]) return false;

  const encode = stickerType.encode;
  const patchedEncode = function encodeStickerWithAudio(message, writer) {
    const result = encode.call(this, message, writer);
    const key = hashKey(message?.fileSha256);
    const audio = key ? audioRegistrations.get(key) : undefined;
    if (audio) result.uint32(STICKER_AUDIO_TAG).bytes(audio);
    return result;
  };
  Object.defineProperty(patchedEncode, PATCHED, { value: true });
  stickerType.encode = patchedEncode;
  return true;
}

function readVarint(buffer, cursor) {
  let value = 0n;
  let shift = 0n;
  for (let count = 0; count < 10; count += 1) {
    if (cursor.offset >= buffer.length) throw new Error('Truncated protobuf varint');
    const byte = buffer[cursor.offset++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7n;
  }
  throw new Error('Invalid protobuf varint');
}

function readFields(buffer) {
  const fields = [];
  const cursor = { offset: 0 };
  while (cursor.offset < buffer.length) {
    const tag = Number(readVarint(buffer, cursor));
    const number = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (number < 1) throw new Error('Invalid protobuf field number');

    if (wireType === 0) {
      readVarint(buffer, cursor);
      fields.push({ number, wireType });
    } else if (wireType === 1 || wireType === 5) {
      const length = wireType === 1 ? 8 : 4;
      if (cursor.offset + length > buffer.length) throw new Error('Truncated protobuf field');
      cursor.offset += length;
      fields.push({ number, wireType });
    } else if (wireType === 2) {
      const length = Number(readVarint(buffer, cursor));
      if (!Number.isSafeInteger(length) || length < 0 || cursor.offset + length > buffer.length) {
        throw new Error('Invalid protobuf field length');
      }
      const payload = buffer.subarray(cursor.offset, cursor.offset + length);
      cursor.offset += length;
      fields.push({ number, wireType, payload });
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

export function encodeAndVerifySoundSticker(message, stickerSha256, protoApi = proto) {
  const key = hashKey(stickerSha256);
  const expectedAudio = key ? audioRegistrations.get(key) : undefined;
  if (!expectedAudio) throw new Error('No audio is registered for this sticker.');

  const encoded = Buffer.from(protoApi.Message.encode(message).finish());
  const stickers = readFields(encoded).filter(
    (field) => field.number === STICKER_AUDIO_FIELD && field.wireType === 2,
  );
  if (stickers.length !== 1) throw new Error('Encoded message must contain exactly one StickerMessage.');

  const audioFields = readFields(stickers[0].payload).filter(
    (field) => field.number === STICKER_AUDIO_FIELD && field.wireType === 2,
  );
  if (audioFields.length !== 1 || !audioFields[0].payload.equals(expectedAudio)) {
    throw new Error('Encoded sticker is missing its registered AudioMessage.');
  }
  return encoded;
}

export const SOUND_STICKER_AUDIO_FIELD = STICKER_AUDIO_FIELD;
export const SOUND_STICKER_AUDIO_TAG = STICKER_AUDIO_TAG;
