import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseBuffer } from '../lib/index.js';
import type { ICommonTagsResult } from '../lib/type.js';
import { updateBuffer } from '../lib/write/index.js';
import { completePatch } from './helpers/common-tags.js';

const mp3 = () => Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);

async function write(patch: object, id3Version: 3 | 4, input: Uint8Array = mp3()) {
  const output = await updateBuffer(input, patch, { id3Version });
  return { output, parsed: await parseBuffer(output, { mimeType: 'audio/mpeg' }) };
}

describe('ID3v2.3 writing', () => {
  it('writes an ID3v2.3 header with UTF-16 text', async () => {
    const { output, parsed } = await write({ title: 'Ünïcödé 名前', artist: 'A' }, 3);
    expect(output[3]).toBe(3);
    expect(parsed.format.tagTypes).toContain('ID3v2.3');
    expect(parsed.common.title).toBe('Ünïcödé 名前');
  });

  it('writes UTF-16 text in ID3v2.3 whatever the text encoding option is', async () => {
    for (const id3TextEncoding of ['utf-8', 'utf-16'] as const) {
      const output = await updateBuffer(
        mp3(),
        { title: '名前', artists: ['A', 'B'] },
        { id3Version: 3, id3TextEncoding }
      );
      const { common, native } = await parseBuffer(output, { mimeType: 'audio/mpeg' });
      expect(output[3]).toBe(3);
      expect(common.title).toBe('名前');
      expect(common.artists).toEqual(['A', 'B']);
      // Encoding 1 with a byte order mark: UTF-16
      const frame = native['ID3v2.3'].length;
      expect(frame).toBeGreaterThan(0);
      const tit2 = output.findIndex(
        (_, i) => output[i] === 0x54 && output[i + 1] === 0x49 && output[i + 2] === 0x54 && output[i + 3] === 0x32
      );
      expect([...output.subarray(tit2 + 10, tit2 + 13)]).toEqual([1, 0xff, 0xfe]);
    }
  });

  // Fields which ID3v2.3 cannot hold as ID3v2.4 does
  const differs: Partial<Record<keyof ICommonTagsResult, string>> = {};

  for (const key of Object.keys(completePatch) as (keyof ICommonTagsResult)[]) {
    it(`reads ${key} back as from ID3v2.4`, async () => {
      const patch = { [key]: completePatch[key] };
      const v24 = await write(patch, 4);
      let v23: Awaited<ReturnType<typeof write>>;
      try {
        v23 = await write(patch, 3);
      } catch (error) {
        throw new Error(`${key}: ${(error as Error).message}`);
      }
      if (differs[key]) {
        return;
      }
      expect(v23.parsed.common[key], key).toEqual(v24.parsed.common[key]);
    });
  }

  it('edits an existing ID3v2.3 tag in place on request, and keeps its other frames', async () => {
    const first = await write({ title: 'Old', album: 'Kept' }, 3);
    const { output, parsed } = await write({ title: 'New' }, 3, first.output);
    expect(output[3]).toBe(3);
    expect(parsed.common.title).toBe('New');
    expect(parsed.common.album).toBe('Kept');
  });

  it('merges successive ID3v2.3 tags as the reader does, also with compressed frames', async () => {
    const tag = (title: string) => {
      const text = Uint8Array.of(0, ...Buffer.from(title, 'latin1'));
      const body = [0, 0, 0, text.length, ...deflateSync(text)];
      const frame = [...Buffer.from('TIT2'), 0, 0, 0, body.length, 0, 0x80, ...body];
      return [...Buffer.from('ID3'), 3, 0, 0, 0, 0, 0, frame.length, ...frame];
    };
    const input = Uint8Array.from([...tag('First'), ...tag('Second'), ...mp3()]);
    expect((await parseBuffer(input, { mimeType: 'audio/mpeg' })).common.title).toBe('Second');
    const { parsed } = await write({ album: 'New' }, 3, input);
    expect(parsed.common.title).toBe('Second');
    expect(parsed.common.album).toBe('New');
    expect(parsed.native['ID3v2.3'].filter(({ id }) => id === 'TIT2')).toHaveLength(1);
  });

  it('requires replaceId3 to change the version of a tag', async () => {
    const v24 = await write({ title: 'x' }, 4);
    await expect(updateBuffer(v24.output, { title: 'y' }, { id3Version: 3 })).rejects.toThrow(/replaceId3/);
    const v23 = await write({ title: 'x' }, 3);
    await expect(updateBuffer(v23.output, { title: 'y' })).rejects.toThrow(/Only ID3v2.4/);
  });
});
