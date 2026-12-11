import type { IGetToken } from 'strtok3';
import { getBitAllignedNumber } from '../common/Util.js';

export interface IFrameHeader {
  frameType: number;
}

/**
 * Frame header of the AMR storage format: P (1 bit), FT, the frame type (4 bits), Q (1 bit), P (2 bits)
 * Ref: RFC 4867, section 5.3: https://www.rfc-editor.org/rfc/rfc4867#section-5.3
 */
export const FrameHeader: IGetToken<IFrameHeader> = {
  len: 1,

  get: (buf: Uint8Array, off: number): IFrameHeader => {
    return {
      frameType: getBitAllignedNumber(buf, off, 1, 4)
    };
  }
};

/**
 * Stored size in bytes of an AMR frame by frame type, including the one-byte frame header.
 * Speech bits from 3GPP TS 26.101, Table 1a, octet-aligned as in RFC 4867, section 5.3.
 * Types 9 to 11 shall not be used in the file format and 12 to 14 are reserved: their size is unknown.
 */
export const amrFrameSizes: readonly (number | undefined)[] = [
  13,
  14,
  16,
  18,
  20,
  21,
  27,
  32,
  6,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  1
];

/**
 * Stored size in bytes of an AMR-WB frame by frame type, including the one-byte frame header.
 * Speech bits from 3GPP TS 26.201, Table 1a; types 10 to 13 are reserved,
 * 14 (SPEECH_LOST) and 15 (NO_DATA) consist of the frame header only.
 */
export const amrWbFrameSizes: readonly (number | undefined)[] = [
  18,
  24,
  33,
  37,
  41,
  47,
  51,
  59,
  61,
  6,
  undefined,
  undefined,
  undefined,
  undefined,
  1,
  1
];
