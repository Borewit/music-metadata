import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';
import { getPcmCodec } from '../common/Codec.js';
import type { IChunkHeader } from '../iff/index.js';
import { makeUnexpectedFileContentError } from '../ParseError.js';
import type { AudioCodec } from '../type.js';

export class WaveContentError extends makeUnexpectedFileContentError('Wave') {}

export interface IWaveFormatInfo {
  /** Text of the deprecated `format.codec` */
  name: string;
  /** Not set for uncompressed audio, of which the codec depends on the number of bits */
  codec?: AudioCodec;
  /** Uncompressed or lossless */
  lossless: boolean;
}

/**
 * Audio formats by WAVE format tag, which is also used in ASF, AVI and QuickTime files
 * Ref: https://msdn.microsoft.com/en-us/library/windows/desktop/dd317599(v=vs.85).aspx
 */
export const waveFormats: Readonly<Record<number, IWaveFormatInfo | undefined>> = {
  0x0001: { name: 'PCM', lossless: true },
  0x0002: { name: 'ADPCM', codec: 'adpcm_ms', lossless: false },
  0x0003: { name: 'IEEE_FLOAT', lossless: true },
  0x0006: { name: 'ALAW', codec: 'pcm_alaw', lossless: false },
  0x0007: { name: 'MULAW', codec: 'pcm_mulaw', lossless: false },
  0x0009: { name: 'DRM', lossless: false },
  0x000a: { name: 'WMA_VOICE', codec: 'wmavoice', lossless: false },
  0x0011: { name: 'DVI_ADPCM', codec: 'adpcm_ima_wav', lossless: false },
  0x0031: { name: 'GSM610', codec: 'gsm_ms', lossless: false },
  0x0050: { name: 'MPEG', codec: 'mp2', lossless: false },
  0x0055: { name: 'MPEGLAYER3', codec: 'mp3', lossless: false },
  0x0092: { name: 'DOLBY_AC3_SPDIF', codec: 'ac3', lossless: false },
  0x00ff: { name: 'RAW_AAC1', codec: 'aac', lossless: false },
  0x0160: { name: 'WMA_V1', codec: 'wmav1', lossless: false },
  0x0161: { name: 'WMA_V2', codec: 'wmav2', lossless: false }, // Windows Media Audio 2, 7, 8 and 9
  0x0162: { name: 'WMA_PRO', codec: 'wmapro', lossless: false },
  0x0163: { name: 'WMA_LOSSLESS', codec: 'wmalossless', lossless: true },
  0x0240: { name: 'RAW_SPORT', lossless: false },
  0x0241: { name: 'ESST_AC3', lossless: false },
  0x1600: { name: 'MPEG_ADTS_AAC', codec: 'aac', lossless: false },
  0x1602: { name: 'MPEG_LOAS', codec: 'aac_latm', lossless: false },
  0x2000: { name: 'DVM', codec: 'ac3', lossless: false },
  0x2001: { name: 'DTS2', codec: 'dts', lossless: false },
  0xf1ac: { name: 'FLAC', codec: 'flac', lossless: true }
};

const formatTagPcm = 0x0001;

/** The actual format is identified by the SubFormat GUID */
const formatTagExtensible = 0xfffe;

/**
 * "fmt"  sub-chunk describes the sound data's format
 * Ref: http://soundfile.sapp.org/doc/WaveFormat
 */
export interface IWaveFormat {
  /**
   * Effective format tag. For WAVE_FORMAT_EXTENSIBLE this is the tag from SubFormat.
   */
  wFormatTag: number;
  /**
   * Mono = 1, Stereo = 2, etc.
   */
  nChannels: number;
  /**
   * 8000, 44100, etc.
   */
  nSamplesPerSec: number;
  nAvgBytesPerSec: number;
  nBlockAlign: number;
  wBitsPerSample: number;
  /**
   * Valid bits per sample from WAVEFORMATEXTENSIBLE, when present.
   */
  wValidBitsPerSample?: number;
}

/**
 * Common suffix of the KSDATAFORMAT_SUBTYPE_* GUIDs used by WAVE_FORMAT_EXTENSIBLE.
 * The first four bytes contain the WAVE format tag.
 */
const WaveFormatExtensibleSubFormatSuffix = new Uint8Array([
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71
]);

function hasStandardSubFormatGuid(buf: Uint8Array, off: number): boolean {
  for (let i = 0; i < WaveFormatExtensibleSubFormatSuffix.length; i++) {
    if (buf[off + i] !== WaveFormatExtensibleSubFormatSuffix[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Uncompressed or lossless WAVE formats.
 */
const formatTagFloat = 0x0003;

/** WAVE format tag as codec identifier, such as '0x0055' */
export function getWaveCodecId(wFormatTag: number): string {
  return `0x${wFormatTag.toString(16).padStart(4, '0')}`;
}

/** Codec by WAVE format tag, undefined if the tag is not known */
export function getWaveCodec(wFormatTag: number, bitsPerSample: number | undefined): AudioCodec | undefined {
  if (wFormatTag === formatTagPcm || wFormatTag === formatTagFloat) {
    return getPcmCodec(bitsPerSample, { float: wFormatTag === formatTagFloat, unsigned: true });
  }
  return waveFormats[wFormatTag]?.codec;
}

export function isLosslessWaveFormat(wFormatTag: number): boolean {
  return waveFormats[wFormatTag]?.lossless ?? false;
}

/**
 * PCM in a WAVEFORMATEXTENSIBLE container may use fewer valid bits than the
 * container size, for example 20-bit samples stored in 24-bit words.
 */
export function getBitsPerSample(format: IWaveFormat): number {
  if (
    format.wFormatTag === formatTagPcm &&
    format.wValidBitsPerSample !== undefined &&
    format.wValidBitsPerSample > 0 &&
    format.wValidBitsPerSample <= format.wBitsPerSample
  ) {
    return format.wValidBitsPerSample;
  }
  return format.wBitsPerSample;
}

/**
 * format chunk; chunk-id is "fmt "
 * http://soundfile.sapp.org/doc/WaveFormat/
 */
export class Format implements IGetToken<IWaveFormat> {
  public len: number;

  public constructor(header: IChunkHeader) {
    if (header.chunkSize < 16) {
      throw new WaveContentError('Invalid chunk size');
    }
    this.len = header.chunkSize;
  }

  public get(buf: Uint8Array, off: number): IWaveFormat {
    let wFormatTag = Token.UINT16_LE.get(buf, off);
    let wValidBitsPerSample: number | undefined;
    if (wFormatTag === formatTagExtensible && this.len >= 40 && off + 40 <= buf.length) {
      const cbSize = Token.UINT16_LE.get(buf, off + 16);
      if (cbSize >= 22) {
        wValidBitsPerSample = Token.UINT16_LE.get(buf, off + 18);
        if (hasStandardSubFormatGuid(buf, off + 26)) {
          wFormatTag = Token.UINT16_LE.get(buf, off + 24);
        }
      }
    }

    return {
      wFormatTag,
      nChannels: Token.UINT16_LE.get(buf, off + 2),
      nSamplesPerSec: Token.UINT32_LE.get(buf, off + 4),
      nAvgBytesPerSec: Token.UINT32_LE.get(buf, off + 8),
      nBlockAlign: Token.UINT16_LE.get(buf, off + 12),
      wBitsPerSample: Token.UINT16_LE.get(buf, off + 14),
      wValidBitsPerSample
    };
  }
}

export interface IFactChunk {
  dwSampleLength: number;
}

/**
 * Fact chunk; chunk-id is "fact"
 * http://www-mmsp.ece.mcgill.ca/Documents/AudioFormats/WAVE/WAVE.html
 * http://www.recordingblogs.com/wiki/fact-chunk-of-a-wave-file
 */
export class FactChunk implements IGetToken<IFactChunk> {
  public len: number;

  public constructor(header: IChunkHeader) {
    if (header.chunkSize < 4) {
      throw new WaveContentError('Invalid fact chunk size.');
    }
    this.len = header.chunkSize;
  }

  public get(buf: Uint8Array, off: number): IFactChunk {
    return {
      dwSampleLength: Token.UINT32_LE.get(buf, off)
    };
  }
}

/** In RF64 and BW64, a 32-bit size which refers to the `ds64` chunk */
export const size64 = 0xffffffff;

export interface IDataSize64Chunk {
  riffSize: number;
  sampleCount: number;
  /** Size by chunk-id, of the data chunk and the chunks in the table */
  chunkSizes: Map<string, number>;
}

/**
 * The 64-bit sizes of RF64 and BW64; chunk-id is "ds64"
 * https://tech.ebu.ch/docs/tech/tech3306.pdf
 */
export class DataSize64Chunk implements IGetToken<IDataSize64Chunk> {
  public len: number;

  public constructor(header: IChunkHeader) {
    if (header.chunkSize < 24) {
      throw new WaveContentError('Invalid ds64 chunk size.');
    }
    this.len = header.chunkSize;
  }

  public get(buf: Uint8Array, off: number): IDataSize64Chunk {
    const readSize = (offset: number) => Number(Token.UINT64_LE.get(buf, off + offset));
    const chunkSizes = new Map<string, number>();
    const entries = this.len < 28 ? 0 : Math.min(Token.UINT32_LE.get(buf, off + 24), Math.floor((this.len - 28) / 12));
    for (let offset = 28; offset < 28 + entries * 12; offset += 12) {
      chunkSizes.set(new Token.StringType(4, 'latin1').get(buf, off + offset), readSize(offset + 4));
    }
    chunkSizes.set('data', readSize(8));
    return { riffSize: readSize(0), sampleCount: readSize(16), chunkSizes };
  }
}
