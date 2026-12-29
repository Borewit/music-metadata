import { EndOfStreamError, type IRandomAccessTokenizer } from 'strtok3';
import * as Token from 'token-types';
import { getFrameHeaderLength, readFrameHeader } from './FrameHeader.js';
import type { IID3v2header } from './ID3v2Token.js';

/** Covers from this size are skipped: skipping a smaller one is not worth an extra request */
const minSkipSize = 64 * 1024;
const readAheadSize = 4096;

/**
 * Read the body of a tag without its large covers, of which the bytes are left zero.
 * All other bytes, and the offsets of the frames, are as in the file.
 *
 * The covers are read after all if the frames do not lead to the padding or the end of the tag, or exceed `maxFrames`.
 * Otherwise, the size of each frame is certain: `Id3v24FrameLengthResolver` prefers a synchsafe size which does so.
 */
export async function readBodyWithoutCovers(
  tokenizer: IRandomAccessTokenizer,
  header: IID3v2header,
  maxFrames: number
) {
  const { major } = header.version;
  const start = tokenizer.position;
  const data = new Uint8Array(header.size);
  const skipped: { offset: number; end: number }[] = [];
  let loaded = 0;

  const read = async (offset: number, end: number) => {
    if ((await tokenizer.readBuffer(data.subarray(offset, end), { position: start + offset })) !== end - offset) {
      throw new EndOfStreamError();
    }
  };
  const load = async (end: number) => {
    if (end > loaded) {
      const readEnd = Math.min(Math.max(end, loaded + readAheadSize), data.length);
      await read(loaded, readEnd);
      loaded = readEnd;
    }
  };

  const headerLength = getFrameHeaderLength(major);
  let valid = true;
  const warnings = {
    addWarning: () => {
      valid = false;
    }
  };
  let offset = 0;
  let frameCount = 0;
  while (offset < data.length) {
    await load(Math.min(offset + headerLength, data.length));
    if (data[offset] === 0) {
      await load(data.length);
      valid = data.subarray(offset).every(byte => byte === 0);
      break;
    }
    if (offset + headerLength > data.length || ++frameCount > maxFrames) {
      valid = false;
      break;
    }
    const frameHeader = data.subarray(offset, offset + headerLength);
    const { id, length } = readFrameHeader(frameHeader, major, warnings);
    // An ID3v2.4 size which is not synchsafe is a plain integer
    const plain = major === 4 && frameHeader.subarray(4, 8).some(byte => byte & 0x80);
    offset += headerLength;
    const end = offset + (plain ? Token.UINT32_BE.get(frameHeader, 4) : length);
    if (!valid || end > data.length) {
      valid = false;
      break;
    }
    if ((id === 'APIC' || id === 'PIC') && end - loaded >= minSkipSize) {
      skipped.push({ offset: loaded, end });
      loaded = end;
    }
    offset = end;
  }

  await load(data.length);
  if (!valid) {
    for (const range of skipped) {
      await read(range.offset, range.end);
    }
  }
  tokenizer.setPosition(start + data.length);
  return data;
}
