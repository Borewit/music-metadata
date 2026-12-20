/**
 * Node.js metadata writing implementation, exported through the package root.
 */

import type { TagPatch, WriteOptions, WriteResult } from './core/types.js';
import { writeFileTags } from './file.js';

// The same in Node.js and in a browser: a Uint8Array or a Blob
export { updateBuffer } from './browser.js';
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
