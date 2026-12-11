import { EndOfStreamError, fromBuffer } from 'strtok3';
import { UINT16_BE } from 'token-types';
import { describe, expect, it, vi } from 'vitest';
import { FileReadAhead } from '../lib/common/FileReadAhead.js';

describe('local file read-ahead', () => {
  it('reuses both sides of a seek and keeps returned bytes independent', async () => {
    const data = Uint8Array.from({ length: 256 }, (_, index) => index);
    const source = fromBuffer(data);
    const peek = vi.spyOn(source, 'peekBuffer');
    const tokenizer = new FileReadAhead(source, 32);
    const buffer = new Uint8Array(3);

    await tokenizer.readBuffer(buffer, { position: 64 });
    buffer.fill(0);
    await tokenizer.peekBuffer(buffer, { position: 250 });
    expect(tokenizer.position).toBe(67);
    expect(await tokenizer.peekNumber(UINT16_BE)).toBe(0x4344);
    await tokenizer.readBuffer(buffer, { position: 64 });
    expect([...buffer]).toEqual([64, 65, 66]);
    expect(peek.mock.calls.map(([bytes]) => bytes.length)).toEqual([32, 6]);

    // A large tag body goes directly into its destination without evicting the lookahead.
    const body = new Uint8Array(128);
    await tokenizer.readBuffer(body, { position: 100 });
    expect(peek.mock.lastCall?.[0]).toBe(body);
    await tokenizer.readBuffer(buffer, { position: 252 });
    expect([...buffer]).toEqual([252, 253, 254]);
    expect(peek).toHaveBeenCalledTimes(3);
  });

  it('reads the head, the tail and the window after the first large read ahead of the parser', async () => {
    const data = Uint8Array.from({ length: 1024 }, (_, index) => index & 0xff);
    const source = fromBuffer(data);
    const peek = vi.spyOn(source, 'peekBuffer');
    const tokenizer = new FileReadAhead(source, 32);
    tokenizer.prefetch(16);
    // Both reads start at once, before the parser asks for any bytes.
    expect(peek.mock.calls.map(([, options]) => [options?.position, options?.length ?? 0])).toEqual([
      [0, 0],
      [1008, 0]
    ]);
    expect(peek.mock.calls.map(([bytes]) => bytes.length)).toEqual([32, 16]);

    const buffer = new Uint8Array(4);
    await tokenizer.readBuffer(buffer);
    expect([...buffer]).toEqual([0, 1, 2, 3]);
    await tokenizer.peekBuffer(buffer, { position: 1020 });
    expect([...buffer]).toEqual([252, 253, 254, 255]);
    expect(peek).toHaveBeenCalledTimes(2);

    // A large read also reads the window after it; a second large read does not.
    const body = new Uint8Array(100);
    await tokenizer.readBuffer(body, { position: 4 });
    await tokenizer.readBuffer(buffer);
    expect([...buffer]).toEqual([104, 105, 106, 107]);
    expect(peek).toHaveBeenCalledTimes(4);
    await tokenizer.readBuffer(body, { position: 200 });
    expect(peek).toHaveBeenCalledTimes(5);
    await tokenizer.settle();
  });

  it('does not read ahead after a large peek, such as a frame count lookahead', async () => {
    const source = fromBuffer(new Uint8Array(1024));
    const peek = vi.spyOn(source, 'peekBuffer');
    const tokenizer = new FileReadAhead(source, 32);
    tokenizer.prefetch(16);
    await tokenizer.peekBuffer(new Uint8Array(100), { position: 4 });
    expect(peek).toHaveBeenCalledTimes(3);
    await tokenizer.readBuffer(new Uint8Array(100), { position: 4 });
    expect(peek).toHaveBeenCalledTimes(5);
    await tokenizer.settle();
  });

  it('reports a failed read ahead when the parser reads those bytes', async () => {
    const source = fromBuffer(new Uint8Array(64));
    const failure = new Error('read failed');
    vi.spyOn(source, 'peekBuffer').mockRejectedValue(failure);
    const tokenizer = new FileReadAhead(source, 32);
    tokenizer.prefetch(16);
    await tokenizer.settle();
    await expect(tokenizer.readBuffer(new Uint8Array(4))).rejects.toBe(failure);
  });

  it('preserves short reads, token limits and the cursor at physical EOF', async () => {
    const source = fromBuffer(Uint8Array.of(10, 11, 12));
    source.fileInfo.size = 8;
    const tokenizer = new FileReadAhead(source, 2);
    const buffer = new Uint8Array(2);
    await expect(tokenizer.peekBuffer(buffer, { position: 2 })).rejects.toThrow(EndOfStreamError);
    expect(tokenizer.position).toBe(0);
    expect(await tokenizer.peekBuffer(buffer, { position: 2, mayBeLess: true })).toBe(1);
    await expect(tokenizer.readBuffer(buffer, { position: 2 })).rejects.toThrow(EndOfStreamError);
    expect(tokenizer.position).toBe(3);

    tokenizer.setPosition(0);
    await expect(tokenizer.readToken({ len: 3, get: () => 0 })).rejects.toThrow(/maxBufferSize/);
    expect(tokenizer.position).toBe(0);
    source.fileInfo.size = 1;
    expect(await tokenizer.readBuffer(buffer, { position: 1 })).toBe(2);
    expect([...buffer]).toEqual([11, 12]);
  });
});
