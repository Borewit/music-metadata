import { buildApeUpdate } from '../apev2/apev2.js';
import { buildAsfUpdate } from '../asf/asf.js';
import { buildFlacUpdate } from '../flac/flac.js';
import { type InternalPatch, normalizeCommonPatch } from '../mapping/common.js';
import { buildMp4Update } from '../mp4/mp4.js';
import { buildOggUpdate } from '../ogg/ogg.js';
import { type WriteChunk, writeBuffer } from './chunks.js';
import { type ContainerFormat, detectFormat } from './detect.js';
import { InvalidPatchError, UnsupportedFeatureError, UnsupportedFormatError } from './errors.js';
import type { ByteSource } from './source.shared.js';

import type { TagPatch, WriteOptions, WriteResult } from './types.js';

export interface WriteUpdate {
  format: WriteResult['format'];
  chunks: WriteChunk[];
  paddingBytes: number;
  /** Stage on disk even for non-atomic file updates. */
  stageToFile?: boolean;
}

/**
 * Prepare one ordered chunk plan for file and buffer writers on both platforms.
 * Container builders retain responsibility for layout, validation and metadata.
 */
export async function buildUpdate(
  source: ByteSource,
  patch: InternalPatch,
  options: WriteOptions
): Promise<WriteUpdate> {
  const format = await detectFormat(source);
  assertSupported(format);
  if (patch.chapters !== undefined && format !== 'mp4') {
    throw new UnsupportedFeatureError('Chapter writing is only supported for MP4');
  }
  switch (format) {
    case 'ape':
    case 'wv':
    case 'mpc':
      return { format, ...(await buildApeUpdate(source, patch, options, format)) };
    case 'asf':
      return { format, ...(await buildAsfUpdate(source, patch, options)), stageToFile: true };
    case 'wav': {
      const { buildWavUpdate } = await import('../wav/wav.js');
      return { format, ...(await buildWavUpdate(source, patch, options)) };
    }
    case 'mp4':
      return { format, ...(await buildMp4Update(source, patch, options)), stageToFile: true };
    case 'ogg':
      return { format, ...(await buildOggUpdate(source, patch, options)), stageToFile: true };
  }
  if (format === 'flac' && options.replaceId3) {
    throw new UnsupportedFeatureError('replaceId3 is only supported for MP3, ADTS AAC and WAV');
  }
  const update =
    format === 'flac'
      ? { ...(await buildFlacUpdate(source, patch, options)), format: 'flac' as const }
      : await (await import('../id3v2/id3v2.js')).buildId3Update(source, patch, options);
  return {
    format: update.format,
    chunks: [update.metadata, { source, offset: update.audioOffset, length: update.audioLength }],
    paddingBytes: update.paddingBytes
  };
}

/**
 * Update tags of in-memory audio, for the buffer entry points of both platforms.
 * The patch is validated before the input is opened, and the source is closed in any case.
 *
 * @param data - Input in memory
 * @param patch - Tags to change
 * @param options - Write options
 * @param open - Validates the input and opens it as a random-access source
 * @returns A new buffer; the input is not modified
 */
export async function updateSourceBuffer<T>(
  data: T,
  patch: TagPatch,
  options: WriteOptions,
  open: (data: T) => Promise<ByteSource>
): Promise<Uint8Array> {
  assertPatch(patch);
  const normalized = normalizeCommonPatch(patch);
  const source = await open(data);
  try {
    const update = await buildUpdate(source, normalized, options);
    return await writeBuffer(update.chunks);
  } finally {
    await source.close();
  }
}

export function assertPatch(patch: TagPatch): void {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new InvalidPatchError('patch must be an object');
  }
}

export function assertSupported(format: ContainerFormat): asserts format is Exclude<ContainerFormat, 'unknown'> {
  if (format === 'unknown') {
    throw new UnsupportedFormatError(
      'Unsupported audio format; supported formats are FLAC, Ogg Vorbis/Opus, WAV, WMA/ASF, MP4, MP3, ADTS AAC (ID3v2.4), Monkey’s Audio, WavPack and Musepack (APEv2)'
    );
  }
}
