import { CommandError } from './helpers.js';

const USER_AGENT = 'NEXUS-CORE/1.0 (WhatsApp bot; contact via owner)';

function declaredResponseLength(response) {
  const raw = response.headers.get('content-length');
  if (raw == null || !/^\d+$/.test(raw.trim())) return null;
  const length = Number(raw);
  return Number.isSafeInteger(length) ? length : null;
}

function cancelResponseBody(response) {
  try {
    const cancellation = response.body?.cancel();
    cancellation?.catch?.(() => {});
  } catch {
    // The response body may already be locked or closed.
  }
}

async function readResponseBytes(response, maxBytes) {
  const declaredLength = declaredResponseLength(response);
  if (declaredLength !== null && declaredLength > maxBytes) {
    cancelResponseBody(response);
    throw new CommandError('The external service returned an oversized response.');
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new CommandError('The external service returned an oversized response.');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, totalBytes);
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function fetchJson(url, {
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 15000,
  maxBytes = 1_500_000,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': USER_AGENT,
        ...headers,
      },
      body,
      signal: controller.signal,
      redirect: 'follow',
    });

    if (!response.ok) {
      cancelResponseBody(response);
      if (response.status === 429) {
        throw new CommandError('The external service is rate limiting requests. Try again shortly.');
      }
      throw new CommandError(`External service failed with HTTP ${response.status}.`);
    }

    const text = new TextDecoder().decode(await readResponseBytes(response, maxBytes));
    try {
      return JSON.parse(text);
    } catch {
      throw new CommandError('The external service returned an invalid response.');
    }
  } catch (error) {
    if (error instanceof CommandError) throw error;
    if (error?.name === 'AbortError') {
      throw new CommandError('The external service timed out. Try again later.');
    }
    throw new CommandError('The external service could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url, {
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 15000,
  maxBytes = 500_000,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: { 'user-agent': USER_AGENT, ...headers },
      body,
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!response.ok) {
      cancelResponseBody(response);
      throw new CommandError(`External service failed with HTTP ${response.status}.`);
    }
    return new TextDecoder().decode(await readResponseBytes(response, maxBytes));
  } catch (error) {
    if (error instanceof CommandError) throw error;
    if (error?.name === 'AbortError') {
      throw new CommandError('The external service timed out. Try again later.');
    }
    throw new CommandError('The external service could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBuffer(url, {
  method = 'GET',
  headers = {},
  timeoutMs = 15000,
  maxBytes = 8_000_000,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: { 'user-agent': USER_AGENT, ...headers },
      signal: controller.signal,
      redirect: 'follow',
    });

    if (!response.ok) {
      cancelResponseBody(response);
      if (response.status === 429) {
        throw new CommandError('The external service is rate limiting requests. Try again shortly.');
      }
      throw new CommandError(`External service failed with HTTP ${response.status}.`);
    }

    return readResponseBytes(response, maxBytes);
  } catch (error) {
    if (error instanceof CommandError) throw error;
    if (error?.name === 'AbortError') {
      throw new CommandError('The external service timed out. Try again later.');
    }
    throw new CommandError('The external service could not be reached.');
  } finally {
    clearTimeout(timer);
  }
}
