import { type SupportedEncoding, textDecode } from '@borewit/text-codec';
import type { IGetToken } from 'strtok3';
import * as Token from 'token-types';
import type { IChunkHeader } from '../iff/index.js';

export type { IChunkHeader } from '../iff/index.js';

/**
 * Common RIFF chunk header
 */
export const Header: IGetToken<IChunkHeader> = {
  len: 8,

  get: (buf: Uint8Array, off): IChunkHeader => {
    return {
      // Group-ID
      chunkID: new Token.StringType(4, 'latin1').get(buf, off),
      // Size
      chunkSize: Token.UINT32_LE.get(buf, off + 4)
    };
  }
};

/**
 * Token to parse RIFF-INFO tag value
 */
export class ListInfoTagValue implements IGetToken<string> {
  public len: number;

  private tagHeader: IChunkHeader;

  public constructor(
    tagHeader: IChunkHeader,
    private readonly encoding: SupportedEncoding = 'latin1'
  ) {
    this.tagHeader = tagHeader;
    this.len = tagHeader.chunkSize;
    this.len += this.len & 1; // if it is an odd length, round up to even
  }

  public get(buf: Uint8Array, off: number): string {
    return textDecode(buf.subarray(off, off + this.tagHeader.chunkSize), this.encoding).split('\0', 1)[0];
  }
}
