import { textDecode } from '@borewit/text-codec';
import { TokenWriter } from 'strtok3';
import { UINT8, UINT32_BE } from 'token-types';
import { type InflateBudget, inflate } from '../../common/Inflate.js';
import { apeTagPreamble } from '../../common/MediaFileType.js';
import { isID3v1Header } from '../../id3v1/ID3v1Header.js';
import { mergeChainedTags } from '../../id3v2/ChainedTags.js';
import type { IFrameHeader } from '../../id3v2/FrameHeader.js';
import { FrameParser } from '../../id3v2/FrameParser.js';
import { type FrameWarningCollector, ID3v2Parser } from '../../id3v2/ID3v2Parser.js';
import { ID3v2Header, type ID3v2MajorVersion } from '../../id3v2/ID3v2Token.js';
import { id3v22FrameIds } from '../../id3v2/ID3v22FrameIds.js';
import { ID3v22TagMapper } from '../../id3v2/ID3v22TagMapper.js';
import { ID3v24TagMapper } from '../../id3v2/ID3v24TagMapper.js';
import { AdtsFrameHeader } from '../../mpeg/AdtsFrameHeader.js';
import { MpegFrameHeader } from '../../mpeg/MpegFrameHeader.js';
import { UINT32SYNCSAFE } from '../../tokens/id3v2.js';
import type { AnyTagValue } from '../../type.js';
import { decodeAscii } from '../core/bytes.js';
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
import {
  decodeFrameData,
  decodeText,
  encodeFrame,
  type Frame,
  fromV23Flags,
  type Id3Version,
  makeFrames,
  syncSafe,
  toV23Body
} from './frames.js';

const MAX_TAG_SIZE = 64 * 1024 * 1024;
/** How far behind the ID3 tag the first audio frame, or behind zero bytes a further tag, may start. */
const MAX_AUDIO_SEARCH = 1024 * 1024;
// Without a tag nothing else tells the file is audio: search no further than file-type does, and require more frames
const MAX_UNTAGGED_SEARCH = 4096;
const UNTAGGED_FRAMES = 3;

interface FoundAudio {
  format: 'mp3' | 'aac';
  /** Offset of the first frame */
  offset: number;
}
const SEARCH_BLOCK = 64 * 1024;
/** A chapter offset which is not given */
const NO_FILE_OFFSET = 0xffffffff;

function ratingBody(data: Uint8Array, unsynchronised: boolean, hasLengthIndicator: boolean): Uint8Array {
  const body = unsynchronised ? ID3v2Parser.removeUnsyncBytes(data) : data;
  return hasLengthIndicator ? body.subarray(4) : body;
}

/**
 * Frames which are not carried over to a replacement tag, although the tag mapper does not map them:
 * the chapter frames, user-defined text, the frames the reader turns into common fields by other means,
 * and the ID3v2.3 frames which ID3v2.4 has no place for.
 */
const NOT_CARRIED = new Set([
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

/** The size of the ID3v2.4 extended header at the start of a tag body, which includes its size field */
function extendedHeaderSize(body: Uint8Array): number {
  const size = body.length >= 4 ? syncSafe(body, 0) : 0;
  if (size < 6 || size > body.length) {
    throw new InvalidFileError('Invalid ID3 extended header size');
  }
  return size;
}

/** The size of the ID3v2.3 extended header at the start of a tag body: its size field does not count itself */
function v23ExtendedHeaderSize(body: Uint8Array): number {
  const size = body.length >= 4 ? UINT32_BE.get(body, 0) + 4 : 0;
  if ((size !== 10 && size !== 14) || size > body.length) {
    throw new InvalidFileError('Invalid ID3 extended header size');
  }
  return size;
}

/** Check that the footer of an ID3v2.4 tag repeats its header */
async function checkFooter(source: ByteSource, offset: number, header: Uint8Array): Promise<void> {
  const footer = await source.read(offset, 10);
  if (
    footer[0] !== 51 ||
    footer[1] !== 68 ||
    footer[2] !== 73 ||
    !footer.subarray(3).every((value, index) => value === header[index + 3])
  ) {
    throw new InvalidFileError('Invalid ID3 footer');
  }
}

/**
 * Collect from the tag which is replaced what the patch cannot supply:
 * the frames which the reader does not turn into a common field, converted to the version which is written,
 * and the POPM bodies, so the common rating patch can reuse the original counter bytes.
 */
function collectReplacedFrames(
  frames: Frame[],
  header: Uint8Array,
  body: Uint8Array,
  ratings: boolean,
  version: Id3Version,
  lyrics: Frame[],
  chapters: Frame[]
): void {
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
    const id = major === 2 ? id3v22FrameIds[frameHeader.id] : frameHeader.id;
    if (id === 'CHAP' && !encoded && frameDataBytes.length === frameHeader.length) {
      // Not carried, as the patch supplies the chapters: kept for the byte offsets, which it does not hold.
      // Copied, as removing the unsynchronisation changes the bytes in place
      chapters.push({ id, flags: 0, data: Uint8Array.from(plain()) });
      return;
    }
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
    if (id === 'USLT') {
      // Not carried, as the patch supplies the lyrics: kept to write a stored LRC text as it is
      lyrics.push({ id, flags: 0, data: Uint8Array.from(body) });
    }
    if (id === 'WXXX' && body[0] > 3) {
      return; // A description in no known text encoding cannot be matched to a key of a native patch
    }
    let data: Uint8Array | undefined = Uint8Array.from(body);
    try {
      // The reader gets the bytes of the tag, as it may change what it decodes
      if (isNotCarried(frameHeader.id, body, major)) {
        return;
      }
      if (version === 3 && major === 4) {
        data = toV23Body(id, data);
      }
    } catch {
      // Not a frame to keep: the reader rejects it
      return;
    }
    if (data) {
      frames.push({ id, flags: 0, data });
    }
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

/** Body of a frame as the reader decodes it, undefined if the reader skips the frame */
async function readFrameBody(
  { flags, data }: Frame,
  version: Id3Version,
  budget: InflateBudget
): Promise<Uint8Array | undefined> {
  if (flags & 4) {
    return; // Encrypted
  }
  const unsynchronised = flags & 2 ? ID3v2Parser.removeUnsyncBytes(Uint8Array.from(data)) : data;
  // In ID3v2.3 the length precedes each compressed body, without a flag of its own
  const hasLength = flags & (version === 3 ? 8 : 1);
  const body = unsynchronised.subarray((flags & 0x40 ? 1 : 0) + (hasLength ? 4 : 0));
  // The reader may change what it decodes
  return flags & 8 ? inflate(body, budget) : Uint8Array.from(body);
}

/**
 * Merge the frames of successive tags of the same version, as the parser does
 * @param inflateLimit Number of bytes to which the frames could decompress when these were read
 */
async function mergeChainedFrames(
  tags: Frame[][],
  version: Id3Version,
  separator?: string,
  inflateLimit = 0
): Promise<Frame[]> {
  if (tags.length === 1) {
    return tags[0];
  }
  let warned = false;
  const warnings = {
    addWarning: () => {
      warned = true;
    }
  };
  const parser = new FrameParser(version, warnings, 100_000, separator);
  const decode = async (frame: Frame, budget: InflateBudget) => {
    const { id } = frame;
    let value: AnyTagValue | null | undefined;
    warned = false;
    try {
      const body = await readFrameBody(frame, version, budget);
      value = body && (parser.readData(body, id, true) as AnyTagValue | null);
    } catch {
      // The reader skips the frame
    }
    const empty = Array.isArray(value) && value.length === 0;
    const skipped = value === undefined || value === null || (empty && warned);
    // Without a warning, the reader gives an empty list for a frame it does not know
    const unknown = empty && !id.startsWith('T');
    return { id, value: skipped || unknown ? undefined : (value as AnyTagValue), skipped, frame };
  };
  const decoded: Awaited<ReturnType<typeof decode>>[][] = [];
  // The decompressed frames of all tags share the limit, as in the reader
  // Beyond it a frame is not recognized as one which replaces another, and both are kept
  const budget: InflateBudget = { left: Math.max(inflateLimit, MAX_TAG_SIZE) };
  for (const frames of tags) {
    const tag: Awaited<ReturnType<typeof decode>>[] = [];
    for (const frame of frames) {
      tag.push(await decode(frame, budget));
    }
    decoded.push(tag);
  }
  return mergeChainedTags(decoded).map(({ frame }) => frame);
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
  if (!isMpegHeader(audio)) {
    throw new UnsupportedFormatError('ID3 tag is not followed by MPEG audio or ADTS AAC');
  }
  return 'mp3';
}

function isMpegHeader(header: Uint8Array): boolean {
  return (
    header.length >= 4 &&
    header[0] === 255 &&
    (header[1] & 0xe0) === 0xe0 &&
    (header[1] & 0x18) !== 0x08 &&
    (header[1] & 0x06) !== 0 &&
    (header[2] & 0xf0) !== 0xf0 &&
    (header[2] & 0x0c) !== 0x0c
  );
}

/** The frame a header describes: its length, and the bits of the second and third byte it shares with the next frame. */
function describeFrame(
  header: Uint8Array
): { format: 'mp3' | 'aac'; length: number; shared: [number, number] } | undefined {
  if (header.length >= 7 && header[0] === 255 && (header[1] & 0xf6) === 0xf0 && (header[2] & 0x3c) < 0x34) {
    const length = ((header[3] & 3) << 11) | (header[4] << 3) | (header[5] >> 5);
    return length > (header[1] & 1 ? 7 : 9) ? { format: 'aac', length, shared: [0xff, 0xfc] } : undefined;
  }
  // A free-format frame does not tell its length
  if (!isMpegHeader(header) || (header[2] & 0xf0) === 0) {
    return;
  }
  return { format: 'mp3', length: new MpegFrameHeader(header).frameSize, shared: [0xfe, 0x0c] };
}

/** The format of the frame `header` describes at `offset`, when `count - 1` more frames of that stream follow it. */
async function frameChain(
  source: ByteSource,
  header: Uint8Array,
  offset: number,
  end: number,
  count: number
): Promise<'mp3' | 'aac' | undefined> {
  const first = describeFrame(header);
  if (!first) {
    return;
  }
  for (let n = 1, at = offset, frame = first; n < count; n++) {
    at += frame.length;
    if (at + 4 > end) {
      return;
    }
    const following = await source.read(at, Math.min(7, end - at));
    const next = describeFrame(following);
    if (
      next?.format !== first.format ||
      ((following[1] ^ header[1]) & first.shared[0]) !== 0 ||
      ((following[2] ^ header[2]) & first.shared[1]) !== 0
    ) {
      return;
    }
    frame = next;
  }
  return first.format;
}

/**
 * Find the audio behind bytes which are not audio, as the parser does.
 * A sync word can occur in such bytes: a frame counts when the next `frames - 1` frames follow it.
 */
async function searchAudio(
  source: ByteSource,
  start: number,
  end: number,
  window = MAX_AUDIO_SEARCH,
  frames = 2
): Promise<FoundAudio | undefined> {
  const limit = Math.min(end, start + window + 1);
  for (let base = start; base < limit; base += SEARCH_BLOCK) {
    const block = await source.read(base, Math.min(SEARCH_BLOCK + 6, end - base));
    const stop = Math.min(SEARCH_BLOCK, limit - base);
    for (let index = block.indexOf(255); index >= 0 && index < stop; index = block.indexOf(255, index + 1)) {
      const format = await frameChain(source, block.subarray(index, index + 7), base + index, end, frames);
      if (format) {
        return { format, offset: base + index };
      }
    }
  }
}

/** MPEG or ADTS AAC audio of a file without an ID3v2 tag, behind bytes which are not audio. */
export async function findUntaggedAudio(source: ByteSource): Promise<'mp3' | 'aac' | undefined> {
  return (await searchAudio(source, 0, source.size, MAX_UNTAGGED_SEARCH, UNTAGGED_FRAMES))?.format;
}

/** The offset of an ID3v2 tag which follows `offset`, directly or behind zero bytes as the parser accepts them. */
async function findNextTag(source: ByteSource, offset: number, end: number): Promise<number | undefined> {
  const limit = Math.min(end, offset + MAX_AUDIO_SEARCH + 1);
  // Audio follows most tags directly: read more only behind zero bytes
  for (let base = offset, size = 16; base < limit; base += size, size = SEARCH_BLOCK) {
    const block = await source.read(base, Math.min(size, limit - base));
    const index = block.findIndex(byte => byte !== 0);
    if (index >= 0) {
      const id = await source.read(base + index, Math.min(3, end - base - index));
      return id[0] === 73 && id[1] === 68 && id[2] === 51 ? base + index : undefined;
    }
  }
}

/** Validate the audio which follows the tag, or the start of a file without a tag, directly or behind other bytes. */
async function detectAudio(source: ByteSource, offset: number, end: number): Promise<FoundAudio> {
  try {
    return { format: validateAudioHeader(await source.read(offset, Math.min(7, end - offset)), end - offset), offset };
  } catch (error) {
    const found =
      error instanceof UnsupportedFormatError
        ? offset === 0
          ? await searchAudio(source, 0, end, MAX_UNTAGGED_SEARCH, UNTAGGED_FRAMES)
          : await searchAudio(source, offset, end)
        : undefined;
    if (!found) {
      throw error;
    }
    return found;
  }
}

/**
 * Position in a frame body of the fields which hold a byte offset from the start of the file:
 * the start and end offset of a chapter, and the data start of a seek point index, whose points are relative to it.
 */
function fileOffsetFields({ id, data }: Frame): number[] {
  if (id === 'ASPI') {
    return data.length >= 4 ? [0] : [];
  }
  const times = data.indexOf(0) + 1;
  return times > 0 && data.length >= times + 16 ? [times + 8, times + 12] : [];
}

/** Body of a frame as it is without unsynchronisation, undefined if it cannot be decoded or holds nothing: a frame cannot be empty */
function plainBody(frame: Frame): Uint8Array | undefined {
  try {
    const data = decodeFrameData(frame);
    return data.length > 0 ? data : undefined;
  } catch {
    return;
  }
}

/** The element id and the times of a chapter frame, which tell whether it is still the same part of the audio */
function chapterKey(frame: Frame): string | undefined {
  const [startOffset] = fileOffsetFields(frame);
  return startOffset === undefined ? undefined : textDecode(frame.data.subarray(0, startOffset), 'latin1');
}

/** Give chapters which are written again the byte offsets they have in the file, unless their times changed. */
function restoreChapterOffsets(chapters: Frame[], stored: Frame[]): void {
  const offsets = new Map<string | undefined, Uint8Array>();
  for (const frame of stored) {
    const key = chapterKey(frame);
    if (key !== undefined) {
      offsets.set(key, frame.data.subarray(key.length, key.length + 8));
    }
  }
  for (const frame of chapters) {
    const key = chapterKey(frame);
    const found = offsets.get(key);
    if (key !== undefined && found) {
      frame.data.set(found, key.length);
    }
  }
}

/** Move the byte offsets into the audio along with the audio, in frames which hold those of the file. */
function shiftFileOffsets(frames: Frame[], audioOffset: number, shift: number): void {
  for (const frame of frames) {
    for (const field of fileOffsetFields(frame)) {
      const offset = UINT32_BE.get(frame.data, field);
      // An offset before the audio does not point into it
      if (offset !== NO_FILE_OFFSET && offset >= audioOffset) {
        UINT32_BE.put(frame.data, field, Math.min(offset + shift, NO_FILE_OFFSET));
      }
    }
  }
}

/** How the audio moves in the file which holds an embedded tag */
export interface AudioMove {
  /** Offset of the audio in the file which is read */
  offset: number;
  shift: number;
}

export async function buildId3Update(
  source: ByteSource,
  patch: InternalPatch,
  options: WriteOptions,
  embedded?: AudioMove,
  inflateLimit?: number
) {
  if (options.id3TextEncoding !== undefined && !['utf-8', 'utf-16'].includes(options.id3TextEncoding)) {
    throw new InvalidPatchError('id3TextEncoding must be utf-8 or utf-16');
  }
  if (options.id3Version !== undefined && options.id3Version !== 3 && options.id3Version !== 4) {
    throw new InvalidPatchError('id3Version must be 3 or 4');
  }
  const separator: unknown = options.id3v23Separator;
  if (separator !== undefined && (typeof separator !== 'string' || separator.includes('\0'))) {
    throw new InvalidPatchError('id3v23Separator must be a string without NUL characters');
  }
  const version: Id3Version = options.id3Version ?? 4;
  let audioOffset = 0;
  let oldLength = 0;
  /** The un-synchronized lyrics frames of each tag which is replaced */
  const replacedLyrics: Frame[][] = [];
  /** The chapter frames of the tags which are replaced */
  const storedChapters: Frame[] = [];
  /** The frames of the tags, by major version */
  const tags = new Map<number, Frame[][]>();
  let audioEnd = source.size;
  if (!embedded && options.replaceId3 && source.size >= 128) {
    const tail = await source.read(source.size - 128, 128);
    // The last 128 bytes of a 131-byte APEv2 tag start with the 'TAG' of its header's 'APETAGEX', like an ID3v1 tag:
    // a file which ends in an APE footer holds no ID3v1 tag, as the parser decides it
    if (isID3v1Header(tail, 0) && decodeAscii(tail.subarray(96, 104)) !== apeTagPreamble) {
      audioEnd -= 128;
    }
  }
  // Further tags can follow the first: they are merged as the parser does, and so they are written as one
  for (let tagOffset: number | undefined = 0; tagOffset !== undefined; ) {
    const header = await source.read(tagOffset, Math.min(10, source.size - tagOffset));
    if (header[0] !== 73 || header[1] !== 68 || header[2] !== 51) {
      break;
    }
    if (header.length < 10) {
      throw new InvalidFileError('Truncated ID3 header');
    }
    const frames: Frame[] = [];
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
      audioOffset = tagOffset + 10 + length + (hasFooter ? 10 : 0);
      if (audioOffset > audioEnd) {
        throw new InvalidFileError('ID3 tag exceeds file size');
      }
      if (hasFooter) {
        await checkFooter(source, audioOffset - 10, header);
      }
      const body = await source.read(tagOffset + 10, length);
      const lyrics: Frame[] = [];
      replacedLyrics.push(lyrics);
      collectReplacedFrames(frames, header, body, !!patch.rating?.length, version, lyrics, storedChapters);
    } else {
      // An ID3v2.3 tag is edited as such only on request: otherwise it is to be replaced by an ID3v2.4 tag
      if (header[3] !== version) {
        throw new UnsupportedFeatureError(
          version === 3 ? 'Changing id3Version requires replaceId3: true' : 'Only ID3v2.4 tags are writable'
        );
      }
      if (header[4] !== 0) {
        throw new UnsupportedFeatureError(`Unsupported ID3v2.${version} revision`);
      }
      if ((header[5] & (version === 3 ? 0x1f : 0x0f)) !== 0) {
        throw new InvalidFileError('Invalid ID3 header');
      }
      if (version === 3 && (header[5] & 0x80) !== 0) {
        // In ID3v2.3 the unsynchronisation applies to the whole tag, not to each frame
        throw new UnsupportedFeatureError('Cannot edit an unsynchronised ID3v2.3 tag');
      }
      // The tag is written again without an extended header, which holds a CRC and restrictions of the old tag,
      // and without a footer. Its unsynchronisation flag only tells that each frame has its own flag set.
      const hasFooter = (header[5] & 0x10) !== 0;
      const length = syncSafe(header, 6);
      if (length > MAX_TAG_SIZE) {
        throw new InvalidFileError('ID3 tag exceeds 64 MiB');
      }
      audioOffset = tagOffset + 10 + length + (hasFooter ? 10 : 0);
      if (audioOffset > source.size) {
        throw new InvalidFileError('ID3 tag exceeds file size');
      }
      if (hasFooter) {
        await checkFooter(source, audioOffset - 10, header);
      }
      oldLength = audioOffset - 10;
      const data = await source.read(tagOffset + 10, length);
      let offset =
        (header[5] & 0x40) === 0 ? 0 : version === 3 ? v23ExtendedHeaderSize(data) : extendedHeaderSize(data);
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
        const size = version === 3 ? UINT32_BE.get(data, offset + 4) : syncSafe(data, offset + 4);
        if (size === 0) {
          throw new InvalidFileError('Empty ID3 frame');
        }
        const rawFlags = (data[offset + 8] << 8) | data[offset + 9];
        if ((rawFlags & ~(version === 3 ? 0xe0e0 : 0x704f)) !== 0) {
          throw new InvalidFileError('Reserved ID3 frame flags');
        }
        // Frames hold the flags in the ID3v2.4 layout; encodeFrame converts them back
        const flags = version === 3 ? fromV23Flags(rawFlags) : rawFlags;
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
    const earlier = tags.get(header[3]);
    if (earlier) {
      earlier.push(frames);
    } else {
      tags.set(header[3], [frames]);
    }
    tagOffset = embedded ? undefined : await findNextTag(source, audioOffset, audioEnd);
  }
  const frames: Frame[] = [];
  for (const chain of tags.values()) {
    for (const frame of await mergeChainedFrames(chain, version, options.id3v23Separator, inflateLimit)) {
      frames.push(frame);
    }
  }
  let format: 'mp3' | 'aac' | 'wav' = 'wav';
  if (!embedded) {
    const audio = await detectAudio(source, audioOffset, audioEnd);
    format = audio.format;
    // Bytes behind a tag are kept as they are; bytes before the audio of a file without a tag are not
    if (audioOffset === 0) {
      audioOffset = audio.offset;
    }
  }
  /** The frames whose byte offsets are those of the file */
  const storedFrames = new Set(frames);
  // A patch replaces one key at a time: decode the description of a frame once, not for each key
  const descriptions = new WeakMap<Uint8Array, string | undefined>();
  const descriptionOf = (frame: Frame): string | undefined => {
    if (!descriptions.has(frame.data)) {
      descriptions.set(frame.data, decodeText(decodeFrameData(frame)).split('\0')[0]?.toLowerCase());
    }
    return descriptions.get(frame.data);
  };
  const makeNew = (key: string, value: unknown) =>
    makeFrames(key, value, options.id3TextEncoding, version, options.id3v23Separator);
  const replace = (key: string, value: unknown) => {
    const [id, ...parts] = key.split(':');
    const description = parts.length === 0 ? undefined : parts.join(':').toLowerCase();
    const matches = (frame: Frame) =>
      frame.id === id && (description === undefined || descriptionOf(frame) === description);
    const index = frames.findIndex(matches);
    if (index < 0) {
      frames.push(...makeNew(key, value));
      return;
    }
    const retained = frames.filter(frame => !matches(frame));
    retained.splice(Math.min(index, retained.length), 0, ...makeNew(key, value));
    frames.splice(0, frames.length, ...retained);
  };
  if (patch.chapters !== undefined) {
    for (const frame of frames) {
      const data = frame.id === 'CHAP' ? plainBody(frame) : undefined;
      if (data) {
        storedChapters.push({ ...frame, data });
      }
    }
  }
  applyId3Patch(frames, patch, replace, options.id3TextEncoding, version, options.id3v23Separator, replacedLyrics);
  if (patch.chapters !== undefined) {
    const chapters = frames.filter(frame => frame.id === 'CHAP');
    restoreChapterOffsets(chapters, storedChapters);
    for (const frame of chapters) {
      storedFrames.add(frame);
    }
  }
  for (const [key, value] of Object.entries(patch.native ?? {})) {
    replace(key, value);
  }

  // Offsets given by the caller are written as they are
  const offsetFrames = frames.filter(frame => storedFrames.has(frame) && (frame.id === 'CHAP' || frame.id === 'ASPI'));
  for (const frame of offsetFrames) {
    // Without unsynchronisation the size of the frame does not depend on the offsets
    const data = frame.flags & 3 ? plainBody(frame) : undefined;
    if (data) {
      frame.data = data;
      frame.flags &= ~3;
    }
  }
  const length = frames.reduce((sum, frame) => sum + 10 + frame.data.length, 0);
  const padding = options.padding ?? 0;
  if (!Number.isSafeInteger(padding) || padding < 0) {
    throw new InvalidPatchError('padding must be a non-negative integer');
  }
  const bodyLength = padding === 0 ? length : Math.max(oldLength, length + padding);
  if (bodyLength > MAX_TAG_SIZE) {
    throw new InvalidPatchError('ID3 tag exceeds 64 MiB');
  }
  const { offset: movedFrom, shift } = embedded ?? { offset: audioOffset, shift: bodyLength + 10 - audioOffset };
  if (shift !== 0) {
    if (offsetFrames.some(frame => frame.flags & 0x4c)) {
      throw new UnsupportedFeatureError('Cannot correct the byte offsets of compressed, encrypted or grouped frames');
    }
    // A damaged frame, which could not be decoded, is kept as it is
    shiftFileOffsets(
      offsetFrames.filter(frame => !(frame.flags & 3)),
      movedFrom,
      shift
    );
  }
  const writer = new TokenWriter(bodyLength + 10);
  writer.writeBuffer(Uint8Array.of(73, 68, 51, version, 0));
  writer.writeToken(UINT8, 0);
  writer.writeToken(UINT32SYNCSAFE, bodyLength);
  for (const frame of frames) {
    writer.writeBuffer(encodeFrame(frame, version));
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
