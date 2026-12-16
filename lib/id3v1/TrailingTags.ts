import type { IRandomAccessTokenizer } from 'strtok3';
import { TagFooter } from '../apev2/APEv2Token.js';
import { apeTagPreamble } from '../common/MediaFileType.js';
import { getLyricsHeaderLength } from '../lyrics3/Lyrics3.js';
import type { IPrivateOptions } from '../type.js';
import { id3v1TagLength, isID3v1Header } from './ID3v1Header.js';

/**
 * Find the ID3v1, Lyrics3 and APEv2 tags at the end of the file.
 * Sets `options.hasID3v1` and `options.apeHeader`.
 */
export async function scanAppendingHeaders(tokenizer: IRandomAccessTokenizer, options: IPrivateOptions = {}) {
  const size = tokenizer.fileInfo.size;
  options.hasID3v1 = false;
  options.apeHeader = undefined;
  if (size <= TagFooter.len) {
    return;
  }

  // One peek covers an APE footer at EOF as well as the trailers immediately before ID3v1.
  const tail = new Uint8Array(Math.min(size, id3v1TagLength + TagFooter.len));
  const start = size - tail.length;
  await tokenizer.peekBuffer(tail, { position: start });
  const id3Offset = tail.length - id3v1TagLength;
  // The last 128 bytes of a 131-byte APEv2 tag start with the 'TAG' of its header's 'APETAGEX', like an ID3v1 tag.
  const endsInApeFooter = TagFooter.get(tail, tail.length - TagFooter.len).ID === apeTagPreamble;
  options.hasID3v1 = id3Offset >= 0 && isID3v1Header(tail, id3Offset) && !endsInApeFooter;
  const apeEnd = options.hasID3v1 ? size - id3v1TagLength - getLyricsHeaderLength(tail.subarray(0, id3Offset)) : size;
  if (Number.isNaN(apeEnd) || apeEnd <= TagFooter.len) {
    return;
  }

  const position = apeEnd - TagFooter.len;
  let footerBytes = tail;
  let offset = position - start;
  if (offset < 0 || apeEnd > size) {
    // Lyrics3 can move the APE footer outside the initial window.
    footerBytes = new Uint8Array(TagFooter.len);
    await tokenizer.peekBuffer(footerBytes, { position });
    offset = 0;
  }
  const footer = TagFooter.get(footerBytes, offset);
  if (footer.ID === apeTagPreamble) {
    options.apeHeader = { footer, offset: footer.flags.isHeader ? apeEnd : apeEnd - footer.size };
  }
}
