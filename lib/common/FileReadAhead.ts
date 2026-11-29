import { AbstractTokenizer, EndOfStreamError, type IRandomAccessTokenizer, type IReadChunkOptions } from 'strtok3';

interface ReadWindow {
  start: number;
  bytes: Uint8Array;
}

/** Share local file reads across signature detection, tag parsing and the audio parser. */
export class FileReadAhead extends AbstractTokenizer {
  public readonly fileInfo;
  private readonly windowSize: number;
  // Keep both sides of a seek, e.g. the audio header while checking for trailing tags.
  private readonly windows: ReadWindow[] = [];

  public constructor(
    private readonly file: IRandomAccessTokenizer,
    maxBufferSize: number
  ) {
    super({ maxBufferSize });
    this.fileInfo = file.fileInfo;
    this.windowSize = Math.min(16 * 1024, maxBufferSize);
  }

  public supportsRandomAccess(): boolean {
    return true;
  }

  public setPosition(position: number): void {
    this.validateLength(position, 'position');
    this.position = position;
  }

  public readBuffer(buffer: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    return this.readChunk(buffer, options, true);
  }

  public peekBuffer(buffer: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    return this.readChunk(buffer, options, false);
  }

  private async readChunk(
    buffer: Uint8Array,
    options: IReadChunkOptions | undefined,
    advance: boolean
  ): Promise<number> {
    const { length, position, mayBeLess } = this.normalizeOptions(buffer, options);
    const count = await this.readAt(buffer, length, position);
    if (advance) {
      this.position = position + count;
    }
    if (!mayBeLess && count < length) {
      throw new EndOfStreamError();
    }
    return count;
  }

  private async readAt(buffer: Uint8Array, length: number, position: number): Promise<number> {
    if (length === 0) {
      return 0;
    }
    for (const window of this.windows) {
      if (position >= window.start && position + length <= window.start + window.bytes.length) {
        const offset = position - window.start;
        buffer.set(window.bytes.subarray(offset, offset + length));
        return length;
      }
    }

    const available = this.fileInfo.size - position;
    if (length >= this.windowSize || length > available) {
      // Large reads go straight into the caller's buffer. The source establishes physical EOF.
      return this.file.peekBuffer(buffer, { length, position, mayBeLess: true });
    }
    const bytes = new Uint8Array(Math.min(this.windowSize, available));
    const count = await this.file.peekBuffer(bytes, { position, mayBeLess: true });
    if (this.windows.length === 2) {
      this.windows.shift();
    }
    this.windows.push({ start: position, bytes: bytes.subarray(0, count) });
    const copied = Math.min(count, length);
    buffer.set(bytes.subarray(0, copied));
    return copied;
  }
}
