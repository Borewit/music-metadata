import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';

/**
 * 6.2 Identification Header
 * Ref: https://theora.org/doc/Theora.pdf: 6.2 Identification Header Decode
 */
export interface IIdentificationHeader {
  // Signature: 0x80 + 'theora'
  id: string;
  // The major version number
  vmaj: number;
  // The minor version number
  vmin: number;
  // The version revision number.
  vrev: number;
  // The width of the frame in macro blocks
  vmbw: number;
  // The height of the frame in macro blocks
  vmbh: number;
  // The width of the picture region, in pixels
  picw: number;
  // The height of the picture region, in pixels
  pich: number;
  frn: number;
  frd: number;
  // The pixel aspect ratio, as numerator and denominator; 0 when not specified
  aspn: number;
  aspd: number;
  // The nominal bitrate of the stream, in bits per second.
  nombr: number;
  // The quality hint.
  nqual: number;
  keyframeGranuleShift: number;
}

/**
 * 6.2 Identification Header
 * Ref: https://theora.org/doc/Theora.pdf: 6.2 Identification Header Decode
 */
export const IdentificationHeader: IGetToken<IIdentificationHeader> = {
  len: 42,

  get: (buf: Uint8Array, off): IIdentificationHeader => {
    return {
      id: new Token.StringType(7, 'ascii').get(buf, off),
      vmaj: Token.UINT8.get(buf, off + 7),
      vmin: Token.UINT8.get(buf, off + 8),
      vrev: Token.UINT8.get(buf, off + 9),
      vmbw: Token.UINT16_BE.get(buf, off + 10),
      vmbh: Token.UINT16_BE.get(buf, off + 12),
      picw: Token.UINT24_BE.get(buf, off + 14),
      pich: Token.UINT24_BE.get(buf, off + 17),
      frn: Token.UINT32_BE.get(buf, off + 22),
      frd: Token.UINT32_BE.get(buf, off + 26),
      aspn: Token.UINT24_BE.get(buf, off + 30),
      aspd: Token.UINT24_BE.get(buf, off + 33),
      nombr: Token.UINT24_BE.get(buf, off + 37),
      nqual: Token.UINT16_BE.get(buf, off + 40) >> 10,
      keyframeGranuleShift: (Token.UINT16_BE.get(buf, off + 40) >> 5) & 0x1f
    };
  }
};
