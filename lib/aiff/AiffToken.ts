import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';
import { getPcmCodec } from '../common/Codec.js';
import { FourCcToken } from '../common/FourCC.js';
import type * as iff from '../iff/index.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import type { AudioCodec } from '../type.js';

export const compressionTypes = {
  ima4: 'IMA4 ADPCM',
  NONE: 'not compressed	PCM	Apple Computer',
  sowt: 'PCM (byte swapped)',
  fl32: '32-bit floating point IEEE 32-bit float',
  fl64: '64-bit floating point IEEE 64-bit float	Apple Computer',
  alaw: 'ALaw 2:1	8-bit ITU-T G.711 A-law',
  ulaw: 'µLaw 2:1	8-bit ITU-T G.711 µ-law	Apple Computer',
  ULAW: 'CCITT G.711 u-law 8-bit ITU-T G.711 µ-law',
  ALAW: 'CCITT G.711 A-law 8-bit ITU-T G.711 A-law',
  FL32: 'Float 32	IEEE 32-bit float '
};

export type CompressionTypeCode = keyof typeof compressionTypes;

/** AIFF-C compression types which store the samples uncompressed. */
export const uncompressedTypes: ReadonlySet<string> = new Set([
  'NONE', // PCM, big-endian
  'twos', // PCM, big-endian
  'sowt', // PCM, little-endian
  'raw ', // PCM, offset binary
  'in24', // 24-bit PCM
  'in32', // 32-bit PCM
  'fl32', // 32-bit floating point
  'FL32',
  'fl64', // 64-bit floating point
  'FL64'
]);

const compressedCodecs: ReadonlyMap<string, AudioCodec> = new Map([
  ['alaw', 'pcm_alaw'],
  ['ALAW', 'pcm_alaw'],
  ['ulaw', 'pcm_mulaw'],
  ['ULAW', 'pcm_mulaw'],
  ['ima4', 'adpcm_ima_qt'],
  ['MAC3', 'mace3'],
  ['MAC6', 'mace6'],
  ['agsm', 'gsm'],
  ['Qclp', 'qcelp']
]);

/** Codec by compression type: the compression name is free text */
export function getCodec({ compressionType = 'NONE', sampleSize }: ICommon): AudioCodec | undefined {
  if (!uncompressedTypes.has(compressionType)) {
    return compressedCodecs.get(compressionType);
  }
  const float = /^fl(32|64)$/i.exec(compressionType);
  return getPcmCodec(float ? Number(float[1]) : sampleSize, {
    float: !!float,
    bigEndian: (compressionType as string) !== 'sowt',
    unsigned: (compressionType as string) === 'raw '
  });
}

export class AiffContentError extends makeUnexpectedFileContentError('AIFF') {}

/** The fixed fields preceding sound samples and optional alignment bytes in SSND. */
export const SoundDataHeader: IGetToken<{ offset: number; blockSize: number }> = {
  len: 8,
  get: (buf, off) => ({
    offset: Token.UINT32_BE.get(buf, off),
    blockSize: Token.UINT32_BE.get(buf, off + 4)
  })
};

/**
 * The Common Chunk.
 * Describes fundamental parameters of the waveform data such as sample rate, bit resolution, and how many channels of
 * digital audio are stored in the FORM AIFF.
 */
export interface ICommon {
  numChannels: number;
  numSampleFrames: number;
  sampleSize: number;
  sampleRate: number;
  compressionType?: CompressionTypeCode;
  compressionName?: string;
}

export class Common implements IGetToken<ICommon> {
  public len: number;

  private isAifc: boolean;

  public constructor(header: iff.IChunkHeader, isAifc: boolean) {
    this.isAifc = isAifc;
    const minimumChunkSize = isAifc ? 22 : 18;
    if (header.chunkSize < minimumChunkSize) {
      throw new AiffContentError(`COMMON CHUNK size should always be at least ${minimumChunkSize}`);
    }
    this.len = header.chunkSize;
  }

  public get(buf: Uint8Array, off: number): ICommon {
    const res: ICommon = {
      numChannels: Token.UINT16_BE.get(buf, off),
      numSampleFrames: Token.UINT32_BE.get(buf, off + 2),
      sampleSize: Token.UINT16_BE.get(buf, off + 6),
      sampleRate: Token.Float80_BE.get(buf, off + 8)
    };

    if (this.isAifc) {
      res.compressionType = FourCcToken.get(buf, off + 18) as CompressionTypeCode;
      if (this.len > 22) {
        const strLen = Token.UINT8.get(buf, off + 22);
        if (strLen > 0) {
          const padding = (strLen + 1) % 2;
          if (23 + strLen + padding === this.len) {
            res.compressionName = new Token.StringType(strLen, 'latin1').get(buf, off + 23);
          } else {
            throw new AiffContentError('Illegal pstring length');
          }
        } else {
          res.compressionName = undefined;
        }
      }
    } else {
      res.compressionName = 'PCM';
    }

    return res;
  }
}
