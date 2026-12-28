import { textDecode } from '@borewit/text-codec';
import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';
import { isMultiByteUtf8, stripNulls } from '../common/Util.js';

export interface IBroadcastAudioExtensionChunk {
  description: string;
  originator: string;
  originatorReference: string;
  originationDate: string;
  originationTime: string;
  timeReferenceLow: number;
  timeReferenceHigh: number;
  version: number;
  umid?: Uint8Array;
  /** BWF v2 integer units: hundredths of LUFS, LU, or dBTP; absent when unset/invalid. */
  loudnessValue?: number;
  loudnessRange?: number;
  maxTruePeakLevel?: number;
  maxMomentaryLoudness?: number;
  maxShortTermLoudness?: number;
}

/**
 * Broadcast Audio Extension Chunk
 * Ref: https://tech.ebu.ch/docs/tech/tech3285.pdf
 */
export class BroadcastAudioExtensionChunk implements IGetToken<IBroadcastAudioExtensionChunk> {
  /** Size of the fields which every version holds */
  public static readonly minLength = 348;

  public readonly len: number;

  /** Whether `get` read a text field as UTF-8 */
  public hasUtf8 = false;

  /** @param length Size of the chunk, at least `minLength` */
  public constructor(length: number) {
    // Reserved bytes and CodingHistory are skipped by the RIFF reader.
    this.len = Math.min(length, 422);
  }

  public get(uint8array: Uint8Array, off: number): IBroadcastAudioExtensionChunk {
    const version = Token.UINT16_LE.get(uint8array, off + 346);
    const result: IBroadcastAudioExtensionChunk = {
      description: this.readText(uint8array, off, 256),
      originator: this.readText(uint8array, off + 256, 32),
      originatorReference: this.readText(uint8array, off + 288, 32),
      originationDate: this.readText(uint8array, off + 320, 10),
      originationTime: this.readText(uint8array, off + 330, 8),
      timeReferenceLow: Token.UINT32_LE.get(uint8array, off + 338),
      timeReferenceHigh: Token.UINT32_LE.get(uint8array, off + 342),
      version
    };
    // Accept short historical headers, but never borrow fields from the next chunk.
    if (version >= 1 && this.len >= 412) {
      result.umid = new Token.Uint8ArrayType(64).get(uint8array, off + 348);
    }
    if (version >= 2 && this.len >= 422) {
      const fields = [
        'loudnessValue',
        'loudnessRange',
        'maxTruePeakLevel',
        'maxMomentaryLoudness',
        'maxShortTermLoudness'
      ] as const;
      for (const [index, field] of fields.entries()) {
        const value = Token.INT16_LE.get(uint8array, off + 412 + index * 2);
        // EBU Tech 3285 v2: ignore 0x7fff and all values outside the defined ranges.
        if (value >= (field === 'loudnessRange' ? 0 : -9999) && value <= 9999) {
          result[field] = value;
        }
      }
    }
    return result;
  }

  /** Read a text field: it should be ASCII, but applications such as FFmpeg write UTF-8 */
  private readText(uint8array: Uint8Array, offset: number, length: number): string {
    const field = uint8array.subarray(offset, offset + length);
    const isUtf8 = isMultiByteUtf8(field);
    this.hasUtf8 ||= isUtf8;
    return stripNulls(textDecode(field, isUtf8 ? 'utf-8' : 'ascii')).trim();
  }
}
