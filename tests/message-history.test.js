import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NexusDatabase } from '../lib/database.js';

const GROUP = '120363000000000000@g.us';
const OTHER_GROUP = '120363000000000001@g.us';
const USER = '111@s.whatsapp.net';
const LID = '123@lid';
const OTHER = '222@s.whatsapp.net';

function freshDb(t) {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

test('message history inserts, finds and reconstructs usable deletion keys', (t) => {
  const db = freshDb(t);
  const now = 1_700_000_000;
  const first = db.messageHistory.index({
    groupJid: GROUP,
    senderJid: LID,
    senderAliases: [LID, USER],
    key: {
      id: 'MESSAGE-1',
      remoteJid: GROUP,
      participant: LID,
      fromMe: false,
    },
    messageTimestamp: now - 30,
    observedAt: now,
  });
  assert.equal(first.inserted, true);
  const found = db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: [USER],
    startSeconds: now - 60,
    endSeconds: now,
  });
  assert.equal(found.length, 1);
  assert.deepEqual(db.messageHistory.reconstructKey(found[0]), {
    id: 'MESSAGE-1',
    remoteJid: GROUP,
    participant: LID,
    fromMe: false,
  });
});

test('message history blocks duplicate message IDs but keeps cross-group records isolated', (t) => {
  const db = freshDb(t);
  const now = 1_700_000_000;
  const key = {
    id: 'SHARED-ID',
    remoteJid: GROUP,
    participant: USER,
  };
  assert.equal(db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key,
    messageTimestamp: now - 20,
    observedAt: now,
  }).inserted, true);
  assert.equal(db.messageHistory.index({
    groupJid: GROUP,
    senderJid: LID,
    senderAliases: [LID],
    key,
    messageTimestamp: now - 10,
    observedAt: now,
  }).inserted, false);
  assert.equal(db.messageHistory.index({
    groupJid: OTHER_GROUP,
    senderJid: USER,
    key: { ...key, id: 'SHARED-ID', remoteJid: OTHER_GROUP },
    messageTimestamp: now - 20,
    observedAt: now,
  }).inserted, true);

  assert.equal(db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: [USER],
    startSeconds: now - 30,
    endSeconds: now,
  }).length, 1);
  assert.equal(db.messageHistory.findForSweep({
    groupJid: OTHER_GROUP,
    senderJids: [USER],
    startSeconds: now - 30,
    endSeconds: now,
  }).length, 1);
});

test('message history matches timestamp boundaries and exposes unusable keys', (t) => {
  const db = freshDb(t);
  const now = 1_700_000_000;
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: null,
    messageId: 'NO-KEY',
    messageTimestamp: now - 30,
    observedAt: now,
  });
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'START', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - 20,
    observedAt: now,
  });
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'END', remoteJid: GROUP, participant: USER },
    messageTimestamp: now,
    observedAt: now,
  });

  const rows = db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: [USER],
    startSeconds: now - 20,
    endSeconds: now,
  });
  assert.deepEqual(rows.map((row) => row.message_id), ['END', 'START']);
  assert.equal(db.messageHistory.countUnusable({ groupJid: GROUP }), 1);
  assert.equal(db.messageHistory.reconstructKey(rows.find((row) => row.message_id === 'END') || null)?.id, 'END');
});

test('message history converts millisecond timestamps and reports coverage', (t) => {
  const db = freshDb(t);
  const milliseconds = 1_700_000_000_123;
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'MS-ID', remoteJid: GROUP, participant: USER },
    messageTimestamp: milliseconds,
    observedAt: 1_700_000_100,
  });
  assert.deepEqual(db.messageHistory.getCoverage({ groupJid: GROUP }), {
    earliestTimestamp: 1_700_000_000,
    latestTimestamp: 1_700_000_000,
    complete: true,
  });
  assert.equal(db.messageHistory.getCoverage({ groupJid: OTHER_GROUP }).complete, false);
});

test('message history pruning uses observed_at and persists across reopen', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-message-history-'));
  const filePath = path.join(directory, 'nexus.sqlite');
  let db = null;
  t.after(() => {
    db?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db = new NexusDatabase(filePath);
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'OLD', remoteJid: GROUP, participant: USER },
    messageTimestamp: 1_699_000_000,
    observedAt: 1_700_000_000,
  });
  db.close();

  db = new NexusDatabase(filePath);
  assert.equal(db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: [USER],
    startSeconds: 1_698_999_999,
    endSeconds: 1_699_000_001,
  }).length, 1);
  assert.equal(db.messageHistory.prune(24 * 60 * 60, 1_700_086_401), 1);
  assert.equal(db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: [USER],
    startSeconds: 1_698_999_999,
    endSeconds: 1_699_000_001,
  }).length, 0);
});

test('message history pruning preserves the complete 24-hour sweep window', (t) => {
  const db = new NexusDatabase(':memory:');
  t.after(() => db.close());
  const now = 1_700_000_000;

  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'BOUNDARY', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - 24 * 60 * 60,
    observedAt: now - 24 * 60 * 60,
  });
  db.messageHistory.index({
    groupJid: GROUP,
    senderJid: USER,
    key: { id: 'OLD', remoteJid: GROUP, participant: USER },
    messageTimestamp: now - 26 * 60 * 60,
    observedAt: now - 26 * 60 * 60,
  });

  assert.equal(db.messageHistory.prune(undefined, now), 1);
  assert.deepEqual(db.messageHistory.findForSweep({
    groupJid: GROUP,
    senderJids: [USER],
    startSeconds: now - 24 * 60 * 60,
    endSeconds: now,
  }).map((row) => row.message_id), ['BOUNDARY']);
});
