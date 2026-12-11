// Peppering of the browser's unpeppered hashes (features.hashes). The browser sends SHA-256 hex;
// the API stores only HMAC-SHA-256(CODE_PEPPER, thatHex). The pepper never leaves the server, so a
// stored value can't be recomputed (or matched against a guessed workflow) without it.
import { hmacSha256Hex } from '../../src/lib/scanner/sha256';

const HEX64 = /^[0-9a-f]{64}$/;

/** HMAC of a browser-side hash with the server pepper; null for null or anything that is not 64 hex characters. */
export function pepperHash(pepper: string, browserHash: string | null): string | null {
  if (!pepper) throw new Error('CODE_PEPPER is not set');
  if (typeof browserHash !== 'string' || !HEX64.test(browserHash)) return null;
  return hmacSha256Hex(pepper, browserHash);
}
