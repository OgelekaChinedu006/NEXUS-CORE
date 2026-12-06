import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export function ensureDirectory(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function assertWritableDirectory(dirPath) {
  ensureDirectory(dirPath);
  fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
  const probe = path.join(dirPath, `.nexus-write-${process.pid}`);
  try {
    fs.writeFileSync(probe, String(process.pid), { flag: 'w' });
  } finally {
    try {
      fs.unlinkSync(probe);
    } catch {
      // Probe removal is best-effort.
    }
  }
  return dirPath;
}

export function ensureStorage(config) {
  const dbDir = path.dirname(config.dbPath);
  if (config.dbPath !== ':memory:') {
    assertWritableDirectory(dbDir);
  }
  assertWritableDirectory(config.sessionDir);
  return {
    dbDir: config.dbPath === ':memory:' ? null : dbDir,
    sessionDir: config.sessionDir,
  };
}

function readLockRecord(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          kind: 'owned',
          pid: Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
          token: typeof parsed.token === 'string' ? parsed.token : null,
          processStart: typeof parsed.processStart === 'string' ? parsed.processStart : null,
          raw,
        };
      }
    } catch {
      // Legacy lock files contain only a PID.
    }
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0
      ? { kind: 'legacy', pid, token: null, processStart: null, raw }
      : null;
  } catch {
    return null;
  }
}

function pidIsAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    return true;
  }
}

function getProcessStart(pid) {
  if (!pid) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closingParen = stat.lastIndexOf(')');
    if (closingParen !== -1) {
      const fields = stat.slice(closingParen + 2).split(' ');
      if (fields.length >= 20) {
        return `linux:${fields[19]}`;
      }
    }
  } catch {
    // /proc is unavailable on macOS and other platforms.
  }

  try {
    const result = spawnSync(
      'ps',
      ['-p', String(pid), '-o', 'lstart='],
      { encoding: 'utf8', timeout: 1000 },
    );
    if (result.status === 0 && result.stdout?.trim()) {
      return `ps:${result.stdout.trim()}`;
    }
  } catch {
    // Process identity is unavailable; callers must fail closed.
  }
  return null;
}

function getLegacyProcessCommand(pid) {
  try {
    const result = spawnSync(
      'ps',
      ['-p', String(pid), '-o', 'command='],
      { encoding: 'utf8', timeout: 1000 },
    );
    if (result.status === 0 && result.stdout?.trim()) return result.stdout.trim();
  } catch {
    // Process identity is unavailable; callers must fail closed.
  }
  return null;
}

function legacyProcessLooksLikeNexus(pid) {
  const command = getLegacyProcessCommand(pid);
  if (command === null) return null;
  return /(?:node(?:\.exe)?|nexus(?:-core)?)[^\n]*?(?:index\.js|nexus-core)/i.test(command);
}

export class InstanceLock {
  constructor(lockPath) {
    this.lockPath = lockPath;
    this.held = false;
    this.owner = null;
  }

  _recoveryLockPath() {
    return `${this.lockPath}.reclaim`;
  }

  _readRecoveryOwner(recoveryPath) {
    try {
      const raw = fs.readFileSync(path.join(recoveryPath, 'owner.json'), 'utf8').trim();
      const parsed = JSON.parse(raw);
      if (!parsed || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
      return { ...parsed, raw };
    } catch {
      return null;
    }
  }

  _removeRecoveryLock(recoveryPath) {
    try {
      const ownerPath = path.join(recoveryPath, 'owner.json');
      fs.unlinkSync(ownerPath);
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
    try {
      fs.rmdirSync(recoveryPath);
      return true;
    } catch {
      return false;
    }
  }

  _acquireRecoveryLock() {
    const recoveryPath = this._recoveryLockPath();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.mkdirSync(recoveryPath, 0o700);
        const owner = {
          pid: process.pid,
          token: crypto.randomUUID(),
          processStart: getProcessStart(process.pid),
        };
        fs.writeFileSync(
          path.join(recoveryPath, 'owner.json'),
          `${JSON.stringify(owner)}\n`,
          { encoding: 'utf8', flag: 'wx', mode: 0o600 },
        );
        return { recoveryPath, owner };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = this._readRecoveryOwner(recoveryPath);
        if (!owner) {
          if (this._removeRecoveryLock(recoveryPath)) continue;
          return null;
        }
        let stale = false;
        if (!pidIsAlive(owner.pid)) {
          stale = true;
        } else if (owner.processStart) {
          const currentStart = getProcessStart(owner.pid);
          stale = currentStart !== null && owner.processStart !== currentStart;
        }
        if (stale) {
          if (this._removeRecoveryLock(recoveryPath)) continue;
        }
        return null;
      }
    }
    return null;
  }

  _releaseRecoveryLock(recovery) {
    if (!recovery) return;
    try {
      const owner = this._readRecoveryOwner(recovery.recoveryPath);
      if (
        owner?.pid === recovery.owner.pid
        && owner.token === recovery.owner.token
        && owner.processStart === recovery.owner.processStart
      ) {
        this._removeRecoveryLock(recovery.recoveryPath);
      }
    } catch {
      // Recovery cleanup is best-effort and must not affect the process lock.
    }
  }

  acquire() {
    ensureDirectory(path.dirname(this.lockPath));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const owner = {
        pid: process.pid,
        token: crypto.randomUUID(),
        processStart: getProcessStart(process.pid),
      };
      const tempPath = path.join(
        path.dirname(this.lockPath),
        `.${path.basename(this.lockPath)}.${process.pid}.${owner.token}.tmp`,
      );
      try {
        fs.writeFileSync(tempPath, `${JSON.stringify(owner)}\n`, {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });
        fs.linkSync(tempPath, this.lockPath);
        fs.unlinkSync(tempPath);
        this.held = true;
        this.owner = owner;
        return this;
      } catch (error) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // Temp file may have already been linked or cleaned up.
        }
        if (error.code !== 'EEXIST') {
          throw error;
        }
        if (!this._reclaimStale()) {
          const record = readLockRecord(this.lockPath);
          const locked = new Error(
            `Another NEXUS CORE instance already holds this WhatsApp session${record?.pid ? ` (pid ${record.pid})` : ''}.`,
          );
          locked.code = 'INSTANCE_LOCK';
          throw locked;
        }
      }
    }
    const failed = new Error('Could not acquire the WhatsApp session instance lock.');
    failed.code = 'INSTANCE_LOCK';
    throw failed;
  }

  _reclaimStale() {
    const record = readLockRecord(this.lockPath);
    if (!record || record.pid === null) return false;
    const recovery = this._acquireRecoveryLock();
    if (!recovery) return false;
    try {
      const current = readLockRecord(this.lockPath);
      if (!current || current.raw !== record.raw) return false;

      let stale = false;
      if (!pidIsAlive(current.pid)) {
        stale = true;
      } else if (current.kind === 'owned') {
        if (current.processStart === null) {
          stale = false;
        } else {
          const currentStart = getProcessStart(current.pid);
          stale = currentStart !== null && current.processStart !== currentStart;
        }
      } else {
        // A live legacy PID-only record has no process identity and must fail closed.
        stale = false;
      }
      if (!stale) return false;

      try {
        fs.unlinkSync(this.lockPath);
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return true;
        return false;
      }
    } finally {
      this._releaseRecoveryLock(recovery);
    }
  }

  release() {
    if (!this.held) return;
    this.held = false;
    const owner = this.owner;
    if (!owner) return;
    try {
      const record = readLockRecord(this.lockPath);
      if (
        record?.kind === 'owned'
        && record.pid === owner.pid
        && record.token === owner.token
        && record.processStart === owner.processStart
      ) {
        const current = readLockRecord(this.lockPath);
        if (current?.raw === record.raw) {
          fs.unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Lock file may already be gone or replaced.
    } finally {
      this.owner = null;
    }
  }
}
