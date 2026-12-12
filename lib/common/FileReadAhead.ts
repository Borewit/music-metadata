import { type IRandomAccessTokenizer, type IReadChunkOptions, ReadAheadTokenizer } from 'strtok3';

const maxWindowSize = 16 * 1024;
// Covers the usual trailing tags: ID3v1, Lyrics3 and APEv2
const tailLength = 4096;

/**
 * Share local file reads across signature detection, tag parsing and the audio parser.
 * Reads the head and the tail of the file in parallel, and along with the first large consuming read,
 * such as a leading tag, the window following it. Independent local file reads overlap their latencies.
 * Close it before closing the file.
 */
export class FileReadAhead extends ReadAheadTokenizer {
  private readonly prefetchSize: number;
  private prefetchAfterLargeRead = true;

  public constructor(file: IRandomAccessTokenizer, maxBufferSize: number) {
    const windowSize = Math.min(maxWindowSize, maxBufferSize);
    super(file, { maxBufferSize, windowSize });
    this.prefetchSize = windowSize;
    const tail = Math.min(tailLength, windowSize, this.fileInfo.size);
    this.prefetch(0, windowSize);
    this.prefetch(this.fileInfo.size - tail, tail);
  }

  public async readBuffer(buffer: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    const length = options?.length ?? buffer.length;
    if (this.prefetchAfterLargeRead && length >= this.prefetchSize) {
      // A tag body is followed by the audio headers: read those along with it.
      // Only a read which consumes the bytes: a peek, like a frame count lookahead, reads them again.
      this.prefetchAfterLargeRead = false;
      this.prefetch((options?.position ?? this.position) + length, this.prefetchSize);
    }
    return super.readBuffer(buffer, options);
  }
}
