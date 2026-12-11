import { describe, expect, it } from 'vitest';
import { parseBuffer } from '../lib/index.js';
import { updateBuffer } from '../lib/write/index.js';
import { completePatch } from './helpers/common-tags.js';

const mp3 = () => Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);

/** Frame ID and body of each top-level frame of the ID3v2.4 tag at the start of `data` */
function frames(data: Uint8Array): { id: string; body: Uint8Array }[] {
  const syncSafe = (offset: number) =>
    (data[offset] << 21) | (data[offset + 1] << 14) | (data[offset + 2] << 7) | data[offset + 3];
  const end = 10 + syncSafe(6);
  const result: { id: string; body: Uint8Array }[] = [];
  for (let offset = 10; offset + 10 <= end && data[offset] !== 0; ) {
    const size = syncSafe(offset + 4);
    result.push({
      id: String.fromCharCode(...data.subarray(offset, offset + 4)),
      body: data.subarray(offset + 10, offset + 10 + size)
    });
    offset += 10 + size;
  }
  return result;
}

/** Frames which start with a text encoding byte */
const textFrame = (id: string) => id.startsWith('T') || ['COMM', 'USLT', 'SYLT', 'WXXX', 'MVNM', 'MVIN'].includes(id);

const extra = {
  title: 'Ünïcödé 名前 😀',
  // A frame which the reader does not split into values
  subtitles: ['Eén', 'Twee'],
  customTags: [{ name: 'CUSTOM ÄÖ', value: 'één' }],
  urls: [{ type: 'user' as const, description: 'Thuis ü', url: 'https://example.com/' }],
  chapters: [{ title: 'Hoofdstuk één', start: 0, end: 1000, timeScale: 1000 }]
};

describe('ID3v2.4 text in UTF-16', () => {
  it('reads every common field back as from UTF-8', async () => {
    const patch = { ...completePatch, ...extra };
    const utf8 = await updateBuffer(mp3(), patch);
    const utf16 = await updateBuffer(mp3(), patch, { id3TextEncoding: 'utf-16' });
    const [expected, actual] = await Promise.all(
      [utf8, utf16].map(output => parseBuffer(output, { mimeType: 'audio/mpeg' }))
    );
    expect(actual.common).toEqual(expected.common);
    expect(actual.quality.warnings).toEqual(expected.quality.warnings);
    // Nothing of the byte order marks ends up in the values
    expect(JSON.stringify(actual.common)).not.toContain('﻿');

    const written = frames(utf16).filter(frame => textFrame(frame.id));
    expect(written.length).toBeGreaterThan(50);
    for (const frame of written) {
      expect(frame.body[0], frame.id).toBe(1);
      // A language code precedes the text of a comment and of lyrics, two format bytes that of synchronised lyrics
      const text = ['COMM', 'USLT'].includes(frame.id) ? 4 : frame.id === 'SYLT' ? 6 : 1;
      expect([...frame.body.subarray(text, text + 2)], frame.id).toEqual([0xff, 0xfe]);
    }
    // A picture with a description has its description in UTF-16
    const picture = frames(utf16).find(frame => frame.id === 'APIC');
    expect(picture?.body[0]).toBe(expected.common.picture?.[0].description ? 1 : 0);
  });

  it('reads the frames it wrote back when the tag is updated again', async () => {
    const options = { id3TextEncoding: 'utf-16' as const };
    const first = await updateBuffer(mp3(), { producers: ['Alice'], engineers: ['Bob'], artists: ['A', 'B'] }, options);
    // Replacing one role reads the other roles back, and the artist list is read back when only the artist changes
    const second = await updateBuffer(first, { engineers: ['Carol'], artist: 'A' }, options);
    const { common } = await parseBuffer(second, { mimeType: 'audio/mpeg' });
    expect(common.producers).toEqual(['Alice']);
    expect(common.engineers).toEqual(['Carol']);
    expect(common.artists).toEqual(['A', 'B']);
  });

  it('reads each UTF-16 string of a frame with its own byte order mark', async () => {
    const utf16 = (text: string, bigEndian: boolean) => {
      const bytes = Buffer.from(text, 'utf16le');
      return bigEndian ? bytes.swap16() : bytes;
    };
    const frame = (body: Buffer) => {
      const header = Buffer.from('TIT3\0\0\0\0\0\0');
      header[7] = body.length;
      return Buffer.concat([header, body]);
    };
    const tag = (body: Buffer) =>
      Uint8Array.from([...Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, body.length]), ...body, ...mp3()]);
    const le = Buffer.from([0xff, 0xfe]);
    const be = Buffer.from([0xfe, 0xff]);
    // A byte order mark before each string, as TagLib and mutagen write it
    const each = frame(
      Buffer.concat([Buffer.of(1), le, utf16('Eén', false), Buffer.alloc(2), le, utf16('Twee', false)])
    );
    // One big endian byte order mark, which the second string inherits
    const once = frame(Buffer.concat([Buffer.of(1), be, utf16('Eén', true), Buffer.alloc(2), utf16('Twee', true)]));
    for (const body of [each, once]) {
      const { common } = await parseBuffer(tag(body), { mimeType: 'audio/mpeg' });
      expect(common.subtitles).toEqual(['Eén\0Twee']);
    }
  });

  it('replaces a WXXX frame with a UTF-16 description followed by a Latin-1 URL of odd length', async () => {
    // Encoding 2 (UTF-16 big endian without a byte order mark) for the description 'A'
    const body = Buffer.concat([Buffer.of(2, 0, 0x41, 0, 0), Buffer.from('https://example.com', 'latin1')]);
    const header = Buffer.from('WXXX\0\0\0\0\0\0');
    header[7] = body.length;
    const input = Uint8Array.from([
      ...Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 10 + body.length]),
      ...header,
      ...body,
      ...mp3()
    ]);
    const output = await updateBuffer(input, { native: { 'WXXX:A': 'https://example.org/' } });
    const { common } = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(common.urls).toEqual([{ type: 'user', description: 'A', url: 'https://example.org/' }]);
  });

  it('keeps UTF-8 by default', async () => {
    const output = await updateBuffer(mp3(), { title: 'Ünïcödé' });
    expect(frames(output).find(frame => frame.id === 'TIT2')?.body[0]).toBe(3);
  });

  it('rejects an unknown encoding', async () => {
    await expect(updateBuffer(mp3(), { title: 'x' }, { id3TextEncoding: 'latin1' as 'utf-8' })).rejects.toThrow(
      /id3TextEncoding/
    );
  });
});
