import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig, inspectOwnerJid } from './config/config.js';
import { createLogger } from './lib/logger.js';
import { NexusDatabase } from './lib/database.js';
import { loadCommands } from './lib/registry.js';
import { createHandler } from './handler/handler.js';
import { ConnectionManager } from './connection/connection.js';
import { createServices } from './services/index.js';
import { ensureStorage, InstanceLock } from './lib/storage.js';
import { loadEnv } from './lib/env.js';

function warnOwnerJid(logger, env) {
  const inspection = inspectOwnerJid(env.OWNER_JID);
  if (inspection.jid) return;
  if (!inspection.configured) {
    logger.warn('OWNER_JID is not configured. Owner-only commands will remain sealed.');
    return;
  }
  const hints = {
    malformed: 'OWNER_JID is malformed. Use digits plus @s.whatsapp.net (example 447700900123@s.whatsapp.net).',
    'not-private': 'OWNER_JID must be a private user JID, not a group, broadcast, or newsletter.',
    'unsupported-domain': 'OWNER_JID must use @s.whatsapp.net or @lid.',
  };
  logger.warn(hints[inspection.reason] || 'OWNER_JID is invalid. Owner-only commands will remain sealed.');
}

export function createShutdownOnce(run, logger) {
  let shutdownPromise = null;
  return (...args) => {
    if (shutdownPromise) {
      try {
        logger?.warn?.('Shutdown already in progress.');
      } catch {
        // Shutdown admission must not depend on logging.
      }
      return shutdownPromise;
    }
    shutdownPromise = Promise.resolve()
      .then(() => run(...args))
      .then((result) => {
        if (result?.shutdownAborted) shutdownPromise = null;
        return result;
      }, (error) => {
        shutdownPromise = null;
        throw error;
      });
    return shutdownPromise;
  };
}

export async function runShutdownOperations({
  signal,
  exitCode = 0,
  handler,
  soundSticker,
  connection,
  closeDatabase,
  releaseLock,
  logger,
  exit = process.exit,
} = {}) {
  try {
    logger?.info?.(`${signal} received; releasing the vessel gracefully.`);
  } catch {
    // Shutdown must continue even if logging fails.
  }
  const attempt = async (label, operation) => {
    try {
      return { ok: true, value: await operation() };
    } catch (error) {
      try {
        logger?.error?.(
          `${label} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } catch {
        // Shutdown must continue even if logging fails.
      }
      return { ok: false, error };
    }
  };

  await attempt('Handler shutdown', () => handler?.shutdown());
  await attempt('Sound sticker shutdown', () => soundSticker?.dispose());
  await attempt('Connection shutdown', () => connection?.stop());
  const database = await attempt('Database close', () => closeDatabase?.());
  if (!database.ok && database.error?.code === 'MAINTENANCE_TERMINATION_UNCONFIRMED') {
    return { ok: false, shutdownAborted: true };
  }
  if (database.value?.ok === false) {
    try {
      logger?.error?.(
        `Database shutdown checkpoint failed: ${database.value.checkpoint?.error?.message || 'no details returned'}`,
      );
    } catch {
      // Checkpoint status is returned to the caller even if logging fails.
    }
  }
  if (database.value?.terminationError) {
    try {
      logger?.error?.(
        `Maintenance worker termination reported an error before exit confirmation: ${database.value.terminationError.message}`,
      );
    } catch {
      // The worker exit result remains authoritative if logging fails.
    }
  }
  await attempt('Instance lock release', () => releaseLock?.());
  exit(exitCode);
  return { ok: true, shutdownAborted: false };
}

async function main() {
  loadEnv();
  const config = createConfig(process.env);
  const logger = createLogger({ level: config.logLevel });
  ensureStorage(config);
  const lock = new InstanceLock(path.join(config.sessionDir, config.instanceLockFile));
  lock.acquire();
  process.once('exit', () => lock.release());

  let db = null;
  let handler = null;
  let connection = null;
  let services = null;

  const shutdown = createShutdownOnce((signal, exitCode = 0) => runShutdownOperations({
    signal,
    exitCode,
    handler,
    soundSticker: services?.soundSticker,
    connection,
    closeDatabase: () => db?.closeAsync(),
    releaseLock: () => lock.release(),
    logger,
  }), logger);

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  process.on('uncaughtException', (error) => {
    logger.error(`Uncaught exception: ${error.message}`);
    void shutdown('uncaughtException', 1);
  });

  try {
    db = await NexusDatabase.open(config.dbPath);
    const registry = await loadCommands(config.commandsDir, logger);
    services = createServices(config, logger);
    try {
      await services.soundSticker?.cleanupOrphanedWorkDirs?.();
    } catch (error) {
      logger.warn(`Startup temporary-file cleanup failed: ${error.message}`);
    }
    connection = new ConnectionManager({
      config,
      logger,
      getCommandCount: () => registry.size,
    });
    handler = createHandler({ config, db, logger, registry, connection, services });

    connection.on('socket', (socket) => handler.attach(socket));
    connection.on('state', ({ state }) => logger.debug(`Connection state: ${state}`));
    connection.on('logged-out', () => {
      logger.error('Reauthentication required: delete the session only after understanding the logout, then restart.');
      void shutdown('logged-out', 0);
    });
    connection.on('conflict', () => {
      logger.error('Another session owns this WhatsApp connection. Shut it down before starting NEXUS CORE.');
      void shutdown('conflict', 0);
    });
    connection.on('failed', ({ exhausted, permanent } = {}) => {
      if (exhausted) {
        logger.error('Reconnect attempts exhausted. Exiting so the process supervisor can retry later.');
        void shutdown('reconnect-exhausted', 1);
        return;
      }
      if (permanent) {
        logger.error('Permanent WhatsApp failure. The process will stay stopped until the session is repaired.');
        void shutdown('permanent-failure', 0);
      }
    });

    warnOwnerJid(logger, process.env);
    logger.info(`${config.botName} v${config.version} awakened with ${registry.size} commands.`);
    await connection.start();
  } catch (error) {
    lock.release();
    await services?.soundSticker?.dispose();
    try {
      await db?.closeAsync();
    } catch {
      // Best-effort close after a failed start.
    }
    throw error;
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
const current = fileURLToPath(import.meta.url);
if (entry === current) {
  main().catch((error) => {
    process.stderr.write(`[fatal] ${error.stack || error.message}\n`);
    process.exit(1);
  });
}

export { main };
