import { TokenWriter } from 'strtok3';
import { UINT8 } from 'token-types';
import type { IFrameHeader } from '../../id3v2/FrameHeader.js';
import { FrameParser } from '../../id3v2/FrameParser.js';
import { type FrameWarningCollector, ID3v2Parser } from '../../id3v2/ID3v2Parser.js';
import { ID3v2Header, type ID3v2MajorVersion } from '../../id3v2/ID3v2Token.js';
import { ID3v22TagMapper } from '../../id3v2/ID3v22TagMapper.js';
import { ID3v24TagMapper } from '../../id3v2/ID3v24TagMapper.js';
import { AdtsFrameHeader } from '../../mpeg/AdtsFrameHeader.js';
import { UINT32SYNCSAFE } from '../../tokens/id3v2.js';
import type { AnyTagValue } from '../../type.js';
import {
  InvalidFileError,
  InvalidPatchError,
  UnsupportedFeatureError,
  UnsupportedFormatError
} from '../core/errors.js';
import type { ByteSource } from '../core/source.shared.js';
import type { WriteOptions } from '../core/types.js';
import type { InternalPatch } from '../mapping/common.js';
import { applyId3Patch } from '../mapping/id3v2.js';
import { decodeFrameData, decodeText, encodeFrame, type Frame, makeFrames, syncSafe } from './frames.js';

const MAX_TAG_SIZE = 64 * 1024 * 1024;

function ratingBody(data: Uint8Array, unsynchronised: boolean, hasLengthIndicator: boolean): Uint8Array {
  const body = unsynchronised ? ID3v2Parser.removeUnsyncBytes(data) : data;
  return hasLengthIndicator ? body.subarray(4) : body;
}

/**
 * ID3v2.4 identifier of the ID3v2.2 frames which have the same body in both versions.
 * A frame which is not listed here is not carried over.
 */
const ID3V22_FRAME_IDS: Record<string, string> = {
  BUF: 'RBUF',
  CNT: 'PCNT',
  CRA: 'AENC',
  ETC: 'ETCO',
  GEO: 'GEOB',
  MCI: 'MCDI',
  MLL: 'MLLT',
  REV: 'RVRB',
  SLT: 'SYLT',
  STC: 'SYTC',
  TBP: 'TBPM',
  TDY: 'TDLY',
  TFT: 'TFLT',
  TKE: 'TKEY',
  TLE: 'TLEN',
  TMT: 'TMED',
  TOA: 'TOPE',
  TOF: 'TOFN',
  TOL: 'TOLY',
  TP4: 'TPE4',
  TRC: 'TSRC',
  TXX: 'TXXX',
  UFI: 'UFID',
  WAF: 'WOAF',
  WAS: 'WOAS',
  WCM: 'WCOM',
  WPB: 'WPUB',
  WXX: 'WXXX'
};

/**
 * Frames which are not carried over to a replacement tag, although the tag mapper does not map them:
 * the chapter frames, user-defined text, the seek point index, which holds a position in the file,
 * the frames the reader turns into common fields by other means,
 * and the ID3v2.3 frames which ID3v2.4 has no place for.
 */
const NOT_CARRIED = new Set([
  'ASPI',
  'CHAP',
  'CTOC',
  'EQUA',
  'IPLS',
  'RVAD',
  'TDAT',
  'TIME',
  'TIPL',
  'TMCL',
  'TORY',
  'TRDA',
  'TSIZ',
  'TXXX',
  'TYER'
]);

const legacyMapper = new ID3v22TagMapper();
const mapper = new ID3v24TagMapper();
const ignoreWarnings = { addWarning: () => undefined };

/**
 * Whether a frame is left out of the tag which replaces its tag:
 * the reader turns it into a common field, which the patch is then to supply, or the reader fails to decode it.
 * @param data Frame body, which the reader may change
 */
function isNotCarried(frameId: string, data: Uint8Array, major: ID3v2MajorVersion): boolean {
  let warned = false;
  const warnings = {
    addWarning: () => {
      warned = true;
    }
  };
  const value = new FrameParser(major, warnings, 100_000).readData(data, frameId, true);
  const values = [value].flat();
  if (warned && values.length === 0) {
    return true; // The reader gave no value for a frame it reads, where it gives an empty list for a frame it does not read
  }
  const tagMapper = major === 2 ? legacyMapper : mapper;
  return values.some(
    item => tagMapper.mapGenericTag({ id: frameId, value: item as AnyTagValue }, ignoreWarnings) !== null
  );
}

/**
 * Collect from the tag which is replaced what the patch cannot supply:
 * the frames which the reader does not turn into a common field, converted to ID3v2.4,
 * and the POPM bodies, so the common rating patch can reuse the original counter bytes.
 */
function collectReplacedFrames(frames: Frame[], header: Uint8Array, body: Uint8Array, ratings: boolean): void {
  const tag = ID3v2Header.get(header, 0);
  const major = tag.version.major;
  const warnings: FrameWarningCollector = {
    addWarning(message, recovery) {
      // A rating is merged into the frames it is read from: these have to be read reliably
      if (ratings && recovery !== 'plain-frame-length') {
        throw new InvalidFileError(message);
      }
    }
  };
  const collect = ({ frameHeader, frameDataBytes }: { frameHeader: IFrameHeader; frameDataBytes: Uint8Array }) => {
    const flags = frameHeader.flags?.format;
    const encoded = flags?.compression || flags?.encryption || flags?.grouping_identity;
    const plain = () =>
      ratingBody(
        frameDataBytes,
        !!flags?.unsynchronisation || (major === 4 && tag.flags.unsynchronisation),
        !!flags?.data_length_indicator
      );
    if (frameHeader.id === 'POPM' || frameHeader.id === 'POP') {
      if (!ratings) {
        return;
      }
      if (frameDataBytes.length !== frameHeader.length) {
        throw new InvalidFileError('Truncated POPM frame');
      }
      if (encoded) {
        throw new UnsupportedFeatureError('Cannot edit encoded POPM frames');
      }
      frames.push({ id: 'POPM', flags: 0, data: plain() });
      return;
    }
    const id = major === 2 ? ID3V22_FRAME_IDS[frameHeader.id] : frameHeader.id;
    if (
      !id ||
      !/^[A-Z0-9]{4}$/.test(id) ||
      NOT_CARRIED.has(id) ||
      encoded ||
      frameDataBytes.length === 0 ||
      frameDataBytes.length !== frameHeader.length
    ) {
      return;
    }
    // Decoded once: removing the unsynchronisation changes the bytes of the tag in place
    const body = plain();
    if (body.length === 0) {
      return; // Only a data length indicator: an ID3v2.4 frame holds at least one byte
    }
    if (id === 'WXXX' && body[0] > 3) {
      return; // A description in no known text encoding cannot be matched to a key of a native patch
    }
    const data = Uint8Array.from(body);
    try {
      // The reader gets the bytes of the tag, as it may change what it decodes
      if (isNotCarried(frameHeader.id, body, major)) {
        return;
      }
    } catch {
      // Not a frame to keep: the reader rejects it
      return;
    }
    frames.push({ id, flags: 0, data });
  };
  try {
    for (const frame of ID3v2Parser.frames(body, tag, warnings, 100_000)) {
      collect(frame);
    }
  } catch (error) {
    // A tag which cannot be read to its end is replaced all the same, with what was read from it
    if (ratings) {
      throw error;
    }
  }
}

/** Validate the first audio header without interpreting or rewriting the payload. */
function validateAudioHeader(audio: Uint8Array, audioLength: number): 'mp3' | 'aac' {
  if (audio.length >= 2 && audio[0] === 255 && (audio[1] & 0xf6) === 0xf0) {
    if (audio.length < 7) {
      throw new InvalidFileError('Truncated ADTS header');
    }
    const header = new AdtsFrameHeader(audio);
    if (header.samplingRate === null) {
      throw new InvalidFileError('Invalid ADTS sampling-frequency index');
    }
    const frameLength = header.frameLength | (audio[4] << 3) | (audio[5] >> 5);
    if (frameLength <= header.headerLength) {
      throw new InvalidFileError('Invalid ADTS frame length');
    }
    if (frameLength > audioLength) {
      throw new InvalidFileError('ADTS frame exceeds file size');
    }
    return 'aac';
  }
  if (
    audio.length < 4 ||
    audio[0] !== 255 ||
    (audio[1] & 0xe0) !== 0xe0 ||
    (audio[1] & 0x18) === 0x08 ||
    (audio[1] & 0x06) === 0 ||
    (audio[2] & 0xf0) === 0xf0 ||
    (audio[2] & 0x0c) === 0x0c
  ) {
    throw new UnsupportedFormatError('ID3 tag is not followed by MPEG audio or ADTS AAC');
  }
  return 'mp3';
}

export async function buildId3Update(
  source: ByteSource,
  patch: InternalPatch,
  options: WriteOptions,
  embedded = false
) {
  let audioOffset = 0;
  let oldLength = 0;
  const frames: Frame[] = [];
  let audioEnd = source.size;
  if (!embedded && options.replaceId3 && source.size >= 128) {
    const tail = await source.read(source.size - 128, 3);
    if (tail[0] === 84 && tail[1] === 65 && tail[2] === 71) {
      audioEnd -= 128;
    }
  }
  const header = await source.read(0, Math.min(10, source.size));
  if (header[0] === 73 && header[1] === 68 && header[2] === 51) {
    if (header.length < 10) {
      throw new InvalidFileError('Truncated ID3 header');
    }
    if (options.replaceId3) {
      if (![2, 3, 4].includes(header[3])) {
        throw new UnsupportedFeatureError('Unsupported ID3 version');
      }
      const allowedFlags = header[3] === 2 ? 0xc0 : header[3] === 3 ? 0xe0 : 0xf0;
      if (header[4] === 255 || (header[5] & ~allowedFlags) !== 0) {
        throw new InvalidFileError('Invalid ID3 header');
      }
      const length = syncSafe(header, 6);
      if (length > MAX_TAG_SIZE) {
        throw new InvalidFileError('ID3 tag exceeds 64 MiB');
      }
      const hasFooter = header[3] === 4 && (header[5] & 0x10) !== 0;
      audioOffset = 10 + length + (hasFooter ? 10 : 0);
      if (audioOffset > audioEnd) {
        throw new InvalidFileError('ID3 tag exceeds file size');
      }
      if (hasFooter) {
        const footer = await source.read(audioOffset - 10, 10);
        if (
          footer[0] !== 51 ||
          footer[1] !== 68 ||
          footer[2] !== 73 ||
          !footer.subarray(3).every((value, index) => value === header[index + 3])
        ) {
          throw new InvalidFileError('Invalid ID3 footer');
        }
      }
      collectReplacedFrames(frames, header, await source.read(10, length), !!patch.rating?.length);
    } else {
      if (header[3] !== 4) {
        throw new UnsupportedFeatureError('Only ID3v2.4 tags are writable');
      }
      if (header[4] !== 0 || (header[5] & ~0x20) !== 0) {
        throw new UnsupportedFeatureError('ID3 tag flags, extended headers and footers are not supported');
      }
      oldLength = syncSafe(header, 6);
      if (oldLength > MAX_TAG_SIZE) {
        throw new InvalidFileError('ID3 tag exceeds 64 MiB');
      }
      audioOffset = 10 + oldLength;
      if (audioOffset > source.size) {
        throw new InvalidFileError('ID3 tag exceeds file size');
      }
      const data = await source.read(10, oldLength);
      let offset = 0;
      while (offset < data.length) {
        if (data[offset] === 0) {
          if (data.subarray(offset).some(byte => byte !== 0)) {
            throw new InvalidFileError('Nonzero ID3 padding');
          }
          break;
        }
        if (offset + 10 > data.length) {
          throw new InvalidFileError('Truncated ID3 frame header');
        }
        const id = String.fromCharCode(...data.subarray(offset, offset + 4));
        if (!/^[A-Z0-9]{4}$/.test(id)) {
          throw new InvalidFileError('Invalid ID3 frame ID');
        }
        const size = syncSafe(data, offset + 4);
        if (size === 0) {
          throw new InvalidFileError('Empty ID3 frame');
        }
        const flags = (data[offset + 8] << 8) | data[offset + 9];
        if ((flags & ~0x704f) !== 0) {
          throw new InvalidFileError('Reserved ID3 frame flags');
        }
        if (offset + 10 + size > data.length) {
          throw new InvalidFileError('ID3 frame exceeds tag size');
        }
        const frame: Frame = { id, flags, data: data.slice(offset + 10, offset + 10 + size) };
        if (id === 'POPM' && patch.rating?.length && !(flags & 0x4c)) {
          frame.data = ratingBody(frame.data, !!(flags & 2), !!(flags & 1));
          frame.flags &= ~3;
        }
        frames.push(frame);
        offset += 10 + size;
        if (frames.length > 100_000) {
          throw new InvalidFileError('Too many ID3 frames');
        }
      }
    }
  }
  const format: 'mp3' | 'aac' | 'wav' = embedded
    ? 'wav'
    : validateAudioHeader(await source.read(audioOffset, Math.min(7, audioEnd - audioOffset)), audioEnd - audioOffset);
  // A patch replaces one key at a time: decode the description of a frame once, not for each key
  const descriptions = new WeakMap<Uint8Array, string | undefined>();
  const descriptionOf = (frame: Frame): string | undefined => {
    if (!descriptions.has(frame.data)) {
      descriptions.set(frame.data, decodeText(decodeFrameData(frame)).split('\0')[0]?.toLowerCase());
    }
    return descriptions.get(frame.data);
  };
  const replace = (key: string, value: unknown) => {
    const [id, ...parts] = key.split(':');
    const description = parts.length === 0 ? undefined : parts.join(':').toLowerCase();
    const matches = (frame: Frame) =>
      frame.id === id && (description === undefined || descriptionOf(frame) === description);
    const index = frames.findIndex(matches);
    if (index < 0) {
      frames.push(...makeFrames(key, value));
      return;
    }
    const retained = frames.filter(frame => !matches(frame));
    retained.splice(Math.min(index, retained.length), 0, ...makeFrames(key, value));
    frames.splice(0, frames.length, ...retained);
  };
  applyId3Patch(frames, patch, replace);
  for (const [key, value] of Object.entries(patch.native ?? {})) {
    replace(key, value);
  }

  const encoded = frames.map(encodeFrame);
  const length = encoded.reduce((sum, frame) => sum + frame.length, 0);
  const padding = options.padding ?? 0;
  if (!Number.isSafeInteger(padding) || padding < 0) {
    throw new InvalidPatchError('padding must be a non-negative integer');
  }
  const bodyLength = padding === 0 ? length : Math.max(oldLength, length + padding);
  if (bodyLength > MAX_TAG_SIZE) {
    throw new InvalidPatchError('ID3 tag exceeds 64 MiB');
  }
  const writer = new TokenWriter(bodyLength + 10);
  writer.writeBuffer(Uint8Array.of(73, 68, 51, 4, 0));
  writer.writeToken(UINT8, 0);
  writer.writeToken(UINT32SYNCSAFE, bodyLength);
  for (const frame of encoded) {
    writer.writeBuffer(frame);
  }
  writer.writeZeros(bodyLength - length);
  return {
    format,
    metadata: writer.toUint8Array(),
    audioOffset,
    audioLength: audioEnd - audioOffset,
    paddingBytes: bodyLength - length
  };
}
