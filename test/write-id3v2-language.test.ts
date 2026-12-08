import { describe, expect, it } from 'vitest';
import { parseBuffer, updateBuffer } from '../lib/index.js';

const audio = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);

function frame(id: string, body: Uint8Array): Buffer {
  const header = Buffer.alloc(10);
  header.write(id, 0, 'ascii');
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

/** An ID3v2.3 tag with a comment, lyrics and synchronized lyrics which share one language field */
function file(language: string): Buffer {
  const header = Buffer.concat([Buffer.from([0]), Buffer.from(language, 'latin1')]);
  const timestamp = Buffer.from([0, 0, 3, 232]);
  const frames = Buffer.concat([
    frame('COMM', Buffer.concat([header, Buffer.from('\0A comment', 'latin1')])),
    frame('USLT', Buffer.concat([header, Buffer.from('\0A line', 'latin1')])),
    frame('SYLT', Buffer.concat([header, Buffer.from([2, 1]), Buffer.from('\0Sung\0', 'latin1'), timestamp]))
  ]);
  const size = Buffer.from([0, 0, (frames.length >>> 7) & 127, frames.length & 127]);
  return Buffer.concat([Buffer.from('ID3\x03\0\0', 'latin1'), size, frames, audio]);
}

describe('ID3v2 language of comments and lyrics', () => {
  it.each(['\0\0\0', 'en\0', '   '])('omits %j, which is no language code', async language => {
    const { native, common } = await parseBuffer(file(language), 'audio/mpeg');

    for (const { id, value } of native['ID3v2.3']) {
      expect(value, id).not.toHaveProperty('language');
    }
    expect(common.comments).toEqual([{ descriptor: '', text: 'A comment' }]);
    expect(common.lyrics?.map(entry => entry.language)).toEqual([undefined, undefined]);
  });

  it('keeps a three-letter language code', async () => {
    const { native, common } = await parseBuffer(file('nld'), 'audio/mpeg');

    expect(native['ID3v2.3'].map(tag => (tag.value as { language?: string }).language)).toEqual(['nld', 'nld', 'nld']);
    expect(common.comments).toEqual([{ language: 'nld', descriptor: '', text: 'A comment' }]);
  });

  it('writes the common tags of a tag without a language back', async () => {
    const { common } = await parseBuffer(file('\0\0\0'), 'audio/mpeg');

    const updated = await updateBuffer(file('\0\0\0'), common, { replaceId3: true });

    const result = await parseBuffer(updated, 'audio/mpeg');
    expect(result.common.comments?.map(comment => comment.text)).toEqual(['A comment']);
    expect(result.common.lyrics?.map(entry => entry.text ?? entry.syncText[0].text)).toEqual(['A line', 'Sung']);
  });
});
