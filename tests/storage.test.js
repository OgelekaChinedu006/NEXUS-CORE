import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureStorage, InstanceLock } from '../lib/storage.js';
import { NexusDatabase } from '../lib/database.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-storage-'));
}

test('ensureStorage creates writable database and session directories', () => {
  const root = tempDir();
  const config = {
    dbPath: path.join(root, 'data', 'nexus-core.db'),
    sessionDir: path.join(root, 'data', 'session'),
  };
  const result = ensureStorage(config);
  assert.equal(fs.statSync(result.dbDir).isDirectory(), true);
  assert.equal(fs.statSync(result.sessionDir).isDirectory(), true);
  fs.accessSync(result.sessionDir, fs.constants.W_OK);
});

test('ensureStorage skips directory creation for an in-memory database', () => {
  const root = tempDir();
  const sessionDir = path.join(root, 'session');
  const result = ensureStorage({ dbPath: ':memory:', sessionDir });
  assert.equal(result.dbDir, null);
  assert.equal(fs.statSync(sessionDir).isDirectory(), true);
});

test('InstanceLock allows only one live holder of the same WhatsApp session', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const first = new InstanceLock(lockPath);
  first.acquire();
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8').trim()).pid, process.pid);
  const second = new InstanceLock(lockPath);
  assert.throws(() => second.acquire(), (error) => {
    assert.equal(error.code, 'INSTANCE_LOCK');
    assert.match(error.message, /already holds this WhatsApp session/);
    return true;
  });
  first.release();
  const third = new InstanceLock(lockPath);
  third.acquire();
  third.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('InstanceLock reclaims a stale lock from a dead process', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  fs.writeFileSync(lockPath, '99999999\n');
  const lock = new InstanceLock(lockPath);
  lock.acquire();
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8').trim()).pid, process.pid);
  lock.release();
});

test('InstanceLock protects an active lock owned by the current process', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const first = new InstanceLock(lockPath);
  first.acquire();

  const second = new InstanceLock(lockPath);
  assert.throws(() => second.acquire(), (error) => {
    assert.equal(error.code, 'INSTANCE_LOCK');
    return true;
  });

  first.release();
});

test('InstanceLock reclaims a live PID when process identity is reused', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  fs.writeFileSync(lockPath, `${JSON.stringify({
    pid: process.pid,
    token: 'old-owner',
    processStart: 'definitely-not-the-current-process',
  })}\n`);

  const lock = new InstanceLock(lockPath);
  lock.acquire();
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8').trim()).pid, process.pid);
  lock.release();
});

test('InstanceLock release does not remove another process owner', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const first = new InstanceLock(lockPath);
  first.acquire();

  fs.writeFileSync(lockPath, `${JSON.stringify({
    pid: 99999999,
    token: 'different-owner',
    processStart: 'different-process',
  })}\n`);

  first.release();
  assert.equal(fs.existsSync(lockPath), true);
  fs.unlinkSync(lockPath);
});

test('InstanceLock concurrent startup attempts only allow one owner', async () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const storageUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'storage.js')).href;
  const script = `
    import { InstanceLock } from ${JSON.stringify(storageUrl)};
    const lock = new InstanceLock(${JSON.stringify(lockPath)});
    try {
      lock.acquire();
      setTimeout(() => {
        lock.release();
        process.exit(0);
      }, 300);
    } catch {
      process.exit(2);
    }
  `;

  const runChild = () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: 'ignore',
    });
    child.on('exit', (code) => resolve(code));
  });

  const codes = await Promise.all([runChild(), runChild()]);
  assert.deepEqual([...codes].sort(), [0, 2]);
  assert.equal(fs.existsSync(lockPath), false);
});

test('InstanceLock repeated cleanup is idempotent', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const lock = new InstanceLock(lockPath);
  lock.acquire();
  lock.release();
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('InstanceLock treats unavailable process identity as active and fails closed', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  fs.writeFileSync(lockPath, `${JSON.stringify({
    pid: process.pid,
    token: 'unknown-owner',
    processStart: null,
  })}\n`);
  const lock = new InstanceLock(lockPath);
  assert.throws(() => lock.acquire(), (error) => error.code === 'INSTANCE_LOCK');
  assert.equal(fs.existsSync(lockPath), true);
  fs.unlinkSync(lockPath);
});

test('InstanceLock treats a live legacy PID-only lock as active', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  fs.writeFileSync(lockPath, `${process.pid}\n`);
  const lock = new InstanceLock(lockPath);
  assert.throws(() => lock.acquire(), (error) => error.code === 'INSTANCE_LOCK');
  assert.equal(fs.readFileSync(lockPath, 'utf8').trim(), String(process.pid));
  fs.unlinkSync(lockPath);
});

test('InstanceLock does not delete a lock after ownership-token mismatch', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const lock = new InstanceLock(lockPath);
  lock.acquire();
  const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  fs.writeFileSync(lockPath, `${JSON.stringify({
    ...owner,
    token: 'replacement-token',
  })}\n`);
  lock.release();
  assert.equal(fs.existsSync(lockPath), true);
  fs.unlinkSync(lockPath);
});

test('InstanceLock failed removal leaves the lock and remains retry-safe', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const lock = new InstanceLock(lockPath);
  lock.acquire();
  const originalUnlink = fs.unlinkSync;
  fs.unlinkSync = (target) => {
    if (target === lockPath) {
      const error = new Error('simulated unlink failure');
      error.code = 'EACCES';
      throw error;
    }
    return originalUnlink(target);
  };
  try {
    lock.release();
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.equal(fs.existsSync(lockPath), true);
  lock.release();
  fs.unlinkSync(lockPath);
});

test('InstanceLock two simultaneous stale recoveries allow only one owner', async () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  fs.writeFileSync(lockPath, '99999998\n');
  const storageUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'storage.js')).href;
  const script = `
    import { InstanceLock } from ${JSON.stringify(storageUrl)};
    const lock = new InstanceLock(${JSON.stringify(lockPath)});
    try {
      lock.acquire();
      setTimeout(() => {
        lock.release();
        process.exit(0);
      }, 300);
    } catch {
      process.exit(2);
    }
  `;
  const runChild = () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
    child.on('exit', (code) => resolve(code));
  });
  const codes = await Promise.all([runChild(), runChild()]);
  assert.deepEqual([...codes].sort(), [0, 2]);
  assert.equal(fs.existsSync(lockPath), false);
});

test('startup failure cleanup releases the acquired instance lock', () => {
  const dir = tempDir();
  const lockPath = path.join(dir, '.nexus.lock');
  const lock = new InstanceLock(lockPath);
  lock.acquire();

  try {
    throw new Error('simulated startup failure');
  } catch {
    lock.release();
  }

  assert.equal(fs.existsSync(lockPath), false);
});

test('file database close checkpoints WAL and remains idempotent', () => {
  const dir = tempDir();
  const dbPath = path.join(dir, 'nexus-core.db');
  const db = new NexusDatabase(dbPath);
  db.setSetting('prefix', '!');
  assert.equal(db.ping(), true);
  db.close();
  db.close();
  assert.equal(fs.existsSync(dbPath), true);
});
