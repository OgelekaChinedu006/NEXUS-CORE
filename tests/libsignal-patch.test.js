import test from 'node:test';
import assert from 'node:assert/strict';
import SessionRecord from 'libsignal/src/session_record.js';

test('libsignal session lifecycle logs do not expose session objects', () => {
  const record = new SessionRecord();
  const session = {
    indexInfo: { closed: -1 },
    privateKey: 'SESSION_PRIVATE_KEY_SENTINEL',
  };
  const logs = [];
  const originalInfo = console.info;
  const originalWarn = console.warn;

  console.info = (...args) => logs.push(args);
  console.warn = (...args) => logs.push(args);
  try {
    record.closeSession(session);
    record.openSession(session);
    record.closeSession(session);
    record.closeSession(session);
    for (let index = 0; index < 41; index += 1) {
      record.sessions[`closed-${index}`] = {
        indexInfo: { closed: index + 1 },
        privateKey: 'SESSION_PRIVATE_KEY_SENTINEL',
      };
    }
    record.removeOldSessions();
  } finally {
    console.info = originalInfo;
    console.warn = originalWarn;
  }

  assert.ok(logs.some(([message]) => message === 'Closing session'));
  assert.ok(logs.some(([message]) => message === 'Opening session'));
  assert.ok(logs.some(([message]) => message === 'Removing old closed session'));
  assert.ok(logs.some(([message]) => message === 'Session already closed'));
  assert.ok(logs.every((args) => !args.includes(session)));
  assert.ok(!JSON.stringify(logs).includes('SESSION_PRIVATE_KEY_SENTINEL'));
});
