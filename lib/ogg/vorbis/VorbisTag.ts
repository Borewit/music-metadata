import { createDebug } from 'obug';
import type { INativeMetadataCollector } from '../../common/MetadataCollector.js';
import type { IOptions } from '../../type.js';
import { type IVorbisPicture, VorbisPictureToken } from './Vorbis.js';

const debug = createDebug('music-metadata:parser:ogg:vorbis1');

/**
 * Add a Vorbis comment, read from Ogg or FLAC.
 * A base64 picture is decoded, or skipped with a warning if it is malformed.
 */
export async function addVorbisTag(
  metadata: INativeMetadataCollector,
  options: IOptions,
  id: string,
  value: string | IVorbisPicture
): Promise<void> {
  if (id === 'METADATA_BLOCK_PICTURE' && typeof value === 'string') {
    if (options.skipCovers) {
      debug('Ignore picture');
      return;
    }
    try {
      value = VorbisPictureToken.fromBase64(value);
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'InvalidCharacterError') {
        metadata.addWarning('Invalid base64 in METADATA_BLOCK_PICTURE; picture skipped');
        return;
      }
      if (error instanceof RangeError) {
        metadata.addWarning(`Malformed METADATA_BLOCK_PICTURE; picture skipped: ${error.message}`);
        return;
      }
      throw error;
    }
    debug('Push picture: id=%s, format=%s', id, value.format);
  } else {
    debug('Push tag: id=%s, value=%s', id, value);
  }

  await metadata.addTag('vorbis', id, value);
}
