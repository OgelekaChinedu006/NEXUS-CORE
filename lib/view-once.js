import { downloadContentFromMessage, downloadMediaMessage, getContentType } from '@whiskeysockets/baileys';
import {
  CommandError,
  commandUsageError,
  isUserJid,
  normalizeJid,
  sanitizeField,
} from './helpers.js';

export const VV_SUCCESS_MESSAGE = 'Nothing stays hidden before the King.';

const VIEW_ONCE_WRAPPERS = new Set([
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
]);

const OTHER_WRAPPERS = [
  'ephemeralMessage',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage',
];

const SUPPORTED = Object.freeze({
  imageMessage: { kind: 'image', downloadType: 'image' },
  videoMessage: { kind: 'video', downloadType: 'video' },
  audioMessage: { kind: 'audio', downloadType: 'audio' },
  stickerMessage: { kind: 'sticker', downloadType: 'sticker' },
});

const MISSING_QUOTE = 'Reply directly to a view-once message.';
const UNSUPPORTED = 'That message is not a view-once image, video, audio, voice note or sticker supported by recovery.';
const RETRIEVAL_FAILED = 'The view-once media could not be retrieved. It may be inaccessible or expired.';
const DELIVERY_FAILED = 'The recovered media could not be delivered.';
const OWNER_MISSING = 'The Sovereign destination is not configured.';

function isViewOnceFlag(value) {
  return value === true || value === 1 || value === '1';
}

function unwrapQuoted(message) {
  let current = message;
  let viewOnce = false;
  for (let depth = 0; depth <= 6; depth += 1) {
    if (!current || typeof current !== 'object') break;
    const viewOnceKey = [...VIEW_ONCE_WRAPPERS].find((key) => current[key]?.message);
    if (viewOnceKey) {
      viewOnce = true;
      current = current[viewOnceKey].message;
      continue;
    }
    const otherKey = OTHER_WRAPPERS.find((key) => current[key]?.message);
    if (otherKey) {
      current = current[otherKey].message;
      continue;
    }
    break;
  }
  return { content: current, viewOnce };
}

export function inspectViewOnceMessage(message) {
  if (!message || typeof message !== 'object') {
    return { ok: false, reason: MISSING_QUOTE };
  }

  const { content, viewOnce: wrappedViewOnce } = unwrapQuoted(message);
  const type = getContentType(content || {});
  const spec = type ? SUPPORTED[type] : null;
  const media = spec ? content[type] : null;

  if (!spec || !media || typeof media !== 'object') {
    return { ok: false, reason: UNSUPPORTED };
  }

  if (!wrappedViewOnce && !isViewOnceFlag(media.viewOnce)) {
    return { ok: false, reason: UNSUPPORTED };
  }

  const ptt = type === 'audioMessage' && Boolean(media.ptt);
  return {
    ok: true,
    kind: ptt ? 'voice' : spec.kind,
    downloadType: spec.downloadType,
    type,
    media,
    mimetype: typeof media.mimetype === 'string' && media.mimetype ? media.mimetype : undefined,
    caption: typeof media.caption === 'string' && media.caption ? media.caption : undefined,
    ...(type === 'stickerMessage' && typeof media.isAnimated === 'boolean'
      ? { isAnimated: media.isAnimated }
      : {}),
    ptt,
  };
}

export function requireQuotedViewOnce(ctx) {
  const quotedMessage = ctx?.quoted?.message;
  if (!quotedMessage) throw commandUsageError(MISSING_QUOTE);
  const inspected = inspectViewOnceMessage(quotedMessage);
  if (!inspected.ok) throw commandUsageError(inspected.reason);
  return { quotedMessage, inspected };
}

export function resolveOwnerDestination(ctx) {
  const ownerJid = normalizeJid(ctx?.config?.ownerJid);
  if (!ownerJid || !isUserJid(ownerJid)) {
    throw new CommandError(OWNER_MISSING);
  }
  return ownerJid;
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function isUsableBuffer(value) {
  return Buffer.isBuffer(value) && value.length > 0;
}

function retrievalFailure(cause) {
  const error = new CommandError(RETRIEVAL_FAILED);
  if (cause !== undefined) error.cause = cause;
  return error;
}

export function buildQuotedWAMessage(ctx, quotedMessage = ctx?.quoted?.message) {
  const quoted = ctx?.quoted;
  const quotedKey = quoted?.key || {};
  const participant = normalizeJid(quotedKey.participant || quoted?.participant);
  const botJid = normalizeJid(ctx?.botJid);
  const stanzaId =
    typeof quotedKey.id === 'string' && quotedKey.id
      ? quotedKey.id
      : typeof quoted?.stanzaId === 'string' && quoted.stanzaId
        ? quoted.stanzaId
        : undefined;
  const remoteJid =
    normalizeJid(quotedKey.remoteJid) ||
    normalizeJid(quoted?.remoteJid) ||
    normalizeJid(ctx?.chatJid);
  const fromMe =
    typeof quotedKey.fromMe === 'boolean'
      ? quotedKey.fromMe
      : typeof quoted?.fromMe === 'boolean'
        ? quoted.fromMe
        : participant && botJid
          ? participant === botJid
          : undefined;
  const key = { ...quotedKey };
  if (stanzaId) key.id = stanzaId;
  else delete key.id;
  if (remoteJid) key.remoteJid = remoteJid;
  else delete key.remoteJid;
  if (participant) key.participant = participant;
  else delete key.participant;
  if (fromMe !== undefined) key.fromMe = fromMe;
  else delete key.fromMe;
  return { key, message: quotedMessage };
}

function silentLogger() {
  const logger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
    child() {
      return logger;
    },
  };
  return logger;
}

export async function downloadViewOnceBuffer(
  inspected,
  { sock, quotedMessage, logger, ctx } = {},
) {
  let message = buildQuotedWAMessage(ctx, quotedMessage);
  let refreshedMessage = message;
  let refreshAttempted = false;
  const updateMediaMessage =
    typeof sock?.updateMediaMessage === 'function'
      ? (quoted) => sock.updateMediaMessage(quoted)
      : null;

  const hasMediaLocation = (media) =>
    (typeof media?.url === 'string' && media.url.length > 0) ||
    (typeof media?.directPath === 'string' && media.directPath.length > 0);

  const canRefresh = (quoted, media) =>
    Boolean(
      updateMediaMessage &&
        quoted?.key?.id &&
        quoted?.key?.remoteJid &&
        typeof quoted?.key?.fromMe === 'boolean' &&
        media?.mediaKey,
    );

  const refresh = async (quoted) => {
    if (refreshAttempted) throw new Error('View-once media refresh was already attempted.');
    refreshAttempted = true;
    refreshedMessage = await updateMediaMessage(quoted);
    if (!refreshedMessage?.message) {
      throw new Error('View-once media refresh returned no message.');
    }
    message = refreshedMessage;
    return refreshedMessage;
  };

  const currentMedia = () => {
    const current = inspectViewOnceMessage(message.message);
    return current.ok ? current.media : inspected.media;
  };

  if (
    !hasMediaLocation(inspected.media) &&
    canRefresh(message, inspected.media)
  ) {
    try {
      await refresh(message);
    } catch (error) {
      logger?.warn?.(`View-once media refresh failed: ${error?.message || error}`);
      throw retrievalFailure(error);
    }
  }

  const downloadCurrentMessage = async () => {
    const media = currentMedia();
    if (typeof media?.url === 'string' && media.url.length > 0) {
      const reupload = updateMediaMessage
        ? {
            logger: silentLogger(),
            reuploadRequest: (quoted) => refresh(quoted),
          }
        : undefined;
      const buffer = await downloadMediaMessage(message, 'buffer', {}, reupload);
      if (isUsableBuffer(buffer)) return buffer;
      throw new Error('Baileys returned an empty view-once media buffer.');
    }

    if (!media?.directPath) {
      throw new Error('View-once media has no URL or directPath.');
    }

    const stream = await downloadContentFromMessage(media, inspected.downloadType);
    const buffer = await streamToBuffer(stream);
    if (isUsableBuffer(buffer)) return buffer;
    throw new Error('Baileys returned an empty view-once media stream.');
  };

  try {
    try {
      return await downloadCurrentMessage();
    } catch (error) {
      const status = error?.status ?? error?.statusCode ?? error?.output?.statusCode;
      if ([404, 410].includes(status) && canRefresh(message, currentMedia()) && !refreshAttempted) {
        try {
          await refresh(message);
        } catch (refreshError) {
          logger?.warn?.(`View-once media refresh failed: ${refreshError?.message || refreshError}`);
          throw new AggregateError(
            [error, refreshError],
            'View-once media download and refresh both failed.',
          );
        }
        return await downloadCurrentMessage();
      }
      throw error;
    }
  } catch (error) {
    if (!(error instanceof AggregateError)) {
      logger?.warn?.(`View-once media download failed: ${error?.message || error}`);
    }
    throw retrievalFailure(error);
  }
}

export async function recoverQuotedViewOnce(ctx) {
  const { quotedMessage, inspected } = requireQuotedViewOnce(ctx);
  const download = typeof ctx.downloadViewOnce === 'function' ? ctx.downloadViewOnce : downloadViewOnceBuffer;
  let buffer;
  try {
    buffer = await download(inspected, {
      sock: ctx.sock,
      quotedMessage,
      logger: ctx.logger,
      ctx,
    });
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(RETRIEVAL_FAILED);
  }
  if (!isUsableBuffer(buffer)) throw new CommandError(RETRIEVAL_FAILED);
  return { ...inspected, buffer };
}

export function toSendContent(recovered, { caption } = {}) {
  const media = recovered.buffer;
  const mimetype = recovered.mimetype;
  const text = caption === undefined ? recovered.caption : caption;
  if (recovered.kind === 'image') {
    return {
      image: media,
      ...(mimetype ? { mimetype } : {}),
      ...(text ? { caption: text } : {}),
    };
  }
  if (recovered.kind === 'video') {
    return {
      video: media,
      ...(mimetype ? { mimetype } : {}),
      ...(text ? { caption: text } : {}),
    };
  }
  if (recovered.kind === 'sticker') {
    return {
      sticker: media,
      ...(mimetype ? { mimetype } : {}),
      ...(typeof recovered.isAnimated === 'boolean' ? { isAnimated: recovered.isAnimated } : {}),
    };
  }
  return {
    audio: media,
    ...(mimetype ? { mimetype } : {}),
    ptt: recovered.kind === 'voice' || recovered.ptt === true,
  };
}

export function ownerRevealCaption(ctx, recovered) {
  const lines = [`Recovered view-once ${recovered.kind}`];
  if (ctx?.chatJid) lines.push(`Origin: ${sanitizeField(ctx.chatJid, 80)}`);
  if (ctx?.isGroup && ctx.groupMeta?.subject) {
    lines.push(`Group: ${sanitizeField(ctx.groupMeta.subject, 80)}`);
  }
  if (ctx?.quoted?.participant) {
    lines.push(`Sender: ${sanitizeField(ctx.quoted.participant, 80)}`);
  }
  if (recovered.caption) lines.push(sanitizeField(recovered.caption, 300));
  return lines.join('\n');
}

export async function deliverToChat(ctx, content) {
  if (typeof ctx.replyContent !== 'function') {
    throw new CommandError(DELIVERY_FAILED);
  }
  try {
    const result = await ctx.replyContent(content);
    if (result == null) throw new CommandError(DELIVERY_FAILED);
    return result;
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(DELIVERY_FAILED);
  }
}

export async function deliverToOwner(ctx, ownerJid, content) {
  const sock = ctx.sock;
  if (!sock || typeof sock.sendMessage !== 'function') {
    throw new CommandError(DELIVERY_FAILED);
  }
  try {
    const result = await sock.sendMessage(ownerJid, content);
    if (result == null) throw new CommandError(DELIVERY_FAILED);
    return result;
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(DELIVERY_FAILED);
  }
}

export { DELIVERY_FAILED, MISSING_QUOTE, OWNER_MISSING, RETRIEVAL_FAILED, UNSUPPORTED };
