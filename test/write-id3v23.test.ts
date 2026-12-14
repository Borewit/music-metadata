import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { type ICommonTagsResult, parseBuffer, type TagPatch } from '../lib/index.js';
import { updateBuffer } from '../lib/write/index.js';
import { completePatch } from './helpers/common-tags.js';

const mp3 = () => Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);

async function write(patch: object, id3Version: 3 | 4, input: Uint8Array = mp3()) {
  const output = await updateBuffer(input, patch, { id3Version });
  return { output, parsed: await parseBuffer(output, { mimeType: 'audio/mpeg' }) };
}

/** Written as another common field: the two ratios as gain and peak, publishers as labels */
const aliases: string[] = ['replayGainTrackGainRatio', 'replayGainTrackPeakRatio', 'publishers'];

const allFields = {
  ...(Object.fromEntries(Object.entries(completePatch).filter(([key]) => !aliases.includes(key))) as TagPatch),
  title: 'Ünïcödé 名前 😀',
  // Longer than 127 bytes, where the frame size of ID3v2.3 differs from that of ID3v2.4
  longDescription: 'Lång'.repeat(60),
  customTags: [
    { name: 'CUSTOM Ä', value: 'één' },
    { name: 'CUSTOM Ä', value: 'a/b' }
  ],
  urls: [
    { type: 'user', description: 'Thuis ü', url: 'https://example.com/' },
    { type: 'commercial', url: 'https://example.org/' }
  ],
  chapters: [
    { id: 'a', title: 'Één', start: 0, end: 1, url: { url: 'https://example.com/1', description: 'ü' } },
    { id: 'b', title: 'Twee'.repeat(60), start: 1, end: 2.5, image: completePatch.picture[0] }
  ]
} satisfies TagPatch;

/** ID and body of each frame of the ID3v2.3 tag at the start of `data`, read without the parser */
function frames(data: Uint8Array): { id: string; body: Uint8Array }[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const end = 10 + ((data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9]);
  const result: { id: string; body: Uint8Array }[] = [];
  let offset = 10;
  while (offset < end && data[offset] !== 0) {
    const size = view.getUint32(offset + 4);
    const id = String.fromCharCode(...data.subarray(offset, offset + 4));
    result.push({ id, body: data.subarray(offset + 10, offset + 10 + size) });
    offset += 10 + size;
  }
  expect(offset).toBe(end);
  return result;
}

const sample = (name: string) => readFile(new URL(`./samples/${name}`, import.meta.url));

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

  for (const key of Object.keys(completePatch) as (keyof ICommonTagsResult)[]) {
    it(`reads ${key} back as it was written, and as from ID3v2.4`, async () => {
      const patch = { [key]: completePatch[key] };
      const v24 = await write(patch, 4);
      const v23 = await write(patch, 3);
      expect(v23.parsed.common[key]).toEqual(v24.parsed.common[key]);
      if (!aliases.includes(key)) {
        expect(v23.parsed.common).toMatchObject(patch);
      }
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

  it('reads all fields back from one tag', async () => {
    const { output, parsed } = await write(allFields, 3);
    expect(parsed.common).toMatchObject(allFields);
    // The writer separates values by NUL where ID3v2.3 defines no separator: the reader accepts it with a warning
    const warnings = parsed.quality.warnings.map(({ message }) => message);
    expect(warnings.filter(message => !message.endsWith('uses non standard null-separator.'))).toEqual([]);

    const written = frames(output);
    const ids = written.map(({ id }) => id);
    for (const id of ['TDRC', 'TDOR', 'TDRL', 'TIPL', 'TMCL', 'TMOO']) {
      expect(ids).not.toContain(id); // Added by ID3v2.4
    }
    expect(ids).toContain('TSST'); // Also added by ID3v2.4, but Picard writes it in ID3v2.3
    for (const { id, body } of written.filter(({ id }) => id.startsWith('T') || id === 'COMM')) {
      expect(body[0], id).toBeLessThanOrEqual(1); // ID3v2.3 has no other text encodings
    }
  });

  it('copies all fields from a parsed file to another file', async () => {
    const { parsed } = await write(allFields, 3);
    const copy = await write(parsed.common, 3);
    expect(copy.parsed.common).toEqual(parsed.common);
  });

  it('removes all fields', async () => {
    const { output } = await write(allFields, 3);
    const { parsed } = await write(Object.fromEntries(Object.keys(allFields).map(key => [key, null])), 3, output);
    expect(parsed.common).toEqual({});
  });

  it('reads all fields back from a WAV file', async () => {
    const output = await updateBuffer(await sample('wav/pcm16-fact.wav'), allFields, { id3Version: 3 });
    const { common, native } = await parseBuffer(output, { mimeType: 'audio/wav' });
    expect(native['ID3v2.3']).toBeDefined();
    expect(common).toMatchObject(allFields);
  });

  describe.each(['date', 'originalDate', 'releaseDate', 'recordingDate'] as const)('%s', key => {
    it.each(['1999', '1999-05', '1999-05-06', '1999-05-06T07:08', '1999-05-06T07:08:09', '1999-05-06T07:08:09Z'])(
      'writes, replaces and removes %s',
      async date => {
        const { output, parsed } = await write({ [key]: date }, 3);
        expect(parsed.common[key]).toBe(date);
        // No day, month or time of the earlier date is left
        expect((await write({ [key]: '2001' }, 3, output)).parsed.common[key]).toBe('2001');
        expect((await write({ [key]: null }, 3, output)).parsed.common).toEqual({});
      }
    );
  });

  it.each([
    { field: 'releaseDate', frame: 'TDRL', id3Version: 3 },
    { field: 'mood', frame: 'TMOO', id3Version: 3 },
    { field: 'releaseDate', frame: 'TXXX:RELEASEDATE', id3Version: 4 },
    { field: 'mood', frame: 'TXXX:MOOD', id3Version: 4 }
  ] as const)('replaces and removes $field read from $frame in ID3v2.$id3Version', async testCase => {
    const { field, frame, id3Version } = testCase;
    const value = frame.startsWith('TXXX') ? '2001' : Uint8Array.of(0, ...Buffer.from('2001'));
    const { output, parsed } = await write({ native: { [frame]: value } }, id3Version);
    expect(parsed.common[field]).toBe('2001');
    const replaced = await write({ [field]: '2002' }, id3Version, output);
    expect(replaced.parsed.native[`ID3v2.${id3Version}`].map(tag => tag.value)).toEqual(['2002']);
    expect((await write({ [field]: null }, id3Version, output)).parsed.common).toEqual({});
  });

  it.each(['1999-02-29', '1999-13-01', 'May 1999'])('rejects the date %s', async date => {
    await expect(write({ date }, 3)).rejects.toThrow(/Invalid ID3v2.3 date/);
  });

  it("rejects a '/' in one of several artists, which would be read as a separator", async () => {
    await expect(write({ artists: ['AC/DC', 'B'] }, 3)).rejects.toThrow(/cannot contain '\/'/);
  });

  it.each([
    'null-separator.id3v2.3',
    'id3v2.3-structured-txxx',
    'id3v2.3-credit-roles',
    'id3v2.3-recording-time',
    'id3v2.3-recording-explicit',
    'id3v2.3-extended-header-crc',
    'issue-406-geob',
    'chapters',
    "MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2",
    "Discogs - Beth Hart - Sinner's Prayer [id3v2.3]"
  ])('keeps the other fields of %s.mp3 when one is edited', async name => {
    const input = await sample(`mp3/${name}.mp3`);
    const before = await parseBuffer(input, { mimeType: 'audio/mpeg' });
    const { parsed } = await write({ album: 'New' }, 3, input);
    expect(parsed.common).toEqual({ ...before.common, album: 'New' });
    const others = (native: typeof parsed.native) => native['ID3v2.3'].filter(({ id }) => id !== 'TALB');
    expect(others(parsed.native)).toEqual(others(before.native));
  });

  it.each([
    'id3v2.2-credit-roles',
    'id3v2.2-lyrics-multiple',
    'id3v2.3-unsync-no-extended-header',
    'id3v2.3-credit-roles'
  ])('replaces the tag of %s.mp3 with replaceId3', async name => {
    const input = await sample(`mp3/${name}.mp3`);
    const { common } = await parseBuffer(input, { mimeType: 'audio/mpeg' });
    const output = await updateBuffer(input, common, { id3Version: 3, replaceId3: true });
    const parsed = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(output[3]).toBe(3);
    expect(parsed.format.tagTypes).not.toContain('ID3v2.2');
    expect(parsed.common).toEqual(common);
  });

  it('does not replace an ID3v2.4 tag by an ID3v2.3 tag', async () => {
    const { output } = await write({ title: 'x' }, 4);
    await expect(updateBuffer(output, { title: 'y' }, { id3Version: 3, replaceId3: true })).rejects.toThrow(
      /Cannot replace an ID3v2.4 tag/
    );
  });
});
