import type { AudioCodec } from '../type.js';

interface IPcmLayout {
  float?: boolean;
  bigEndian?: boolean;
  /** Samples of 8 bits are unsigned */
  unsigned?: boolean;
}

/**
 * Codec of uncompressed audio, undefined for a number of bits which is not in use.
 * @param bitsPerSample Samples are stored in whole bytes: 20 bits take 24
 */
export function getPcmCodec(bitsPerSample: number | undefined, layout: IPcmLayout = {}): AudioCodec | undefined {
  const size = Math.ceil((bitsPerSample ?? 0) / 8) * 8;
  const order = layout.bigEndian ? 'be' : 'le';
  if (layout.float) {
    return size === 32 || size === 64 ? `pcm_f${size}${order}` : undefined;
  }
  if (size === 8) {
    return layout.unsigned ? 'pcm_u8' : 'pcm_s8';
  }
  return size === 16 || size === 24 || size === 32 || size === 64 ? `pcm_s${size}${order}` : undefined;
}

/** Profile of AAC by MPEG-4 Audio Object Type (ISO/IEC 14496-3, table 1.17), named as FFmpeg does */
const aacProfiles: ReadonlyMap<number, string> = new Map([
  [1, 'Main'],
  [2, 'LC'],
  [3, 'SSR'],
  [4, 'LTP'],
  [5, 'HE-AAC'],
  [23, 'LD'],
  [29, 'HE-AACv2'],
  [39, 'ELD'],
  [42, 'xHE-AAC']
]);

export function getAacProfile(objectType: number): string | undefined {
  return aacProfiles.get(objectType);
}
