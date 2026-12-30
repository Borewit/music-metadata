import { type SupportedEncoding, textDecode } from '@borewit/text-codec';
import { FieldDecodingError } from '../ParseError.js';
import type { INativeTag, INativeTagDict, INativeTags, IRatio, ITag, ITypedNativeTags } from '../type.js';

/** Group native values by identifier, preserving their original order and references. */
export function orderTags<TTag extends ITag>(
  nativeTags: readonly TTag[]
): INativeTagDict<{ [Tag in TTag as Tag['id']]: Tag['value'] }>;
export function orderTags<T extends object>(nativeTags: readonly INativeTag<T>[]): INativeTagDict<T>;
export function orderTags(nativeTags: readonly ITag[]): INativeTagDict;
export function orderTags(nativeTags: readonly ITag[]): INativeTagDict {
  const tags: INativeTagDict = Object.create(null);
  for (const { id, value } of nativeTags) {
    (tags[id] ||= []).push(value);
  }
  return tags;
}

/** Build a snapshot only when the typed view is requested, including custom keys. */
export function toNativeTyped(native: INativeTags): ITypedNativeTags {
  const typed: ITypedNativeTags = Object.create(null);
  for (const [format, tags] of Object.entries(native)) {
    typed[format] = orderTags(tags);
  }
  return typed;
}

export type StringEncoding =
  | 'ascii' // Use 'utf-8' or latin1 instead
  | 'utf8' // alias: 'utf-8'
  | 'utf-16le' // alias: 'ucs2', 'ucs-2'
  | 'utf-16be'
  | 'ucs2' // 'utf-16le'
  | 'base64url'
  | 'latin1' // Same as ISO-8859-1 (alias: 'binary')
  | 'hex';

export function getBit(buf: Uint8Array, off: number, bit: number): boolean {
  return (buf[off] & (1 << bit)) !== 0;
}

/**
 * Find delimiting zero in uint8Array
 * @param uint8Array Uint8Array to find the zero delimiter in
 * @param encoding The string encoding used
 * @return position in uint8Array where zero found, or uint8Array.length if not found
 */
export function findZero(uint8Array: Uint8Array, encoding?: StringEncoding): number {
  const len = uint8Array.length;

  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    // Look for 0x00 0x00 on 2-byte boundary
    for (let i = 0; i + 1 < len; i += 2) {
      if (uint8Array[i] === 0 && uint8Array[i + 1] === 0) {
        return i;
      }
    }
    return len;
  }

  // latin1 / utf8 / utf16be (caller typically handles utf16be separately or via decode)
  for (let i = 0; i < len; i++) {
    if (uint8Array[i] === 0) {
      return i;
    }
  }
  return len;
}

export function trimRightNull(x: string): string {
  const pos0 = x.indexOf('\0');
  return pos0 === -1 ? x : x.substring(0, pos0);
}

/** Split text, validating the value count before allocation. By default, omit empty segments except for empty results. */
export function splitText(
  text: string,
  separator: string,
  context: string,
  validateCount: (count: number, context: string) => void,
  { keepEmpty = false }: { keepEmpty?: boolean } = {}
): string[] {
  if (separator.length === 0) {
    throw new RangeError('Text separator must not be empty');
  }
  let count = 0;
  let start = 0;
  for (let end = text.indexOf(separator); end >= 0; end = text.indexOf(separator, start)) {
    if (keepEmpty || end > start) {
      ++count;
    }
    start = end + separator.length;
  }
  if (keepEmpty || start < text.length) {
    ++count;
  }
  validateCount(Math.max(count, 1), context);

  const values: string[] = [];
  start = 0;
  for (let end = text.indexOf(separator); end >= 0; end = text.indexOf(separator, start)) {
    if (keepEmpty || end > start) {
      values.push(text.slice(start, end));
    }
    start = end + separator.length;
  }
  if (keepEmpty || start < text.length) {
    values.push(text.slice(start));
  } else if (values.length === 0) {
    values.push('');
  }
  return values;
}

function swapBytes<T extends Uint8Array>(uint8Array: T): T {
  const l = uint8Array.length;
  if ((l & 1) !== 0) {
    throw new FieldDecodingError('Buffer length must be even');
  }
  for (let i = 0; i < l; i += 2) {
    const a = uint8Array[i];
    uint8Array[i] = uint8Array[i + 1];
    uint8Array[i + 1] = a;
  }
  return uint8Array;
}

/**
 * Decode string
 */
export function decodeString(uint8Array: Uint8Array, encoding: StringEncoding): string {
  // Workaround for text with several byte order marks: https://github.com/leetreveil/musicmetadata/issues/84
  // Follow the marks without decoding what comes after each of them, as a text can hold any number.
  let offset = 0;
  let bigEndian = false;
  while (true) {
    const first = uint8Array[bigEndian ? offset + 1 : offset];
    const second = uint8Array[bigEndian ? offset : offset + 1];
    if (first === 0xff && second === 0xfe) {
      offset += 2;
    } else if (encoding === 'utf-16le' && first === 0xfe && second === 0xff) {
      bigEndian = !bigEndian;
      if ((uint8Array.length & 1) !== 0) {
        throw new FieldDecodingError('Expected even number of octets for 16-bit unicode string');
      }
    } else {
      break;
    }
  }
  const text = uint8Array.subarray(offset);
  if (bigEndian || encoding === 'utf-16be') {
    // There is no native UTF-16BE decoder; swap a copy to UTF-16LE and decode that.
    if ((text.length & 1) !== 0) {
      throw new FieldDecodingError('Expected even number of octets for 16-bit unicode string');
    }
    return textDecode(swapBytes(Uint8Array.from(text)), 'utf-16le');
  }
  // An encoding the decoder does not support throws a RangeError, as through a StringType token.
  return textDecode(text, encoding as SupportedEncoding);
}

/**
 * Decode NUL separated UTF-16 strings, as ID3v2 holds several values in one frame.
 * Each string can start with its own byte order mark; a string without one has the byte order of the string before it.
 * @param encoding Byte order without a byte order mark
 * @param fatal Throw on an incomplete big endian code unit, rather than decode it as U+FFFD
 * @returns The strings, separated by NUL: one string, as the caller checks the number of values before splitting it
 */
export function decodeUtf16Strings(uint8Array: Uint8Array, encoding: 'utf-16le' | 'utf-16be', fatal = true): string {
  let result = '';
  let bigEndian = encoding === 'utf-16be';
  for (let start = 0, end = 0; start <= uint8Array.length; start = end + 2) {
    end = start;
    while (end + 1 < uint8Array.length && (uint8Array[end] !== 0 || uint8Array[end + 1] !== 0)) {
      end += 2;
    }
    if (end + 1 >= uint8Array.length) {
      end = uint8Array.length; // No terminator follows: the rest, including an incomplete code unit
    }
    let text = uint8Array.subarray(start, end);
    // A byte order mark may be repeated: https://github.com/leetreveil/musicmetadata/issues/84
    while ((text[0] === 0xff && text[1] === 0xfe) || (text[0] === 0xfe && text[1] === 0xff)) {
      bigEndian = text[0] === 0xfe;
      text = text.subarray(2);
    }
    let incomplete = '';
    if (bigEndian && (text.length & 1) !== 0) {
      if (fatal) {
        throw new FieldDecodingError('Expected even number of octets for 16-bit unicode string');
      }
      text = text.subarray(0, -1);
      incomplete = '\ufffd';
    }
    const decoded = textDecode(bigEndian ? swapBytes(Uint8Array.from(text)) : text, 'utf-16le') + incomplete;
    result += start === 0 ? decoded : `\0${decoded}`;
  }
  return result;
}

export function stripNulls(str: string): string {
  str = str.replace(/^\x00+/g, '');
  str = str.replace(/\x00+$/g, '');
  return str;
}

/**
 * Read bit-aligned number start from buffer
 * Total offset in bits = byteOffset * 8 + bitOffset
 * @param source Byte buffer
 * @param byteOffset Starting offset in bytes
 * @param bitOffset Starting offset in bits: 0 = most significant bit
 * @param len Length of number in bits
 * @return Decoded bit aligned number
 */
export function getBitAllignedNumber(source: Uint8Array, byteOffset: number, bitOffset: number, len: number): number {
  const byteOff = byteOffset + ~~(bitOffset / 8);
  const bitOff = bitOffset % 8;
  const value = source[byteOff] & (0xff >> bitOff);
  const bitsLeft = len + bitOff - 8;
  if (bitsLeft <= 0) {
    return value >> -bitsLeft;
  }
  // Arithmetic, not a shift: fields can be wider than 32 bits, like the 36-bit FLAC total sample count
  return value * 2 ** bitsLeft + getBitAllignedNumber(source, byteOff + 1, 0, bitsLeft);
}

/**
 * Read bit-aligned number start from buffer
 * Total offset in bits = byteOffset * 8 + bitOffset
 * @param source Byte Uint8Array
 * @param byteOffset Starting offset in bytes
 * @param bitOffset Starting offset in bits: 0 = most significant bit, 7 is the least significant bit
 * @return True if bit is set
 */
export function isBitSet(source: Uint8Array, byteOffset: number, bitOffset: number): boolean {
  return getBitAllignedNumber(source, byteOffset, bitOffset, 1) === 1;
}

export function a2hex(str: string) {
  const arr = [];
  for (let i = 0, l = str.length; i < l; i++) {
    const hex = Number(str.charCodeAt(i)).toString(16);
    arr.push(hex.length === 1 ? `0${hex}` : hex);
  }
  return arr.join(' ');
}

/**
 * Convert power ratio to DB
 * ratio: [0..1]
 */
export function ratioToDb(ratio: number): number {
  return 10 * Math.log10(ratio);
}

/**
 * Convert dB to ratio
 * db Decibels
 */
export function dbToRatio(dB: number): number {
  return 10 ** (dB / 10);
}

/**
 * Convert replay gain to ratio and Decibel
 * @param value string holding a ratio like '0.034' or '-7.54 dB'
 */
export function toRatio(value: string): IRatio | undefined {
  const match = value.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(dB)?$/i);
  if (!match) {
    return;
  }
  const number = Number(match[1]);
  if (!Number.isFinite(number)) {
    return;
  }
  const ratio = match[2] ? dbToRatio(number) : number;
  if (!Number.isFinite(ratio) || ratio < 0) {
    return;
  }
  // Zero is a valid silent peak, represented by -Infinity dB.
  return { dB: match[2] ? number : ratioToDb(ratio), ratio };
}

/**
 * Decode a big-endian unsigned integer from a Uint8Array.
 * Supports any nonempty byte length, provided the value is a safe integer.
 * Rejects values above Number.MAX_SAFE_INTEGER rather than losing precision.
 */
export function decodeUintBE(uint8Array: Uint8Array): number {
  if (uint8Array.length === 0) {
    throw new FieldDecodingError('decodeUintBE: empty Uint8Array');
  }

  let value = 0;
  for (const byte of uint8Array) {
    value = value * 256 + byte;
    if (!Number.isSafeInteger(value)) {
      throw new FieldDecodingError('decodeUintBE: value exceeds Number.MAX_SAFE_INTEGER');
    }
  }
  return value;
}

/** Format bytes as lowercase hexadecimal, preserving leading zeroes. */
export function uint8ArrayToHex(uint8Array: Uint8Array): string {
  let hex = '';
  for (const byte of uint8Array) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Whether the bytes are well-formed UTF-8 with at least one character outside ASCII.
 * Text in a single-byte encoding rarely is: there a byte above 0x7F is seldom followed by the bytes UTF-8 requires.
 */
export function isMultiByteUtf8(bytes: Uint8Array): boolean {
  let multiByte = false;
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i++];
    if (lead < 0x80) {
      continue;
    }
    // Number of continuation bytes; overlong forms (0xC0, 0xC1) and code points above U+10FFFF have none
    const count = lead < 0xc2 || lead > 0xf4 ? 0 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
    if (count === 0) {
      return false;
    }
    // The first continuation byte excludes overlong forms, surrogates and code points above U+10FFFF
    let low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    let high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    for (let n = 0; n < count; ++n) {
      const byte = bytes[i++];
      if (byte === undefined || byte < low || byte > high) {
        return false;
      }
      low = 0x80;
      high = 0xbf;
    }
    multiByte = true;
  }
  return multiByte;
}

/**
 * Get the last item which matches, as `Array.prototype.findLast`, which older browsers do not have
 */
export function findLast<T>(items: readonly T[], matches: (item: T) => unknown): T | undefined {
  for (let index = items.length - 1; index >= 0; --index) {
    if (matches(items[index])) {
      return items[index];
    }
  }
  return undefined;
}
