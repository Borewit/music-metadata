import { openAsBlob } from 'node:fs';
import { appendFile, copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  InvalidPatchError,
  parseBlob,
  UnsupportedFormatError,
  updateBlob,
  updateBuffer,
  WriteError
} from '../lib/index.js';
import { makeFlac } from './helpers/flac.js';
import { readSample, sampleFile } from './helpers/util.js';

async function toBlob(name: string, type = ''): Promise<Blob> {
  return new Blob([new Uint8Array(await readSample(name))], { type });
}

describe('updateBlob', () => {
  it.each([
    'mp3/id3v2.3.mp3',
    'flac/acoustid-fingerprint.flac',
    'ogg/audio.vorbis.ogg',
    'mp4/aac-faststart.m4a',
    'wav/alaw.wav',
    'asf/13 Thirty Dirty Birds.wma',
    'ape/monkeysaudio.ape'
  ])('writes the same as updateBuffer: %s', async name => {
    const blob = await toBlob(name, 'audio/test');
    const original = await blob.arrayBuffer();
    const patch = { title: 'New title 作品' };
    const options = name.endsWith('.mp3') ? { replaceId3: true } : {};
    const updated = await updateBlob(blob, patch, options);
    expect(updated).toBeInstanceOf(Blob);
    expect(updated.type).toBe('audio/test');
    expect(Buffer.from(await updated.arrayBuffer()).equals(await updateBuffer(blob, patch, options))).toBe(true);
    expect(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(original))).toBe(true);
    expect((await parseBlob(updated)).common.title).toBe(patch.title);
  });

  it('updates its own result', async () => {
    const first = await updateBlob(await toBlob('flac/acoustid-fingerprint.flac'), { title: 'One' });
    const second = await updateBlob(first, { album: 'Two' });
    expect((await parseBlob(second)).common).toMatchObject({ title: 'One', album: 'Two' });
  });

  it('does not read the audio', async () => {
    let bytesRead = 0;
    class CountingBlob extends Blob {
      arrayBuffer(): Promise<ArrayBuffer> {
        bytesRead += this.size;
        return super.arrayBuffer();
      }
      stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
        bytesRead += this.size;
        return super.stream();
      }
      slice(start?: number, end?: number, type?: string): Blob {
        const part = super.slice(start, end, type);
        const arrayBuffer = part.arrayBuffer.bind(part);
        part.arrayBuffer = () => {
          bytesRead += part.size;
          return arrayBuffer();
        };
        return part;
      }
    }
    const audio = new Uint8Array(4 * 1024 * 1024).fill(0x55);
    const blob = new CountingBlob([
      new Uint8Array(makeFlac({ comments: [{ key: 'TITLE', value: 'Original' }] })),
      audio
    ]);
    const updated = await updateBlob(blob, { title: 'Updated' });
    expect(updated.size).toBeGreaterThan(audio.length);
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThan(audio.length / 8);
  });

  it('rejects when the runtime leaves out a part of the Blob', async () => {
    const flac = makeFlac({ comments: [{ key: 'TITLE', value: 'Original' }] });
    const audio = 1024 * 1024;
    class LosingBlob extends Blob {
      slice(start?: number, end?: number, type?: string): Blob {
        const part = super.slice(start, end, type);
        return part.size < audio ? part : new Blob([]);
      }
    }
    const blob = new LosingBlob([new Uint8Array(flac), new Uint8Array(audio)]);
    await expect(updateBlob(blob, { title: 'Updated' })).rejects.toThrow(WriteError);
  });

  // Bun does not support a part of a file in a Blob
  it.skipIf('bun' in process.versions)('refers to the input: a file which changed since cannot be read', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'update-blob-'));
    try {
      const file = path.join(folder, 'a.flac');
      await copyFile(sampleFile('flac/acoustid-fingerprint.flac'), file);
      const updated = await updateBlob(await openAsBlob(file), { title: 'One' });
      expect((await parseBlob(updated)).common.title).toBe('One');
      await appendFile(file, 'changed');
      await expect(updated.arrayBuffer()).rejects.toThrow();
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  // As text, such an object has the 15 characters of '[object Object]'
  it.each([15, 4096])('rejects an object which resembles a Blob, with %i bytes of audio', async length => {
    const data = new Uint8Array([...makeFlac({ comments: [] }), ...new Uint8Array(length)]);
    const like = (bytes: Uint8Array): object => ({
      size: bytes.length,
      type: 'audio/flac',
      slice: (start: number, end: number) => like(bytes.slice(start, end)),
      arrayBuffer: async () => bytes.slice().buffer
    });
    await expect(updateBlob(like(data) as Blob, { title: 'a' })).rejects.toThrow('blob must be a Blob');
  });

  it('rejects other input, an invalid patch and an unsupported format', async () => {
    await expect(updateBlob(new Uint8Array(4) as unknown as Blob, {})).rejects.toThrow('blob must be a Blob');
    await expect(updateBlob(new Blob([]), { titel: 'a' } as object)).rejects.toThrow(InvalidPatchError);
    await expect(updateBlob(new Blob(['no audio']), { title: 'a' })).rejects.toThrow(UnsupportedFormatError);
  });
});
