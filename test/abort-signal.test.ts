import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromFile, type ITokenizer } from 'strtok3';
import { describe, expect, it } from 'vitest';
import { parseBlob, parseBuffer, parseFile, parseFromTokenizer, parseStream, parseWebStream } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const sample = (name: string) => path.join(samplePath, name);
const reason = new Error('No longer needed');

/** Call `onRead` before each read of a tokenizer */
function watchReads(tokenizer: ITokenizer, onRead: (count: number) => void): void {
  let count = 0;
  for (const method of ['readBuffer', 'peekBuffer'] as const) {
    const read = tokenizer[method].bind(tokenizer);
    tokenizer[method] = (...args) => {
      onRead(++count);
      return read(...args);
    };
  }
}

describe('IOptions.signal', () => {
  it('rejects when the signal is already aborted', async () => {
    const options = { signal: AbortSignal.abort(reason) };
    const file = sample('mp3/chapters.mp3');
    const data = await readFile(file);
    await expect(parseFile('does-not-exist.mp3', options)).rejects.toBe(reason);
    await expect(parseBuffer(data, undefined, options)).rejects.toBe(reason);
    await expect(parseBlob(new Blob([data]), options)).rejects.toBe(reason);
    await expect(parseStream(Readable.from([data]), undefined, options)).rejects.toBe(reason);
    await expect(parseWebStream(new Blob([data]).stream(), undefined, options)).rejects.toBe(reason);
  });

  it('stops the scan of a file', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'abort-'));
    try {
      const file = path.join(directory, 'audio.mp3');
      const frame = Buffer.alloc(417);
      frame.set([255, 251, 144, 196]);
      await writeFile(file, Buffer.concat(new Array<Buffer>(50_000).fill(frame)));
      const controller = new AbortController();
      const result = parseFile(file, {
        duration: true,
        signal: controller.signal,
        // Called when the first frame is read
        observer: () => controller.abort(reason)
      });
      await expect(result).rejects.toBe(reason);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it.each([
    'mp3/chapters.mp3',
    'mp4/chapters-nero.m4b',
    'asf/issue-2729.wma',
    'ogg/short.ogv',
    'flac/a kind of magic.flac'
  ])('rejects with the reason at whichever read of %s it is aborted', async name => {
    const run = async (abortAt: number) => {
      const tokenizer = await fromFile(sample(name));
      const controller = new AbortController();
      let reads = 0;
      watchReads(tokenizer, count => {
        reads = count;
        if (count === abortAt) {
          controller.abort(reason);
        }
      });
      try {
        const options = { duration: true, includeChapters: true, signal: controller.signal };
        await parseFromTokenizer(tokenizer, options);
        return { reads };
      } catch (error) {
        return { reads, error };
      } finally {
        await tokenizer.close();
      }
    };
    const { reads, error } = await run(-1);
    expect(error).toBeUndefined();
    for (const abortAt of new Set([1, 2, 3, Math.ceil(reads / 2), reads - 1, reads])) {
      expect((await run(abortAt)).error, `read ${abortAt} of ${reads}`).toBe(reason);
    }
  });

  it('parses as usual and leaves no listener on a signal which is not aborted', async () => {
    const { signal } = new AbortController();
    let listeners = 0;
    const { addEventListener, removeEventListener } = signal;
    signal.addEventListener = (...args: Parameters<typeof addEventListener>) => {
      listeners++;
      return addEventListener.apply(signal, args);
    };
    signal.removeEventListener = (...args: Parameters<typeof removeEventListener>) => {
      listeners--;
      return removeEventListener.apply(signal, args);
    };
    const file = sample('mp3/chapters.mp3');
    expect((await parseFile(file, { signal })).common).toEqual((await parseFile(file)).common);
    expect(listeners).toBe(0);
  });
});
