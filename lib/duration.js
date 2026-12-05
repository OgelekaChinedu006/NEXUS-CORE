import { CommandError } from './helpers.js';

export const SILENCE_MAX_DURATION_SECONDS = 365 * 24 * 60 * 60;
export const DURATION_ERROR =
  'Duration must be a positive whole number followed by s, m, or h (maximum 365 days).';

const DURATION_UNITS = Object.freeze({ s: 1, m: 60, h: 60 * 60 });

export function parseDuration(
  value,
  {
    maxSeconds = SILENCE_MAX_DURATION_SECONDS,
    errorMessage = DURATION_ERROR,
  } = {},
) {
  const match = String(value || '').match(/^(\d+)([smh])$/i);
  if (!match) throw new CommandError(errorMessage);

  const amount = Number(match[1]);
  const multiplier = DURATION_UNITS[match[2].toLowerCase()];
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > maxSeconds) {
    throw new CommandError(errorMessage);
  }
  return seconds;
}
