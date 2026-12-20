/**
 * Browser-compatible metadata writing implementation, exported through the package root.
 */

import { updateSourceBuffer } from './core/shared.js';
import { openSource } from './core/source.browser.js';
import type { TagPatch, WriteOptions } from './core/types.js';

export * from './public.js';

/**
 * Update tags in an in-memory audio file, in Node.js and in a browser.
 *
 * Returns a new buffer; the input is not modified.
 * Accepts a Uint8Array or Blob as input.
 */
export async function updateBuffer(
  data: Uint8Array | Blob,
  patch: TagPatch,
  options: WriteOptions = {}
): Promise<Uint8Array> {
  return updateSourceBuffer(data, patch, options, openSource);
}
