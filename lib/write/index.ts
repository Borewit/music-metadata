/**
 * Node.js metadata writing implementation, exported through the package root.
 */

import { updateSourceBuffer } from './core/shared.js';
import { openSource } from './core/source.js';
import { isUint8Array } from './core/source.shared.js';
import type { TagPatch, WriteOptions, WriteResult } from './core/types.js';
import { writeFileTags } from './file.js';

export * from './public.js';

/**
 * Update tags in an audio file.
 *
 * The file is read with random access, the metadata section is rebuilt, and
 * the audio payload is copied in chunks. By default the result is written to a
 * temporary file and atomically renamed into place.
 */
export async function updateFile(filePath: string, patch: TagPatch, options: WriteOptions = {}): Promise<WriteResult> {
  return writeFileTags(filePath, patch, options);
}

/**
 * Update tags in an in-memory audio file.
 *
 * Returns a new buffer; the input is not modified.
 */
export async function updateBuffer(data: Uint8Array, patch: TagPatch, options: WriteOptions = {}): Promise<Uint8Array> {
  return updateSourceBuffer(data, patch, options, async input => {
    // A string would be opened as the path of a file
    if (!isUint8Array(input)) {
      throw new TypeError('data must be a Uint8Array');
    }
    return openSource(input);
  });
}
