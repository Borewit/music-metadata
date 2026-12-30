/**
 * Browser-compatible metadata writing implementation, exported through the package root.
 */

import { fromBlob, type IRandomAccessTokenizer } from 'strtok3';
import { WriteError } from './core/errors.js';
import { planChunks } from './core/plan.js';
import { assertPatch, buildUpdate, updateSourceBuffer } from './core/shared.js';
import { isBlob, openSource } from './core/source.browser.js';
import { TokenizerSource } from './core/source.shared.js';
import type { PlanOptions, TagPatch, UpdatePlan, WriteOptions } from './core/types.js';
import { normalizeCommonPatch } from './mapping/common.js';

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

/**
 * Update tags in a Blob or File, in Node.js and in a browser, without keeping the audio in memory.
 *
 * Returns a new Blob of the same type, which refers to the input for the unchanged parts:
 * keep the original file unchanged until the result is saved elsewhere.
 */
export async function updateBlob(blob: Blob, patch: TagPatch, options: PlanOptions = {}): Promise<Blob> {
  // An object which only resembles a Blob would end up as text in the result, such as '[object Object]'
  if (!isBlob(blob) || new Blob([blob.slice(0, 0)]).size !== 0) {
    throw new TypeError('blob must be a Blob');
  }
  const tokenizer = fromBlob(blob);
  try {
    const { parts, size } = await planUpdate(tokenizer, patch, options);
    const updated = new Blob(
      parts.map(part =>
        'data' in part ? (part.data as Uint8Array<ArrayBuffer>) : blob.slice(part.offset, part.offset + part.length)
      ),
      { type: blob.type }
    );
    // Bun (1.4) leaves out a part of a Blob which refers to a file
    if (updated.size !== size) {
      throw new WriteError('The runtime does not retain the parts of this Blob, use updateBuffer instead');
    }
    return updated;
  } finally {
    await tokenizer.close();
  }
}

/**
 * Plan a tag update without writing it, in Node.js and in a browser: the application saves the file itself.
 *
 * The tokenizer stays open, at the same position.
 * Keep the original unchanged until the plan is carried out.
 */
export async function planUpdate(
  tokenizer: IRandomAccessTokenizer,
  patch: TagPatch,
  options: PlanOptions = {}
): Promise<UpdatePlan> {
  assertPatch(patch);
  const normalized = normalizeCommonPatch(patch);
  if (!tokenizer.supportsRandomAccess() || !Number.isSafeInteger(tokenizer.fileInfo.size)) {
    throw new TypeError('tokenizer must support random access, and know the size of the file');
  }
  const { position } = tokenizer;
  const source = new TokenizerSource(tokenizer);
  try {
    const { format, paddingBytes, chunks } = await buildUpdate(source, normalized, options);
    return { format, paddingBytes, ...(await planChunks(source, chunks)) };
  } finally {
    tokenizer.setPosition(position);
  }
}
