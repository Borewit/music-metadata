import { fromBuffer, type IRandomAccessTokenizer } from 'strtok3';
import { describe, expect, it, vi } from 'vitest';
import { FileReadAhead } from '../lib/common/FileReadAhead.js';

const windowSize = 16 * 1024;
const tailLength = 4096;
const maxBufferSize = 1024 * 1024;

/** Position and length of each read from the source */
function spyOnReads(source: IRandomAccessTokenizer): () => [number | undefined, number][] {
  const peek = vi.spyOn(source, 'peekBuffer');
  return () => peek.mock.calls.map(([bytes, options]) => [options?.position, options?.length ?? bytes.length]);
}

describe('local file read-ahead', () => {
  const size = 8 * windowSize;
  const data = Uint8Array.from({ length: size }, (_, index) => index % 251);

  it('reads the head and the tail ahead of the parser', async () => {
    const source = fromBuffer(data);
    const reads = spyOnReads(source);
    const tokenizer = new FileReadAhead(source, maxBufferSize);
    // Both reads start at once, before the parser asks for any bytes.
    const prefetched = [
      [0, windowSize],
      [size - tailLength, tailLength]
    ];
    expect(reads()).toEqual(prefetched);

    const buffer = new Uint8Array(4);
    await tokenizer.readBuffer(buffer);
    expect(buffer).toEqual(data.slice(0, 4));
    await tokenizer.peekBuffer(buffer, { position: size - 4 });
    expect(buffer).toEqual(data.slice(size - 4));
    expect(reads()).toEqual(prefetched);
    await tokenizer.close();
  });

  it('reads the window after the first large read along with it', async () => {
    const source = fromBuffer(data);
    const reads = spyOnReads(source);
    const tokenizer = new FileReadAhead(source, maxBufferSize);
    const body = new Uint8Array(windowSize + 100);
    const end = 4 + body.length;

    // A large peek, such as a frame count lookahead, does not read ahead.
    await tokenizer.peekBuffer(body, { position: 4 });
    expect(reads()).toHaveLength(3);

    await tokenizer.readBuffer(body, { position: 4 });
    expect(body).toEqual(data.slice(4, end));
    expect(reads().slice(3)).toEqual([
      [end, windowSize],
      [4, body.length]
    ]);
    const buffer = new Uint8Array(4);
    await tokenizer.readBuffer(buffer);
    expect(buffer).toEqual(data.slice(end, end + 4));
    expect(reads()).toHaveLength(5);

    // A second large read does not read ahead.
    await tokenizer.readBuffer(body, { position: 3 * windowSize });
    expect(reads()).toHaveLength(6);
    await tokenizer.close();
  });

  it.each([0, 1, tailLength, windowSize + 1])('reads a file of %i bytes', async length => {
    const source = fromBuffer(data.subarray(0, length));
    const tokenizer = new FileReadAhead(source, maxBufferSize);
    const buffer = new Uint8Array(length);
    expect(await tokenizer.readBuffer(buffer)).toBe(length);
    expect(buffer).toEqual(data.slice(0, length));
    await tokenizer.close();
  });

  it('keeps its reads within a small buffer limit', async () => {
    const source = fromBuffer(data);
    const reads = spyOnReads(source);
    const tokenizer = new FileReadAhead(source, 32);
    await tokenizer.readBuffer(new Uint8Array(32));
    await tokenizer.close();
    expect(reads()).toEqual([
      [0, 32],
      [size - 32, 32],
      [32, 32]
    ]);
  });

  it('reports a failed read ahead when the parser reads those bytes', async () => {
    const source = fromBuffer(data);
    const failure = new Error('read failed');
    vi.spyOn(source, 'peekBuffer').mockRejectedValue(failure);
    const tokenizer = new FileReadAhead(source, maxBufferSize);
    await expect(tokenizer.readBuffer(new Uint8Array(4))).rejects.toBe(failure);
    await tokenizer.close();
  });
});
