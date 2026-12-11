import { createHash, randomUUID } from 'node:crypto';
import { fullFrame } from '../../lib/formatter.js';
import {
  CommandError,
  commandUsageError,
  displayMention,
  formatDuration,
  formatTimestamp,
  normalizeJid,
  truncate,
} from '../../lib/helpers.js';
import { moderationParticipant } from '../../lib/command-utils.js';
import { identityJids, participantAliases } from '../../lib/identity.js';
import { parseDuration } from '../../lib/duration.js';
import { deleteRuneMessage } from '../../lib/rune-engine.js';

const MAX_SWEEP_SECONDS = 24 * 60 * 60;
const CONFIRMATION_TTL_MS = 60 * 1000;
const MAX_SWEEP_CONFIRMATIONS = 500;
const CONFIRMATION_THRESHOLD = 20;
const DURATION_ERROR = 'Duration must be a positive whole number followed by s, m, or h (maximum 24 hours).';
const USAGE_ERROR = 'Use: !sweep <@user> <duration>, or !sweep confirm <token> <@user>.';

function pruneConfirmations(confirmations, now = Date.now(), keepToken = null) {
  for (const [token, confirmation] of confirmations) {
    if (token !== keepToken && confirmation.expiresAt <= now) confirmations.delete(token);
  }
}

function resolveTarget(ctx) {
  if ((ctx.targetJids || []).length > 1) {
    throw commandUsageError('Sweep one group participant at a time.');
  }
  if (!ctx.targetJid) {
    throw commandUsageError('Mention the target, reply to their message, or pass their WhatsApp JID.');
  }

  let targetJid;
  try {
    targetJid = moderationParticipant(ctx);
  } catch (error) {
    if (
      error instanceof CommandError
      && [
        'That soul cannot be identified. Mention or reply to a real member.',
        'That soul is not a current participant in this domain.',
      ].includes(error.message)
    ) {
      throw commandUsageError(error.message);
    }
    throw error;
  }
  const targetInput = normalizeJid(ctx.targetJid);
  const matchingParticipants = (ctx.groupMeta?.participants || []).filter((participant) => {
    if (typeof participant === 'string') return normalizeJid(participant) === targetInput;
    return participantAliases(participant).includes(targetInput);
  });
  if (matchingParticipants.length > 1) {
    throw commandUsageError('That target identity matches multiple group participants and is ambiguous.');
  }
  return targetJid;
}

function targetDuration(ctx) {
  const targetJid = resolveTarget(ctx);
  const targetIds = identityJids(ctx.groupMeta, targetJid);
  const args = Array.isArray(ctx.args) ? ctx.args : [];
  const mentionTokens = args.filter((token) => String(token).startsWith('@'));
  if (mentionTokens.length > (ctx.mentions || []).length) {
    throw commandUsageError('Mention one group participant, or reply to their message.');
  }

  const remaining = args.filter((token) => {
    const value = String(token);
    if (value.startsWith('@')) return false;
    const jid = normalizeJid(value);
    return !jid || !targetIds.includes(jid);
  });
  if (remaining.length !== 1) throw commandUsageError(USAGE_ERROR);

  let durationSeconds;
  try {
    durationSeconds = parseDuration(remaining[0], {
      maxSeconds: MAX_SWEEP_SECONDS,
      errorMessage: DURATION_ERROR,
    });
  } catch (error) {
    if (error instanceof CommandError) throw commandUsageError(error.message);
    throw error;
  }

  return {
    targetJid,
    targetIds,
    durationSeconds,
  };
}

function fingerprint(rows) {
  const records = rows.map((row) => [
    row.group_jid,
    row.sender_jid,
    row.message_id,
    row.remote_jid,
    row.participant_jid,
    row.from_me,
    row.key_usable,
    row.message_timestamp,
  ]).sort((left, right) => String(left[2]).localeCompare(String(right[2])));
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

function queryHistory(ctx, { targetIds, startSeconds, endSeconds }) {
  const store = ctx.db?.messageHistory;
  if (!store
    || typeof store.findForSweep !== 'function'
    || typeof store.getCoverage !== 'function'
    || typeof store.reconstructKey !== 'function') {
    throw new CommandError('Message history is unavailable; no messages were swept.');
  }

  try {
    const rows = store.findForSweep({
      groupJid: ctx.chatJid,
      senderJids: targetIds,
      startSeconds,
      endSeconds,
    });
    const aliases = new Set(targetIds);
    const usable = [];
    for (const row of rows) {
      const key = store.reconstructKey(row);
      if (!key || key.remoteJid !== ctx.chatJid || key.fromMe) continue;
      const participantIds = identityJids(ctx.groupMeta, key.participant);
      if (!participantIds.some((jid) => aliases.has(jid))) continue;
      usable.push({ row, key });
    }

    return {
      rows,
      usable,
      missingKeys: rows.length - usable.length,
      coverage: store.getCoverage({ groupJid: ctx.chatJid }),
      fingerprint: fingerprint(rows),
    };
  } catch (error) {
    throw new CommandError(`Message history could not be queried: ${truncate(error.message, 160)}`);
  }
}

function coverageLines(coverage, startSeconds, ctx) {
  const earliest = coverage?.earliestTimestamp;
  if (earliest == null || !coverage.complete || earliest > startSeconds) {
    const earliestText = earliest == null
      ? 'No indexed group history is available.'
      : `Indexed group history starts at ${formatTimestamp(earliest, {
          locale: ctx.config.locale,
          timezone: ctx.config.timezone,
        })}, after the requested window began.`;
    return [
      `⚠️ INCOMPLETE HISTORY: ${earliestText}`,
      'Offline or unobserved messages cannot be recovered; do not treat this as a complete cleanup.',
    ];
  }
  return [
    `ℹ️ Indexed group history reaches the requested window start (${formatTimestamp(earliest, {
      locale: ctx.config.locale,
      timezone: ctx.config.timezone,
    })}).`,
    'The index cannot prove every message was observed; offline or unobserved messages cannot be recovered.',
  ];
}

function sweepReport({
  targetJid,
  durationSeconds,
  snapshot,
  attempts = 0,
  succeeded = 0,
  failures = [],
  previewToken = null,
  startSeconds,
  ctx,
}) {
  const lines = [
    `🩸 TARGET: ${displayMention(targetJid)}`,
    `⏳ REQUESTED WINDOW: ${formatDuration(durationSeconds * 1000)}`,
    `📚 MATCHING HISTORY RECORDS: ${snapshot.rows.length}`,
    `🔑 USABLE DELETION KEYS: ${snapshot.usable.length}`,
    `⚠️ MISSING / UNUSABLE KEYS: ${snapshot.missingKeys}`,
  ];

  if (previewToken) {
    lines.push(
      'No deletion requests have been sent.',
      `Confirm within 60 seconds: ${ctx.prefix}sweep confirm ${previewToken} ${displayMention(targetJid)}`,
    );
  } else {
    lines.push(
      `📨 DELETION ATTEMPTS: ${attempts}`,
      `✅ SUCCESSFUL RELAY REQUESTS: ${succeeded}`,
      `❌ FAILED RELAY REQUESTS: ${failures.length}`,
      'A successful relay request is not confirmation that WhatsApp deleted the message.',
    );
    if (failures.length) {
      const reasonCounts = new Map();
      for (const reason of failures) {
        const label = truncate(reason || 'Unknown failure', 100);
        reasonCounts.set(label, (reasonCounts.get(label) || 0) + 1);
      }
      lines.push('FAILURE REASONS:');
      for (const [reason, count] of [...reasonCounts].slice(0, 3)) {
        lines.push(`• ${reason}${count > 1 ? ` (${count})` : ''}`);
      }
      if (reasonCounts.size > 3) lines.push(`• ${reasonCounts.size - 3} other failure reason(s)`);
    }
  }

  lines.push(...coverageLines(snapshot.coverage, startSeconds, ctx));
  return fullFrame(previewToken ? '🧹 SWEEP PREVIEW' : '🧹 SWEEP RESULT', lines);
}

async function performDeletions(ctx, snapshot) {
  let succeeded = 0;
  const failures = [];
  for (const { key } of snapshot.usable) {
    try {
      const result = await deleteRuneMessage(ctx.sock, ctx.chatJid, { key }, ctx.logger);
      if (result?.ok) succeeded += 1;
      else failures.push(result?.reason || 'Unknown deletion relay failure');
    } catch (error) {
      failures.push(error.message || 'Unknown deletion relay failure');
    }
  }
  return {
    attempts: snapshot.usable.length,
    succeeded,
    failures,
  };
}

async function confirmSweep(ctx, confirmations) {
  const args = Array.isArray(ctx.args) ? ctx.args : [];
  if (args.length !== 3 || String(args[0]).toLowerCase() !== 'confirm') {
    throw commandUsageError(USAGE_ERROR);
  }
  const token = String(args[1]);
  const confirmation = confirmations.get(token);
  if (!confirmation) throw commandUsageError('That sweep confirmation is invalid or has already been used.');
  if (confirmation.expiresAt <= Date.now()) {
    confirmations.delete(token);
    throw commandUsageError('That sweep confirmation expired. Run sweep again to preview the current history.');
  }
  if (confirmation.groupJid !== ctx.chatJid || confirmation.actorJid !== ctx.senderJid) {
    throw new CommandError('That sweep confirmation belongs to another group or administrator.');
  }

  if ((ctx.targetJids || []).length !== 1) {
    throw commandUsageError('Confirm the preview for the same group participant.');
  }
  const targetJid = resolveTarget(ctx);
  if (targetJid !== confirmation.targetJid) {
    throw commandUsageError('That confirmation is bound to a different participant.');
  }
  const targetIds = identityJids(ctx.groupMeta, targetJid);

  confirmations.delete(token);
  const snapshot = queryHistory(ctx, {
    targetIds,
    startSeconds: confirmation.startSeconds,
    endSeconds: confirmation.endSeconds,
  });
  if (snapshot.fingerprint !== confirmation.fingerprint) {
    throw new CommandError('The matching message history changed after preview. Run sweep again.');
  }

  const result = await performDeletions(ctx, snapshot);
  await ctx.reply(
    sweepReport({
      targetJid,
      durationSeconds: confirmation.durationSeconds,
      snapshot,
      ...result,
      startSeconds: confirmation.startSeconds,
      ctx,
    }),
    { mentions: [targetJid] },
  );
}

export default {
  name: 'sweep',
  aliases: [],
  description: 'Request deletion of one participant’s recent group messages.',
  category: 'domain',
  usage: 'sweep <@user> <duration>',
  permissions: ['admin', 'botAdmin'],
  async execute(ctx) {
    if (!ctx.isGroup) throw new CommandError('This curse only works inside a group.');
    const confirmations = ctx.sweepConfirmations;
    if (!(confirmations instanceof Map)) {
      throw new CommandError('Sweep confirmation state is unavailable; no messages were swept.');
    }

    if (String(ctx.args?.[0] || '').toLowerCase() === 'confirm') {
      pruneConfirmations(confirmations, Date.now(), String(ctx.args?.[1] || ''));
      await confirmSweep(ctx, confirmations);
      return;
    }
    pruneConfirmations(confirmations);

    const { targetJid, targetIds, durationSeconds } = targetDuration(ctx);
    const endSeconds = Math.floor(Date.now() / 1000);
    const startSeconds = endSeconds - durationSeconds;
    const snapshot = queryHistory(ctx, { targetIds, startSeconds, endSeconds });

    if (snapshot.usable.length > CONFIRMATION_THRESHOLD) {
      const token = randomUUID();
      while (confirmations.size >= MAX_SWEEP_CONFIRMATIONS) {
        confirmations.delete(confirmations.keys().next().value);
      }
      confirmations.set(token, {
        groupJid: ctx.chatJid,
        actorJid: ctx.senderJid,
        targetJid,
        durationSeconds,
        startSeconds,
        endSeconds,
        fingerprint: snapshot.fingerprint,
        expiresAt: Date.now() + CONFIRMATION_TTL_MS,
      });
      await ctx.reply(
        sweepReport({
          targetJid,
          durationSeconds,
          snapshot,
          previewToken: token,
          startSeconds,
          ctx,
        }),
        { mentions: [targetJid] },
      );
      return;
    }

    const result = await performDeletions(ctx, snapshot);
    await ctx.reply(
      sweepReport({
        targetJid,
        durationSeconds,
        snapshot,
        ...result,
        startSeconds,
        ctx,
      }),
      { mentions: [targetJid] },
    );
  },
};
