import { fromBlob, fromBuffer } from 'strtok3';
import { type ByteSource, isUint8Array, TokenizerSource } from './source.shared.js';

export type { ByteSource } from './source.shared.js';

/**
 * Realm-independent Blob check: `instanceof Blob` fails for Blobs from other
 * browser realms (e.g. iframes), so also accept an object exposing the `size`
 * and `slice` of a Blob.
 */
export function isBlob(input: unknown): input is Blob {
  if (typeof input !== 'object' || input === null) {
    return false;
  }
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return true;
  }
  const candidate = input as { size?: unknown; slice?: unknown };
  return typeof candidate.size === 'number' && typeof candidate.slice === 'function';
}

/**
 * Open a random-access source from a Blob or an in-memory buffer.
 */
export async function openSource(input: Blob | Uint8Array): Promise<ByteSource> {
  if (isUint8Array(input)) {
    return new TokenizerSource(fromBuffer(input));
  }
  if (isBlob(input)) {
    return new TokenizerSource(fromBlob(input));
  }
  throw new TypeError('data must be a Uint8Array or a Blob');
}
