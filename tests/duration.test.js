import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DURATION_ERROR,
  parseDuration,
  SILENCE_MAX_DURATION_SECONDS,
} from '../lib/duration.js';
import { CommandError } from '../lib/helpers.js';

test('duration utility accepts seconds, minutes and hours', () => {
  assert.equal(parseDuration('20s'), 20);
  assert.equal(parseDuration('30m'), 30 * 60);
  assert.equal(parseDuration('2h'), 2 * 60 * 60);
});

test('duration utility preserves the silence 365-day maximum and validation', () => {
  assert.equal(parseDuration(`${365 * 24}h`), SILENCE_MAX_DURATION_SECONDS);
  for (const value of ['0s', '-1m', '1d', '1.5h', '999999999999999999999999h', `${365 * 24 + 1}h`, '']) {
    assert.throws(() => parseDuration(value), (error) => (
      error instanceof CommandError
      && error.message === DURATION_ERROR
    ));
  }
});
