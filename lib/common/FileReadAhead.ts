import { AbstractTokenizer, EndOfStreamError, type IRandomAccessTokenizer, type IReadChunkOptions } from 'strtok3';

interface ReadWindow {
  start: number;
  bytes: Uint8Array;
}

interface PendingRead {
  start: number;
  length: number;
  done: Promise<void>;
}

/** Share local file reads across signature detection, tag parsing and the audio parser. */
export class FileReadAhead extends AbstractTokenizer {
  public readonly fileInfo;
  private readonly windowSize: number;
  // Keep both sides of a seek, e.g. the audio header while checking for trailing tags.
  private readonly windows: ReadWindow[] = [];
  private maxWindows = 2;
  // Windows being read ahead of the parser
  private readonly pending: PendingRead[] = [];
  private prefetchAfterLargeRead = false;

  public constructor(
    private readonly file: IRandomAccessTokenizer,
    maxBufferSize: number
  ) {
    super({ maxBufferSize });
    this.fileInfo = file.fileInfo;
    this.windowSize = Math.min(16 * 1024, maxBufferSize);
  }

  /**
   * Read the head and the tail of the file in parallel, and along with the first large consuming read,
   * such as a leading tag, the window following it. Independent local file reads overlap their latencies.
   * Call settle() before closing the file.
   * @param tailLength Length of the tail to read, e.g. to cover trailing tags
   */
  public prefetch(tailLength: number): void {
    const size = this.fileInfo.size;
    this.maxWindows = 3;
    this.prefetchAfterLargeRead = true;
    this.startRead(0, Math.min(this.windowSize, size));
    const tail = Math.min(tailLength, this.windowSize, size);
    if (size - tail >= this.windowSize) {
      this.startRead(size - tail, tail);
    }
  }

  /** Wait for the reads ahead of the parser to finish */
  public async settle(): Promise<void> {
    await Promise.all(this.pending.map(read => read.done));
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
    const count = await this.readAt(buffer, length, position, advance);
    if (advance) {
      this.position = position + count;
    }
    if (!mayBeLess && count < length) {
      throw new EndOfStreamError();
    }
    return count;
  }

  private startRead(start: number, length: number): void {
    const bytes = new Uint8Array(length);
    const read: PendingRead = { start, length, done: Promise.resolve() };
    read.done = this.file
      .peekBuffer(bytes, { position: start, mayBeLess: true })
      .then(
        count => this.addWindow({ start, bytes: bytes.subarray(0, count) }),
        () => {
          // Nothing waits for this read itself: a read of the same bytes reports the failure.
        }
      )
      .finally(() => this.pending.splice(this.pending.indexOf(read), 1));
    this.pending.push(read);
  }

  private addWindow(window: ReadWindow): void {
    if (this.windows.length === this.maxWindows) {
      this.windows.shift();
    }
    this.windows.push(window);
  }

  private contains(start: number, length: number, position: number, count: number): boolean {
    return position >= start && position + count <= start + length;
  }

  private async readAt(buffer: Uint8Array, length: number, position: number, advance: boolean): Promise<number> {
    if (length === 0) {
      return 0;
    }
    const pending = this.pending.find(read => this.contains(read.start, read.length, position, length));
    if (pending) {
      await pending.done;
    }
    for (const window of this.windows) {
      if (this.contains(window.start, window.bytes.length, position, length)) {
        const offset = position - window.start;
        buffer.set(window.bytes.subarray(offset, offset + length));
        return length;
      }
    }

    const available = this.fileInfo.size - position;
    if (length >= this.windowSize || length > available) {
      const next = position + length;
      if (this.prefetchAfterLargeRead && advance && next < this.fileInfo.size) {
        // A tag body is followed by the audio headers: read those along with it.
        // Only a read which consumes the bytes: a peek, like a frame count lookahead, reads them again.
        this.prefetchAfterLargeRead = false;
        this.startRead(next, Math.min(this.windowSize, this.fileInfo.size - next));
      }
      // Large reads go straight into the caller's buffer. The source establishes physical EOF.
      return this.file.peekBuffer(buffer, { length, position, mayBeLess: true });
    }
    const bytes = new Uint8Array(Math.min(this.windowSize, available));
    const count = await this.file.peekBuffer(bytes, { position, mayBeLess: true });
    this.addWindow({ start: position, bytes: bytes.subarray(0, count) });
    const copied = Math.min(count, length);
    buffer.set(bytes.subarray(0, copied));
    return copied;
  }
}
