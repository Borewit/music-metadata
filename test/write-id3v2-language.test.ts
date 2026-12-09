import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuffer, updateBuffer } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const mp3 = () => readFile(path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"));

/** The language bytes of each frame with the given id: the 3 bytes behind the text encoding. */
function languages(data: Uint8Array, id: string): string[] {
  const bytes = Buffer.from(data);
  const end = 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]);
  const found: string[] = [];
  for (let offset = 10; offset + 10 <= end && bytes[offset] !== 0; ) {
    const size = (bytes[offset + 4] << 21) | (bytes[offset + 5] << 14) | (bytes[offset + 6] << 7) | bytes[offset + 7];
    if (bytes.toString('latin1', offset, offset + 4) === id) {
      found.push(bytes.toString('latin1', offset + 11, offset + 14));
    }
    offset += 10 + size;
  }
  return found;
}

/** ID3v2.4 asks for XXX when the language of a comment or lyrics is not known. */
describe('an unknown ID3v2 language', () => {
  it('is written as XXX, and read as no language', async () => {
    const data = await updateBuffer(await mp3(), {
      comments: [{ text: 'Comment' }],
      lyrics: [{ text: 'Plain' }, { contentType: 1, timeStampFormat: 2, syncText: [{ text: 'Line', timestamp: 0 }] }]
    });
    expect(languages(data, 'COMM')).toEqual(['XXX']);
    expect(languages(data, 'USLT')).toEqual(['XXX']);
    expect(languages(data, 'SYLT')).toEqual(['XXX']);
    const { common } = await parseBuffer(data);
    expect(common.comments).toEqual([{ descriptor: '', text: 'Comment' }]);
    expect(common.lyrics?.map(lyrics => lyrics.language)).toEqual([undefined, undefined]);
  });

  it('is not written in place of a known language', async () => {
    const data = await updateBuffer(await mp3(), { comments: [{ language: 'nld', text: 'Opmerking' }] });
    expect(languages(data, 'COMM')).toEqual(['nld']);
    expect((await parseBuffer(data)).common.comments).toEqual([{ language: 'nld', descriptor: '', text: 'Opmerking' }]);
  });

  it.each(['XXX', 'xxx'])('is read from %s as no language', async language => {
    const data = await updateBuffer(await mp3(), { native: { COMM: [{ language, descriptor: '', text: 'Comment' }] } });
    expect((await parseBuffer(data)).common.comments).toEqual([{ descriptor: '', text: 'Comment' }]);
  });

  it('keeps a comment from an ID3v1 tag without a language when it is written back', async () => {
    const input = new Uint8Array(await readFile(path.join(samplePath, 'aac/id3v1.aac')));
    const { common } = await parseBuffer(input);
    expect(common.comments).toEqual([{ text: 'ID3v1 comment' }]);
    const written = await parseBuffer(await updateBuffer(input, common));
    // An ID3v2 comment always holds a descriptor, empty here
    expect(written.common.comments).toEqual([{ descriptor: '', text: 'ID3v1 comment' }]);
  });
});
