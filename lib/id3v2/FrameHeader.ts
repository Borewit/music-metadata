// lib/id3v2/FrameHeader.ts

import { textDecode } from '@borewit/text-codec';
import * as Token from 'token-types';
import type { IWarningCollector } from '../common/MetadataCollector.js';
import * as util from '../common/Util.js';
import { Id3v2ContentError } from './FrameParser.js';
import { type ID3v2MajorVersion, UINT32SYNCSAFE } from './ID3v2Token.js';
import { fromPaddedV22FrameId } from './ID3v22FrameIds.js';

export interface IFrameFlags {
  status: {
    tag_alter_preservation: boolean;
    file_alter_preservation: boolean;
    read_only: boolean;
  };
  format: {
    grouping_identity: boolean;
    compression: boolean;
    encryption: boolean;
    unsynchronisation: boolean;
    data_length_indicator: boolean;
  };
}

export interface IFrameHeader {
  id: string;
  length: number;
  flags?: IFrameFlags;
}

/**
 * Frame header length (bytes) depending on ID3v2 major version.
 */
export function getFrameHeaderLength(majorVer: number): 6 | 10 {
  switch (majorVer) {
    case 2:
      return 6;
    case 3:
    case 4:
      return 10;
    default:
      throw makeUnexpectedMajorVersionError(majorVer);
  }
}

function readFrameFlags(b: Uint8Array, majorVer: 3 | 4): IFrameFlags {
  // ID3v2.3 and ID3v2.4 use different bit layouts for the frame status and format flags.
  if (majorVer === 3) {
    // ID3v2.3: status `%abc00000`, format `%ijk00000` (https://id3.org/id3v2.3.0)
    return {
      status: {
        tag_alter_preservation: util.getBit(b, 0, 7),
        file_alter_preservation: util.getBit(b, 0, 6),
        read_only: util.getBit(b, 0, 5)
      },
      format: {
        compression: util.getBit(b, 1, 7),
        encryption: util.getBit(b, 1, 6),
        grouping_identity: util.getBit(b, 1, 5),
        // Unsynchronisation and data-length-indicator do not exist as per-frame flags in ID3v2.3.
        unsynchronisation: false,
        data_length_indicator: false
      }
    };
  }
  // ID3v2.4: status `%0abc0000`, format `%0h00kmnp` (https://id3.org/id3v2.4.0-structure)
  return {
    status: {
      tag_alter_preservation: util.getBit(b, 0, 6),
      file_alter_preservation: util.getBit(b, 0, 5),
      read_only: util.getBit(b, 0, 4)
    },
    format: {
      grouping_identity: util.getBit(b, 1, 6),
      compression: util.getBit(b, 1, 3),
      encryption: util.getBit(b, 1, 2),
      unsynchronisation: util.getBit(b, 1, 1),
      data_length_indicator: util.getBit(b, 1, 0)
    }
  };
}

export function removeUnsyncBytes(buffer: Uint8Array): Uint8Array {
  let readI = 0;
  let writeI = 0;
  while (readI < buffer.length - 1) {
    if (readI !== writeI) {
      buffer[writeI] = buffer[readI];
    }
    readI += buffer[readI] === 0xff && buffer[readI + 1] === 0 ? 2 : 1;
    writeI++;
  }
  if (readI < buffer.length) {
    buffer[writeI++] = buffer[readI];
  }
  return buffer.subarray(0, writeI);
}

/**
 * Undo the unsynchronisation of a frame, and remove the fields which its format flags add before its body.
 * A compressed body stays compressed.
 * @param data Frame data, which is changed in place when it is unsynchronised
 */
export function stripFrameInfo(
  data: Uint8Array,
  flags: IFrameFlags | undefined,
  majorVer: ID3v2MajorVersion
): Uint8Array {
  if (!flags) {
    return data;
  }
  const { format } = flags;
  if (format.unsynchronisation) {
    data = removeUnsyncBytes(data);
  }
  // Group identifier, encryption method, and the length of the body before compression
  const hasLength = majorVer === 3 ? format.compression : format.data_length_indicator;
  return data.subarray((format.grouping_identity ? 1 : 0) + (format.encryption ? 1 : 0) + (hasLength ? 4 : 0));
}

/**
 * Resolves the payload length of the frames of one ID3v2.4 tag.
 *
 * ID3v2.4 section 4 requires a synchsafe frame size, but iTunes and other writers store it as a plain
 * 32-bit integer, like ID3v2.3. Both encodings give the same value below 128.
 * Use the plain size when the synchsafe reading cannot be right: a size byte has its most significant bit set,
 * or only the plain size is followed by a sequence of frames leading to the padding or the end of the tag.
 * Payload bytes resembling a frame header at the synchsafe size are not sufficient to prefer that size.
 *
 * The number of offsets examined in a tag is limited in proportion to the number of frames the tag may hold.
 * Beyond that limit a size is chosen by the frame following it only.
 */
export class Id3v24FrameLengthResolver {
  private paddingStart?: number;
  /** Offsets in the frame data, and whether a frame sequence up to the end of the tag starts there */
  private readonly frameSequences = new Map<number, boolean>();

  /** Number of offsets left to examine in this tag while following frame sequences */
  private examinationsLeft: number;

  /**
   * @param data - Frame data of the tag
   * @param maxFrames - Maximum number of frames the tag may hold
   */
  constructor(
    private readonly data: Uint8Array,
    maxFrames: number
  ) {
    // Each frame has at most two possible ends, and an offset is examined again after resolving the frames following it
    this.examinationsLeft = 4 * maxFrames;
  }

  /**
   * Get the payload length of an ID3v2.4 frame.
   *
   * @param offset - Offset of the frame payload in the frame data, directly after the frame header
   * @param header - The 10 frame header bytes
   * @param syncSafeLength - Frame size decoded as a synchsafe integer
   */
  public getFrameLength(offset: number, header: Uint8Array, syncSafeLength: number): number {
    const plainLength = Token.UINT32_BE.get(header, 4);
    if (plainLength === syncSafeLength) {
      return syncSafeLength;
    }
    if (header.subarray(4, 8).some(byte => byte & 0x80)) {
      return plainLength;
    }
    const syncSafeEnd = offset + syncSafeLength;
    const plainEnd = offset + plainLength;
    const syncSafeSequence = this.isFrameSequence(syncSafeEnd);
    const plainSequence = this.isFrameSequence(plainEnd);
    if (syncSafeSequence) {
      return syncSafeLength;
    }
    if (plainSequence && syncSafeSequence === false) {
      return plainLength;
    }
    // Neither size is known to lead to the end of the tag: the tag is damaged further on,
    // or holds more frames than examined. Go by the next frame only.
    return this.frameLengthsAt(syncSafeEnd) === undefined && this.frameLengthsAt(plainEnd)
      ? plainLength
      : syncSafeLength;
  }

  /**
   * Check whether the padding, the end of the tag, or frames leading to one of those start at the given offset.
   * The frames following may themselves have an ambiguous size: both readings are followed.
   * Each offset is resolved once per tag.
   *
   * @returns `undefined` if the number of offsets to examine in this tag is exhausted
   */
  private isFrameSequence(start: number): boolean | undefined {
    const known = this.frameSequences;
    const pending = [start];
    while (pending.length > 0) {
      const offset = pending[pending.length - 1];
      if (!known.has(offset)) {
        if (this.examinationsLeft <= 0) {
          return undefined;
        }
        this.examinationsLeft--;
        const frameLengths = this.frameLengthsAt(offset);
        if (typeof frameLengths === 'object') {
          const ends = frameLengths.map(frameLength => offset + 10 + frameLength);
          const unknown = ends.find(end => !known.has(end));
          if (unknown !== undefined && !ends.some(end => known.get(end))) {
            // Frame ends lie further on in the tag: resolve those first
            pending.push(unknown);
            continue;
          }
          known.set(
            offset,
            ends.some(end => known.get(end))
          );
        } else {
          known.set(offset, frameLengths === true);
        }
      }
      pending.pop();
    }
    return known.get(start);
  }

  /**
   * Get what starts at the given offset.
   *
   * @returns `true` for the padding or the end of the tag, the possible payload lengths for a frame,
   *   or `undefined` if neither starts here
   */
  private frameLengthsAt(offset: number): true | number[] | undefined {
    const data = this.data;
    if (offset >= data.length) {
      return offset === data.length ? true : undefined;
    }
    if (data[offset] === 0) {
      // Padding: only zero bytes up to the end of the tag
      return offset >= this.getPaddingStart() ? true : undefined;
    }
    // Next frame: a valid frame ID and a frame size that fits in the rest of the tag
    if (offset + 10 > data.length || !/^[A-Z0-9]{4}$/.test(textDecode(data.subarray(offset, offset + 4), 'ascii'))) {
      return undefined;
    }
    const remaining = data.length - offset - 10;
    const lengths = [Token.UINT32_BE.get(data, offset + 4)];
    if (!data.subarray(offset + 4, offset + 8).some(byte => byte & 0x80)) {
      // With the most significant bit of a size byte set, the size can only be a plain 32-bit integer
      const syncSafeLength = UINT32SYNCSAFE.get(data, offset + 4);
      if (syncSafeLength !== lengths[0]) {
        lengths.push(syncSafeLength);
      }
    }
    const fitting = lengths.filter(length => length <= remaining);
    return fitting.length > 0 ? fitting : undefined;
  }

  /**
   * Offset directly after the last non-zero byte of the tag
   */
  private getPaddingStart(): number {
    if (this.paddingStart === undefined) {
      let paddingStart = this.data.length;
      while (paddingStart > 0 && this.data[paddingStart - 1] === 0) {
        paddingStart--;
      }
      this.paddingStart = paddingStart;
    }
    return this.paddingStart;
  }
}

/**
 * Factory: parse a frame header from its header bytes (6 for v2.2, 10 for v2.3/v2.4).
 *
 * Note: It only *parses* and does light validation. It does not read payload bytes.
 */
export function readFrameHeader(
  uint8Array: Uint8Array,
  majorVer: ID3v2MajorVersion,
  warningCollector: IWarningCollector
): IFrameHeader {
  switch (majorVer) {
    case 2:
      return parseFrameHeaderV22(uint8Array, majorVer, warningCollector);

    case 3:
    case 4:
      return parseFrameHeaderV23V24(uint8Array, majorVer, warningCollector);

    default:
      throw makeUnexpectedMajorVersionError(majorVer);
  }
}

// The callers ensure a complete frame header: decode its bytes directly, as this runs for every frame.
const frameIdV22 = /^[A-Z0-9]{3}$/;
const frameIdV23V24 = /^[A-Z0-9]{4}$/;

/** Decode a frame ID like the ASCII text decoder, which drops the high bit */
function asciiCode(uint8Array: Uint8Array, offset: number): number {
  return uint8Array[offset] & 0x7f;
}

function parseFrameHeaderV22(uint8Array: Uint8Array, majorVer: 2, warningCollector: IWarningCollector): IFrameHeader {
  const header: IFrameHeader = {
    id: String.fromCharCode(asciiCode(uint8Array, 0), asciiCode(uint8Array, 1), asciiCode(uint8Array, 2)),
    length: (uint8Array[3] << 16) | (uint8Array[4] << 8) | uint8Array[5]
  };

  if (!frameIdV22.test(header.id)) {
    warningCollector.addWarning(`Invalid ID3v2.${majorVer} frame-header-ID: ${header.id}`);
  }

  return header;
}

function parseFrameHeaderV23V24(
  uint8Array: Uint8Array,
  majorVer: 3 | 4,
  warningCollector: IWarningCollector
): IFrameHeader {
  const header: IFrameHeader = {
    id: String.fromCharCode(
      asciiCode(uint8Array, 0),
      asciiCode(uint8Array, 1),
      asciiCode(uint8Array, 2),
      asciiCode(uint8Array, 3)
    ),
    length:
      majorVer === 4
        ? UINT32SYNCSAFE.get(uint8Array, 4)
        : uint8Array[4] * 0x1000000 + ((uint8Array[5] << 16) | (uint8Array[6] << 8) | uint8Array[7]),
    flags: readFrameFlags(uint8Array.subarray(8, 10), majorVer)
  };

  if (!frameIdV23V24.test(header.id)) {
    warningCollector.addWarning(`Invalid ID3v2.${majorVer} frame-header-ID: ${header.id}`);
    if (majorVer === 3) {
      header.id = fromPaddedV22FrameId(header.id);
    }
  }

  return header;
}

function makeUnexpectedMajorVersionError(majorVer: number): never {
  throw new Id3v2ContentError(`Unexpected majorVer: ${majorVer}`);
}
