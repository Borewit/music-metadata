import { commonTagsKeys, type GenericTagId } from '../../common/GenericTagTypes.js';
import { type InternalPatch, normalizeCommonPatch } from '../mapping/common.js';
import { decodeAscii } from './bytes.js';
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
 * A builder is loaded when its format is first written, so a bundle can leave the other formats out of its initial code.
 * @param inflateLimit Number of bytes to which the compressed ID3v2 frames could decompress when the file was read.
 *   Not one of the options, as these are given by the caller
 * @param changed The fields of the patch which differ from what was read, if the patch holds all fields of a model
 */
export async function buildUpdate(
  source: ByteSource,
  patch: InternalPatch,
  options: WriteOptions,
  inflateLimit?: number,
  changed?: InternalPatch
): Promise<WriteUpdate> {
  const format = await detectFormat(source);
  assertSupported(format);
  if (patch.chapters !== undefined && !['mp4', 'mp3', 'aac', 'id3', 'wav', 'flac', 'ogg'].includes(format)) {
    throw new UnsupportedFeatureError('Chapter writing is only supported for MP4, ID3v2 and Vorbis comments');
  }
  if (patch.customTags !== undefined && !['mp3', 'aac', 'id3', 'wav'].includes(format)) {
    throw new UnsupportedFeatureError('Custom tag writing is only supported for ID3v2');
  }
  if (patch.urls !== undefined && !['mp3', 'aac', 'id3', 'wav'].includes(format)) {
    throw new UnsupportedFeatureError('URL writing is only supported for ID3v2');
  }
  if (options.mp4ChapterFormat !== undefined) {
    if (!['nero', 'quicktime'].includes(options.mp4ChapterFormat)) {
      throw new InvalidPatchError('mp4ChapterFormat must be nero or quicktime');
    }
    if (format !== 'mp4') {
      throw new UnsupportedFeatureError('mp4ChapterFormat is only supported for MP4');
    }
  }
  switch (format) {
    case 'ape':
    case 'wv':
    case 'mpc': {
      const { buildApeUpdate } = await import('../apev2/apev2.js');
      return { format, ...(await buildApeUpdate(source, patch, options, format)) };
    }
    case 'asf': {
      const { buildAsfUpdate } = await import('../asf/asf.js');
      return { format, ...(await buildAsfUpdate(source, patch, options)), stageToFile: true };
    }
    case 'wav': {
      const { buildWavUpdate } = await import('../wav/wav.js');
      return { format, ...(await buildWavUpdate(source, patch, options)) };
    }
    case 'mp4': {
      const { buildMp4Update } = await import('../mp4/mp4.js');
      return { format, ...(await buildMp4Update(source, patch, options, changed)), stageToFile: true };
    }
    case 'ogg': {
      const { buildOggUpdate } = await import('../ogg/ogg.js');
      return { format, ...(await buildOggUpdate(source, patch, options)), stageToFile: true };
    }
  }
  if (format === 'flac' && options.replaceId3) {
    throw new UnsupportedFeatureError('replaceId3 is only supported for MP3, ADTS AAC and WAV');
  }
  const shadowed = format === 'flac' ? undefined : await buildShadowedUpdate(source, patch);
  const update =
    format === 'flac'
      ? {
          ...(await (await import('../flac/flac.js')).buildFlacUpdate(source, patch, options)),
          format: 'flac' as const
        }
      : await (await import('../id3v2/id3v2.js')).buildId3Update(
          source,
          shadowed?.patch ?? patch,
          options,
          undefined,
          inflateLimit
        );
  const end = update.audioOffset + update.audioLength;
  return {
    format: update.format,
    chunks:
      shadowed && shadowed.start >= update.audioOffset && shadowed.end <= end
        ? [
            update.metadata,
            { source, offset: update.audioOffset, length: shadowed.start - update.audioOffset },
            shadowed.metadata,
            { source, offset: shadowed.end, length: end - shadowed.end }
          ]
        : [update.metadata, { source, offset: update.audioOffset, length: update.audioLength }],
    paddingBytes: update.paddingBytes
  };
}

/** A trailing APEv2 tag of an MPEG or ADTS AAC file overrides the ID3v2 tag which is written: see `buildShadowedApeUpdate`. */
async function buildShadowedUpdate(source: ByteSource, patch: InternalPatch) {
  // The footer ends the file, or precedes an ID3v1 tag: load the APEv2 writer only when there is one.
  const tailLength = Math.min(source.size, 160);
  if (!decodeAscii(await source.read(source.size - tailLength, tailLength)).includes('APETAGEX')) {
    return;
  }
  return (await import('../apev2/apev2.js')).buildShadowedApeUpdate(source, patch);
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

/** The fields of a patch other than the common tags */
const patchOnlyFields = ['disk', 'movementIndex', 'native', 'track'] as const satisfies readonly Exclude<
  keyof TagPatch,
  GenericTagId
>[];
true satisfies Exclude<keyof TagPatch, GenericTagId> extends (typeof patchOnlyFields)[number] ? true : never;
const patchFields: ReadonlySet<string> = new Set([...commonTagsKeys, ...patchOnlyFields]);

export function assertPatch(patch: TagPatch): void {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new InvalidPatchError('patch must be an object');
  }
  // A misspelled field would otherwise be ignored without notice
  const unknown = Object.keys(patch).filter(field => !patchFields.has(field));
  if (unknown.length > 0) {
    throw new InvalidPatchError(`Unknown patch field: ${unknown.join(', ')}`);
  }
}

export function assertSupported(format: ContainerFormat): asserts format is Exclude<ContainerFormat, 'unknown'> {
  if (format === 'unknown') {
    throw new UnsupportedFormatError(
      'Unsupported audio format; supported formats are FLAC, Ogg (Vorbis, Opus, Speex, FLAC), WAV, WMA/ASF, MP4, MP3, ADTS AAC (ID3v2.4), Monkey’s Audio, WavPack and Musepack (APEv2)'
    );
  }
}
