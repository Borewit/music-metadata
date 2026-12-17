import type { IGetToken } from '@tokenizer/token';
import {
  EndOfStreamError,
  type IFileInfo,
  type ITokenizer,
  type ITokenizerOptions,
  isRandomAccessTokenizer
} from 'strtok3';
import { UnexpectedFileContentError } from '../ParseError.js';
import type { IOptions } from '../type.js';

export const defaultMaxMemoryAllocation = 64 * 1024 * 1024;
export const defaultMaxMetadataEntries = 100_000;
export const defaultMaxChapterCount = 1_000;
export const defaultMaxWarnings = 1_000;
const readChunkSize = 64 * 1024;
type ErrorFactory = (message: string) => Error;
const allocationError: ErrorFactory = message => new UnexpectedFileContentError('metadata', message);

export function getMaxMemoryAllocation(options: IOptions): number {
  const limit = options.maxMemoryAllocation ?? defaultMaxMemoryAllocation;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('maxMemoryAllocation must be a positive safe integer');
  }
  return limit;
}

/** Limit entries in an individual decoded list or table, independently of byte-buffer limits. */
export function getMaxMetadataEntries(options: IOptions): number {
  const limit = options.maxMetadataEntries ?? defaultMaxMetadataEntries;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('maxMetadataEntries must be a positive safe integer');
  }
  return limit;
}

/**
 * Limit the entries of all lists together, as repeating a list gets around the limit per list.
 * A lower `maxMetadataEntries` applies to each list only; a higher one raises this limit as well.
 */
export function getMaxTotalEntries(options: IOptions): number {
  return Math.max(getMaxMetadataEntries(options), defaultMaxMetadataEntries);
}

/**
 * Number of entries a tag value retains: a value can be a list, or hold lists, such as synchronized lyrics.
 * The frames which are embedded in an ID3v2 chapter are counted as well.
 * The value itself is not counted on top of its lists, so that a list at its own limit is accepted.
 */
export function countMetadataEntries(value: unknown): number {
  if (Array.isArray(value)) {
    return Math.max(1, value.length);
  }
  let count = 0;
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    const embedded = value instanceof Map;
    for (const item of embedded ? value.values() : Object.values(value)) {
      // An embedded frame counts as one entry at least, also when its value is an empty list
      count += embedded || item instanceof Map ? countMetadataEntries(item) : Array.isArray(item) ? item.length : 0;
    }
  }
  return Math.max(1, count);
}

/** Warnings kept per file: a crafted file can otherwise raise one every few bytes. */
export function getMaxWarnings(options: IOptions): number {
  const limit = options.maxWarnings ?? defaultMaxWarnings;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('maxWarnings must be a positive safe integer');
  }
  return limit;
}

/** Maximum chapters returned by supported chapter parsers. */
export function getMaxChapterCount(options: IOptions): number {
  const limit = options.maxChapterCount ?? defaultMaxChapterCount;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('maxChapterCount must be a positive safe integer');
  }
  return limit;
}

/** Configure the tokenizer safety net once, using the same limit as parser-owned buffers. */
export function getTokenizerOptions(options: IOptions, fileInfo?: IFileInfo): ITokenizerOptions {
  return { maxBufferSize: getMaxMemoryAllocation(options), fileInfo };
}

/** Check untrusted lengths before allocating, including accumulated stream payloads. */
export function validateAllocation(length: number, options: IOptions, makeError: ErrorFactory = allocationError): void {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw makeError(`Invalid allocation size: ${length}`);
  }
  const limit = getMaxMemoryAllocation(options);
  if (length > limit) {
    throw makeError(`Metadata size ${length} exceeds allocation limit ${limit} (buffering limit)`);
  }
}

function validateAvailableBytes(tokenizer: ITokenizer, length: number, position: number): void {
  if (tokenizer.fileInfo.size !== undefined && length > tokenizer.fileInfo.size - position) {
    throw new EndOfStreamError();
  }
}

/** Read only bounded chunks from streams; an advertised stream size does not prove bytes exist. */
export async function readBuffer(
  tokenizer: ITokenizer,
  length: number,
  options: IOptions,
  position = tokenizer.position,
  makeError: ErrorFactory = allocationError
): Promise<Uint8Array> {
  validateAllocation(length, options, makeError);
  validateAvailableBytes(tokenizer, length, position);
  if (!isRandomAccessTokenizer(tokenizer) && length > readChunkSize) {
    const chunks: Uint8Array[] = [];
    for (let remaining = length; remaining > 0; ) {
      const chunk = new Uint8Array(Math.min(remaining, readChunkSize));
      const bytesRead = await tokenizer.readBuffer(chunk, { position });
      if (bytesRead !== chunk.length) {
        throw new EndOfStreamError();
      }
      chunks.push(chunk);
      remaining -= chunk.length;
      position += chunk.length;
    }
    const buffer = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      buffer.set(chunk, offset);
      offset += chunk.length;
    }
    return buffer;
  }
  const buffer = new Uint8Array(length);
  if ((await tokenizer.readBuffer(buffer, { position })) !== length) {
    throw new EndOfStreamError();
  }
  return buffer;
}

/** Bound custom tokenizer reads and buffer large stream payloads incrementally. */
export async function readToken<T>(
  tokenizer: ITokenizer,
  token: IGetToken<T>,
  options: IOptions,
  position = tokenizer.position,
  makeError: ErrorFactory = allocationError
): Promise<T> {
  validateAllocation(token.len, options, makeError);
  validateAvailableBytes(tokenizer, token.len, position);
  if (token.len <= readChunkSize) {
    return tokenizer.readToken(token, position);
  }
  return token.get(await readBuffer(tokenizer, token.len, options, position, makeError), 0);
}
