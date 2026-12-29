/**
 * Browser-compatible metadata writing implementation, exported through the package root.
 */

import type { IRandomAccessTokenizer } from 'strtok3';
import { planChunks } from './core/plan.js';
import { assertPatch, buildUpdate, updateSourceBuffer } from './core/shared.js';
import { openSource } from './core/source.browser.js';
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
