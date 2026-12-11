import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBuffer, fetchJson, fetchText } from '../lib/http.js';

function installFetch(t, responseOrFactory) {
  t.mock.method(globalThis, 'fetch', async (...args) => (
    typeof responseOrFactory === 'function'
      ? responseOrFactory(...args)
      : responseOrFactory
  ));
}

function chunksResponse(chunks, { headers = {}, status = 200, cancel = () => {} } = {}) {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(Buffer.from(chunks[index]));
      index += 1;
    },
    cancel,
  }, { highWaterMark: 0 });
  return new Response(body, { status, headers });
}

test('HTTP helpers preserve small text, JSON and buffer responses', async (t) => {
  installFetch(t, new Response('hello'));
  assert.equal(await fetchText('https://example.test/text'), 'hello');

  installFetch(t, new Response('{"ok":true}', {
    headers: { 'content-type': 'application/json' },
  }));
  assert.deepEqual(await fetchJson('https://example.test/json'), { ok: true });

  const payload = Buffer.from([0, 1, 2, 255]);
  installFetch(t, new Response(payload));
  assert.deepEqual(await fetchBuffer('https://example.test/binary'), payload);
});

test('HTTP helpers enforce exact byte boundaries and declared lengths', async (t) => {
  installFetch(t, chunksResponse(['abcd']));
  assert.equal(await fetchText('https://example.test/exact', { maxBytes: 4 }), 'abcd');

  installFetch(t, chunksResponse(['abcd'], {
    headers: { 'content-length': '4' },
  }));
  assert.deepEqual(
    await fetchBuffer('https://example.test/exact-buffer', { maxBytes: 4 }),
    Buffer.from('abcd'),
  );

  let cancelled = false;
  installFetch(t, chunksResponse(['body'], {
    headers: { 'content-length': '5' },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(
    fetchText('https://example.test/declared-large', { maxBytes: 4 }),
    /oversized response/,
  );
  await Promise.resolve();
  assert.equal(cancelled, true);
});

test('HTTP streaming rejects oversized chunked bodies and cancels their readers', async (t) => {
  let cancelled = false;
  installFetch(t, chunksResponse(['123', '456'], {
    cancel() { cancelled = true; },
  }));
  await assert.rejects(
    fetchJson('https://example.test/chunked', { maxBytes: 5 }),
    /oversized response/,
  );
  await Promise.resolve();
  assert.equal(cancelled, true);
});

test('HTTP streaming rejects a dishonest small Content-Length', async (t) => {
  installFetch(t, chunksResponse(['123456'], {
    headers: { 'content-length': '1' },
  }));
  await assert.rejects(
    fetchBuffer('https://example.test/dishonest-length', { maxBytes: 5 }),
    /oversized response/,
  );
});

test('HTTP streaming ignores malformed lengths and still applies the running limit', async (t) => {
  installFetch(t, chunksResponse(['123456'], {
    headers: { 'content-length': 'not-a-number' },
  }));
  await assert.rejects(
    fetchText('https://example.test/malformed-length', { maxBytes: 5 }),
    /oversized response/,
  );
});

test('HTTP streaming maps interrupted reads and request timeouts to existing errors', async (t) => {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new Error('connection reset'));
    },
  });
  installFetch(t, new Response(body));
  await assert.rejects(
    fetchText('https://example.test/interrupted'),
    /could not be reached/,
  );

  installFetch(t, (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  }));
  await assert.rejects(
    fetchText('https://example.test/timeout', { timeoutMs: 5 }),
    /timed out/,
  );
});
