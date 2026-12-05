import type { IRandomAccessTokenizer } from 'strtok3';

import { InvalidFileError } from './errors.js';

/** Random-access byte source shared by every container writer and platform. */
export interface ByteSource {
  readonly tokenizer: IRandomAccessTokenizer;
  readonly size: number;
  /**
   * Read a range of the source.
   *
   * @param offset - Offset of the range in the source
   * @param length - Number of bytes to read
   * @param target - Optional buffer of at least `length` bytes to read into, instead of allocating one.
   *   A source may ignore it: use the returned bytes.
   * @returns The `length` bytes read: the start of `target` if the source read into it
   */
  read(offset: number, length: number, target?: Uint8Array): Promise<Uint8Array>;
  close(): Promise<void>;
}

/**
 * Realm-independent Uint8Array check: `instanceof Uint8Array` fails for an array from another realm.
 * Accepts subclasses, such as a Node.js Buffer.
 */
export function isUint8Array(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}

export class TokenizerSource implements ByteSource {
  public constructor(public readonly tokenizer: IRandomAccessTokenizer) {}

  public get size(): number {
    return this.tokenizer.fileInfo.size;
  }

  public async read(offset: number, length: number, target?: Uint8Array): Promise<Uint8Array> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new InvalidFileError(`Invalid read range: offset=${offset}, length=${length}`);
    }
    if (offset + length > this.size) {
      throw new InvalidFileError(
        `Unexpected end of file: need ${length} byte(s) at offset ${offset}, but only ${this.size - offset} available`
      );
    }
    if (target !== undefined && target.length < length) {
      throw new RangeError(`Read target of ${target.length} byte(s) is smaller than the ${length} byte(s) to read`);
    }
    if (length === 0) {
      return target === undefined ? new Uint8Array(0) : target.subarray(0, 0);
    }

    const result = target === undefined ? new Uint8Array(length) : target.subarray(0, length);
    // Tokenizers complete the requested range or reach EOF, independent of transport fragmentation.
    const bytesRead = await this.tokenizer.readBuffer(result, {
      position: offset,
      length,
      mayBeLess: true
    });
    if (bytesRead !== length) {
      throw new InvalidFileError(`Unexpected end of file while reading at offset ${offset + bytesRead}`);
    }
    return result;
  }

  public async close(): Promise<void> {
    await this.tokenizer.close();
  }
}
