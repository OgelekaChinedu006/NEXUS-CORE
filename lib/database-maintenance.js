import { Worker } from 'node:worker_threads';
import path from 'node:path';

function serializeError(error) {
  return {
    code: error?.code || null,
    message: error instanceof Error ? error.message : String(error),
  };
}

function terminationError() {
  const error = new Error('Maintenance worker termination could not be confirmed before the shutdown deadline.');
  error.code = 'MAINTENANCE_TERMINATION_UNCONFIRMED';
  return error;
}

export class DatabaseMaintenanceRunner {
  constructor(filePath, {
    timeoutMs = 30_000,
    busyTimeoutMs = 5000,
    terminationTimeoutMs = 5000,
    workerFactory = (url, options) => new Worker(url, options),
    onProgress = null,
  } = {}) {
    this.filePath = filePath;
    this.timeoutMs = timeoutMs;
    this.busyTimeoutMs = busyTimeoutMs;
    this.terminationTimeoutMs = terminationTimeoutMs;
    this.workerFactory = workerFactory;
    this.onProgress = onProgress;
    this.current = null;
    this.stopped = false;
  }

  get active() {
    return this.current !== null;
  }

  waitUntilStarted() {
    return this.current?.startedPromise || Promise.resolve(false);
  }

  run(tasks, {
    timeoutMs = this.timeoutMs,
    busyTimeoutMs = this.busyTimeoutMs,
  } = {}) {
    if (this.current) {
      return Promise.resolve({
        ok: false,
        busy: true,
        error: { code: 'MAINTENANCE_BUSY', message: 'A maintenance run is already active.' },
      });
    }
    if (this.stopped) {
      return Promise.resolve({
        ok: false,
        cancelled: true,
        error: { code: 'MAINTENANCE_STOPPED', message: 'Maintenance worker is stopped.' },
      });
    }

    let worker;
    try {
      worker = this.workerFactory(
        new URL('./database-maintenance-worker.js', import.meta.url),
        {
          workerData: {
            filePath: path.resolve(this.filePath),
            tasks,
            busyTimeoutMs,
          },
        },
      );
    } catch (error) {
      return Promise.resolve({ ok: false, error: serializeError(error) });
    }

    let resolveRun;
    const promise = new Promise((resolve) => { resolveRun = resolve; });
    const state = {
      worker,
      promise,
      resolve: resolveRun,
      response: null,
      terminationReason: null,
      terminationError: null,
      terminationPromise: null,
      terminationTimer: null,
      timer: null,
      exitSeen: false,
      resultSettled: false,
      stopPromise: null,
      rejectStop: null,
      startedPromise: null,
      resolveStarted: null,
      started: false,
    };
    state.startedPromise = new Promise((resolve) => {
      state.resolveStarted = resolve;
    });
    state.settleResult = (result) => {
      if (state.resultSettled) return;
      state.resultSettled = true;
      state.resolve(result);
    };
    this.current = state;

    worker.on('message', (message) => {
      if (message?.type === 'ready') {
        if (!state.started) {
          state.started = true;
          state.resolveStarted(true);
          worker.postMessage({ type: 'start-maintenance' });
        }
        return;
      }
      if (message?.type === 'cleanup-progress') {
        try {
          this.onProgress?.(message);
        } finally {
          worker.postMessage({ type: 'continue-cleanup' });
        }
        return;
      }
      if (message?.type === 'cleanup-transaction-active') return;
      if (state.response === null) state.response = message;
    });
    worker.once('error', (error) => {
      void this.terminate(state, { ok: false, error: serializeError(error) }).catch(() => {});
    });
    worker.once('exit', (code) => {
      if (state.exitSeen) return;
      state.exitSeen = true;
      if (!state.started) state.resolveStarted(false);
      clearTimeout(state.timer);
      clearTimeout(state.terminationTimer);
      if (this.current === state) this.current = null;

      let result;
      if (state.terminationReason) {
        result = {
          ...state.terminationReason,
          ...(state.terminationError ? { terminationError: state.terminationError } : {}),
        };
      } else if (code !== 0) {
        result = {
          ok: false,
          error: {
            code: 'MAINTENANCE_WORKER_EXIT_NONZERO',
            message: `Maintenance worker exited with code ${code}.`,
          },
        };
      } else {
        result = state.response || {
          ok: false,
          error: {
            code: 'MAINTENANCE_WORKER_NO_RESULT',
            message: 'Maintenance worker exited without returning a result.',
          },
        };
      }
      state.settleResult(result);
      if (state.stopPromise && state.rejectStop) {
        state.rejectStop = null;
        state.resolveStop({
          stopped: true,
          ...(state.terminationError ? { terminationError: state.terminationError } : {}),
        });
      }
    });
    state.timer = setTimeout(() => {
      void this.terminate(state, {
        ok: false,
        error: {
          code: 'MAINTENANCE_TIMEOUT',
          message: `Maintenance worker exceeded its ${timeoutMs}ms time limit.`,
        },
      }).catch(() => {});
    }, timeoutMs);

    return promise;
  }

  terminate(state, reason) {
    if (state.exitSeen) return Promise.resolve({ stopped: true });
    if (state.terminationPromise) return state.stopPromise;

    state.terminationReason = reason;
    clearTimeout(state.timer);
    state.stopPromise = new Promise((resolve, reject) => {
      state.resolveStop = resolve;
      state.rejectStop = reject;
    });
    state.terminationPromise = state.stopPromise;

    state.terminationTimer = setTimeout(() => {
      if (state.exitSeen) return;
      const error = terminationError();
      state.settleResult({
        ...reason,
        ok: false,
        terminationUnconfirmed: true,
        ...(state.terminationError ? { terminationError: state.terminationError } : {}),
        error: {
          ...reason.error,
          code: error.code,
          message: error.message,
        },
      });
      if (state.rejectStop) {
        const reject = state.rejectStop;
        state.rejectStop = null;
        reject(error);
      }
    }, this.terminationTimeoutMs);

    try {
      Promise.resolve(state.worker.terminate()).catch((error) => {
        state.terminationError = serializeError(error);
      });
    } catch (error) {
      state.terminationError = serializeError(error);
    }

    return state.stopPromise;
  }

  cancelActive() {
    const state = this.current;
    if (!state) return Promise.resolve({ stopped: false });
    return this.terminate(state, {
      ok: false,
      cancelled: true,
      error: { code: 'MAINTENANCE_CANCELLED', message: 'Maintenance cancelled during shutdown.' },
    });
  }

  stop() {
    this.stopped = true;
    return this.cancelActive();
  }
}
