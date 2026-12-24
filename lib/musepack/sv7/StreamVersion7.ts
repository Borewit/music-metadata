import { textDecode } from '@borewit/text-codec';
import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';
import * as util from '../../common/Util.js';

/**
 * MusePack stream version 7 format specification
 * http://trac.musepack.net/musepack/wiki/SV7Specification
 */

export interface IHeader {
  // word 0
  signature: string;
  streamMinorVersion: number;
  streamMajorVersion: number;
  // word 1
  frameCount: number;
  // word 2
  intensityStereo: boolean;
  midSideStereo: boolean;
  maxBand: number;
  profile: number;
  link: number;
  sampleFrequency: number;
  maxLevel: number;
  // word 3
  titleGain: number;
  titlePeak: number;
  // word 4
  albumGain: number;
  albumPeak: number;
  // word 5
  trueGapless: boolean;
  lastFrameLength: number;
}

/**
 * BASIC STRUCTURE
 */
export const Header: IGetToken<IHeader> = {
  len: 6 * 4,

  get: (buf, off) => {
    const header = {
      // word 0
      signature: textDecode(buf.subarray(off, off + 3), 'latin1'),
      // versionIndex number * 1000 (3.81 = 3810) (remember that 4-byte alignment causes this to take 4-bytes)
      streamMinorVersion: util.getBitAllignedNumber(buf, off + 3, 0, 4),
      streamMajorVersion: util.getBitAllignedNumber(buf, off + 3, 4, 4),
      // word 1
      frameCount: Token.UINT32_LE.get(buf, off + 4),
      // word 2: stored in little-endian order, its most significant byte is the last one
      maxLevel: Token.UINT16_LE.get(buf, off + 8),
      profile: util.getBitAllignedNumber(buf, off + 10, 0, 4),
      link: util.getBitAllignedNumber(buf, off + 10, 4, 2),
      sampleFrequency: [44100, 48000, 37800, 32000][util.getBitAllignedNumber(buf, off + 10, 6, 2)],
      intensityStereo: util.isBitSet(buf, off + 11, 0),
      midSideStereo: util.isBitSet(buf, off + 11, 1),
      maxBand: util.getBitAllignedNumber(buf, off + 11, 2, 6),
      // word 3
      titlePeak: Token.UINT16_LE.get(buf, off + 12),
      titleGain: Token.UINT16_LE.get(buf, off + 14),
      // word 4
      albumPeak: Token.UINT16_LE.get(buf, off + 16),
      albumGain: Token.UINT16_LE.get(buf, off + 18),
      // word
      lastFrameLength: (Token.UINT32_LE.get(buf, off + 20) >>> 20) & 0x7ff,
      trueGapless: util.isBitSet(buf, off + 23, 0)
    };

    header.lastFrameLength = header.trueGapless ? (Token.UINT32_LE.get(buf, 20) >>> 20) & 0x7ff : 0;

    return header;
  }
};
