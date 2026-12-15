/**
 * Detection of a trailing ID3v1 tag, without the parser.
 */

import type { IRandomAccessTokenizer } from 'strtok3';

export const id3v1TagLength = 128;

export async function hasID3v1Header(tokenizer: IRandomAccessTokenizer): Promise<boolean> {
  if (tokenizer.fileInfo.size >= id3v1TagLength) {
    const tag = new Uint8Array(3);
    await tokenizer.peekBuffer(tag, { position: tokenizer.fileInfo.size - id3v1TagLength });
    return isID3v1Header(tag, 0);
  }
  return false;
}

export function isID3v1Header(bytes: Uint8Array, offset: number): boolean {
  return bytes[offset] === 0x54 && bytes[offset + 1] === 0x41 && bytes[offset + 2] === 0x47;
}
