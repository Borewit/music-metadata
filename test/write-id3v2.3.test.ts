import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { type ICommonTagsResult, parseBuffer, parseFile, type TagPatch, updateFile } from '../lib/index.js';
import { makeFrames } from '../lib/write/id3v2/frames.js';
import { updateBuffer } from '../lib/write/index.js';
import { completePatch } from './helpers/common-tags.js';
import { readSample } from './helpers/util.js';

const mp3 = () => Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);

async function write(patch: object, id3Version: 3 | 4, input: Uint8Array = mp3(), id3v23Separator = '/') {
  const output = await updateBuffer(input, patch, { id3Version, id3v23Separator });
  return { output, parsed: await parseBuffer(output, { mimeType: 'audio/mpeg' }, { id3v23Separator }) };
}

/** Written as another common field: the two ratios as gain and peak, publishers as labels */
const aliasFields: Record<string, keyof ICommonTagsResult> = {
  replayGainTrackGainRatio: 'replayGainTrackGain',
  replayGainTrackPeakRatio: 'replayGainTrackPeak',
  publishers: 'labels'
};
const aliases: string[] = Object.keys(aliasFields);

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

const sample = (name: string) => readSample(`${name}`);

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
        { id3Version: 3, id3v23Separator: '/', id3TextEncoding }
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
      const field = aliasFields[key] ?? key;
      expect(v23.parsed.common[field]).toBeDefined();
      expect(v23.parsed.common[field]).toEqual(v24.parsed.common[field]);
      if (field === key) {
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
    const output = await updateBuffer(await sample('wav/pcm16-fact.wav'), allFields, {
      id3Version: 3,
      id3v23Separator: '/'
    });
    const { common, native } = await parseBuffer(output, { mimeType: 'audio/wav' }, { id3v23Separator: '/' });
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

  it('replaces the performers of the involved people list, and keeps the production roles', async () => {
    const IPLS = { guitar: ['Alice'], producer: ['Bob'] };
    const { output, parsed } = await write({ native: { IPLS } }, 3);
    expect(parsed.common).toEqual({ 'performer:instrument': ['Alice (guitar)'], producers: ['Bob'] });
    const replaced = await write({ 'performer:instrument': ['Carol (drums)'] }, 3, output);
    expect(replaced.parsed.common).toEqual({ 'performer:instrument': ['Carol (drums)'], producers: ['Bob'] });
    const removed = await write({ 'performer:instrument': null }, 3, output);
    expect(removed.parsed.common).toEqual({ producers: ['Bob'] });
  });

  it('keeps the original year when the original date changes', async () => {
    const both = await write({ originalDate: '2001-05-06', originalYear: 1975 }, 3);
    const changed = await write({ originalDate: '2002-06-07' }, 3, both.output);
    expect(changed.parsed.common).toEqual({ originalDate: '2002-06-07', originalYear: 1975 });
    // The year which was written for the date follows it
    const { output } = await write({ originalDate: '2001-05-06' }, 3);
    const { common } = (await write({ originalDate: '2002-06-07' }, 3, output)).parsed;
    expect(common).toEqual({ originalDate: '2002-06-07', originalYear: 2002 });
  });

  it('keeps an original year of a user defined text frame when the original date changes', async () => {
    const { output } = await write({ native: { 'TXXX:originalyear': '1975' } }, 3);
    const { common } = (await write({ originalDate: '2002-06-07' }, 3, output)).parsed;
    expect(common).toEqual({ originalDate: '2002-06-07', originalYear: 1975 });
  });

  it('removes an original year which it cannot read', async () => {
    const { output } = await write({ originalYear: 1975 }, 3);
    output[19] = 0x20; // Grouping identity, in the header of the first frame
    expect((await write({ originalDate: null, originalYear: null }, 3, output)).parsed.common).toEqual({});
  });

  it('matches the roles of an involved people list without the spaces around them', async () => {
    const IPLS = Uint8Array.of(0, ...Buffer.from(' producer \0Alice\0guitar\0Bob\0'));
    const { output } = await write({ native: { IPLS } }, 3);
    const removed = await write({ 'performer:instrument': null }, 3, output);
    expect(removed.parsed.common).toEqual({ producers: ['Alice'] });
    const replaced = await write({ producers: ['Carol'] }, 3, output);
    expect(replaced.parsed.common.producers).toEqual(['Carol']);
  });

  it('removes an involved people list which only holds performers', async () => {
    const { output } = await write({ title: 'x', native: { IPLS: { guitar: ['Alice'] } } }, 3);
    const removed = await write({ 'performer:instrument': null }, 3, output);
    expect(removed.parsed.native['ID3v2.3'].map(({ id }) => id)).toEqual(['TIT2']);
  });

  it('rejects to edit an involved people list with frame flags', async () => {
    const { output } = await write({ native: { IPLS: { producer: ['Bob'] } } }, 3);
    output[19] = 0x20; // Grouping identity, in the header of the first frame
    await expect(write({ producers: ['Carol'] }, 3, output)).rejects.toThrow('Cannot edit flagged IPLS');
  });

  it('writes a user defined link without a description', async () => {
    const { parsed } = await write({ urls: [{ type: 'user', url: 'https://example.com/' }] }, 3);
    expect(parsed.native['ID3v2.3']).toEqual([{ id: 'WXXX', value: { description: '', url: 'https://example.com/' } }]);
  });

  it.each<[string, object, RegExp]>([
    ['several dates', { date: ['1999', '2000'] }, /ID3v2.3 date holds one value/],
    ['a year of five digits', { originalYear: 12345 }, /originalYear must be a four-digit year/],
    ['a frame of ID3v2.4', { native: { TMOO: 'Happy' } }, /TMOO requires ID3v2.4/],
    [
      'a lyrics content type of ID3v2.4',
      { native: { SYLT: { language: 'eng', contentType: 7, timeStampFormat: 2, syncText: [] } } },
      /Invalid synchronized lyrics/
    ]
  ])('rejects %s', async (_name, patch, message) => {
    await expect(write(patch, 3)).rejects.toThrow(message);
  });

  it('rejects an unknown version or text encoding', async () => {
    await expect(updateBuffer(mp3(), { title: 'x' }, { id3Version: 2 as 3 })).rejects.toThrow(
      'id3Version must be 3 or 4'
    );
    expect(() => makeFrames('TIT2', 'x', 'latin1' as 'utf-8')).toThrow('Unsupported ID3 text encoding: latin1');
  });

  it.each<[string, number, number[], RegExp]>([
    ['an unsynchronised tag', 0x80, [0, 0, 0, 0], /Cannot edit an unsynchronised ID3v2.3 tag/],
    ['a truncated extended header', 0x40, [0, 0], /Invalid ID3 extended header size/],
    ['an extended header of an invalid size', 0x40, [0, 0, 0, 5, 0, 0, 0, 0, 0], /Invalid ID3 extended header size/]
  ])('rejects to edit %s', async (_name, flags, body, message) => {
    const tag = Uint8Array.from([...Buffer.from('ID3'), 3, 0, flags, 0, 0, 0, body.length, ...body, ...mp3()]);
    await expect(write({ title: 'x' }, 3, tag)).rejects.toThrow(message);
  });

  it('does not carry over terms of use with UTF-8 text from ID3v2.4', async () => {
    const USER = Uint8Array.from([3, ...Buffer.from('engTerms')]);
    const input = await updateBuffer(mp3(), { native: { USER } });
    const output = await updateBuffer(input, { title: 'x' }, { id3Version: 3, replaceId3: true });
    expect(frames(output).map(({ id }) => id)).toEqual(['TIT2']);
  });

  it('keeps the other roles of an involved people list with a separator', async () => {
    const IPLS = Uint8Array.of(0, ...Buffer.from('producer/Alice/engineer/Bob'));
    const { output } = await write({ native: { IPLS } }, 3);
    const changed = await updateBuffer(output, { producers: ['Carol'] }, { id3Version: 3 });
    expect((await parseBuffer(changed)).common).toEqual({ producers: ['Carol'], engineers: ['Bob'] });
  });

  it('keeps the original year when the original date is removed', async () => {
    const { output } = await write({ originalYear: 1975 }, 3);
    expect((await write({ originalDate: null }, 3, output)).parsed.common).toEqual({ originalYear: 1975 });
    const both = await write({ originalDate: '2001-05-06', originalYear: 1975 }, 3);
    expect((await write({ originalDate: null }, 3, both.output)).parsed.common).toEqual({ originalYear: 1975 });
  });

  it.each([true, false])('reads the release date frame over a user defined one (first: %s)', async first => {
    const TDRL = '2020-06-29';
    const native = first ? { TDRL, 'TXXX:RELEASEDATE': '2020' } : { 'TXXX:RELEASEDATE': '2020', TDRL };
    expect((await write({ native }, 4)).parsed.common).toEqual({ releaseDate: TDRL });
  });

  it.each(['1999-02-29', '1999-13-01', 'May 1999'])('rejects the date %s', async date => {
    await expect(write({ date }, 3)).rejects.toThrow(/Invalid ID3v2.3 date/);
  });

  describe('id3v23Separator', () => {
    const lists = {
      artists: ['AC/DC', 'B'],
      albumArtist: 'AC/DC & B',
      albumArtists: ['AC/DC', 'B'],
      composers: ['C/D', 'E'],
      isrcs: ['F', 'G']
    };

    it('separates the values with it, and reads them back with it', async () => {
      const { output, parsed } = await write(lists, 3, mp3(), '; ');
      expect(parsed.common).toMatchObject(lists);
      expect(parsed.quality.warnings).toEqual([]);
      const tpe1 = frames(output).find(({ id }) => id === 'TPE1');
      expect(Buffer.from(tpe1?.body.subarray(3) ?? []).toString('utf16le')).toBe('AC/DC; B');
    });

    it.each(['artists', 'albumArtists', 'composers', 'isrcs'] as const)(
      'rejects several %s without a separator',
      async key => {
        const patch = { [key]: ['A', 'B'] };
        await expect(updateBuffer(mp3(), patch, { id3Version: 3 })).rejects.toThrow(/requires id3v23Separator/);
        await expect(write(patch, 3, mp3(), '')).rejects.toThrow(/requires id3v23Separator/);
        // ID3v2.4 does not need one
        expect((await parseBuffer(await updateBuffer(mp3(), patch))).common[key]).toEqual(['A', 'B']);
      }
    );

    it('writes one value whole without a separator', async () => {
      const { parsed } = await write({ artist: 'AC/DC', composers: ['C/D'] }, 3, mp3(), '');
      expect(parsed.common).toMatchObject({ artist: 'AC/DC', composers: ['C/D'] });
    });

    it('rejects a value of a list which contains the separator', async () => {
      await expect(write(lists, 3)).rejects.toThrow(/cannot contain the separator '\/'/);
      await expect(write({ artists: ['A; B', 'C'] }, 3, mp3(), '; ')).rejects.toThrow(/cannot contain the separator/);
    });

    it('keeps the stored artists when only the artist changes', async () => {
      const { output } = await write({ artists: ['A/B', 'C'] }, 3, mp3(), '; ');
      const { parsed } = await write({ artist: 'A/B feat. C' }, 3, output, '; ');
      expect(parsed.common.artist).toBe('A/B feat. C');
      expect(parsed.common.artists).toEqual(['A/B', 'C']);
    });

    it('keeps the stored artists as they are when there is no separator to write them with', async () => {
      const { output } = await write({ artists: ['A', 'B'] }, 3);
      const changed = await updateBuffer(output, { artist: 'A feat. B' }, { id3Version: 3 });
      const { common } = await parseBuffer(changed);
      expect(common.artist).toBe('A feat. B');
      expect(common.artists).toEqual(['A', 'B']);

      const band = await updateBuffer(mp3(), { artist: 'AC/DC' }, { id3Version: 3 });
      const again = await updateBuffer(band, { artist: 'AC/DC' }, { id3Version: 3 });
      expect(again).toEqual(band);
    });

    it('does not merge stored artists with NUL separators', async () => {
      const store = async (artists: string) =>
        (await write({ native: { TPE1: Uint8Array.of(0, ...Buffer.from(artists)) } }, 3)).output;
      const rename = async (input: Uint8Array, id3v23Separator?: string) =>
        (
          await parseBuffer(await updateBuffer(input, { artist: 'C' }, { id3Version: 3, id3v23Separator }), undefined, {
            id3v23Separator
          })
        ).common;
      expect(await rename(await store('A\0B'))).toMatchObject({ artist: 'C', artists: ['A', 'B'] });
      const input = await store('AC/DC\0B');
      await expect(rename(input)).rejects.toThrow(/requires id3v23Separator/);
      expect(await rename(input, '; ')).toMatchObject({ artist: 'C', artists: ['AC/DC', 'B'] });
    });

    it('separates the lists which were kept whole before only when it is set', async () => {
      const text = (value: string) => Uint8Array.of(0, ...Buffer.from(value, 'latin1'));
      const native = { TPE2: text('AC/DC'), TPE3: text('C/D'), 'TXXX:ALBUMARTISTS': 'E/F' };
      const output = await updateBuffer(mp3(), { native }, { id3Version: 3 });
      const { common } = await parseBuffer(output);
      expect(common).toMatchObject({ albumArtist: 'AC/DC', albumArtists: ['E/F'], conductors: ['C/D'] });
      const separated = await parseBuffer(output, undefined, { id3v23Separator: '/' });
      expect(separated.common).toMatchObject({ albumArtists: ['E', 'F'], conductors: ['C', 'D'] });
    });

    it.each([1, ';\0'])('rejects the separator %j', async separator => {
      const options = { id3Version: 3, id3v23Separator: separator as string } as const;
      await expect(updateBuffer(mp3(), { title: 'x' }, options)).rejects.toThrow(/id3v23Separator must be a string/);
    });

    it('is passed on when a file is updated', async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'id3v23-'));
      try {
        const file = path.join(directory, 'audio.mp3');
        await writeFile(file, mp3());
        await updateFile(file, { artists: ['AC/DC', 'B'] }, { id3Version: 3, id3v23Separator: '; ' });
        expect((await parseFile(file, { id3v23Separator: '; ' })).common.artists).toEqual(['AC/DC', 'B']);
      } finally {
        await rm(directory, { recursive: true });
      }
    });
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
    const { common } = await parseBuffer(input, { mimeType: 'audio/mpeg' }, { includePostHeaders: true });
    const output = await updateBuffer(input, common, { id3Version: 3, id3v23Separator: '/', replaceId3: true });
    const parsed = await parseBuffer(output, { mimeType: 'audio/mpeg' }, { includePostHeaders: true });
    expect(output[3]).toBe(3);
    expect(parsed.format.tagTypes).not.toContain('ID3v2.2');
    expect(parsed.common).toEqual(common);
  });

  it.each(['utf-8', 'utf-16'] as const)('replaces an ID3v2.4 tag with %s text', async id3TextEncoding => {
    const native = {
      TLEN: '1000',
      TOWN: 'Ünïcödé 名前',
      TDTG: '2026-12-14',
      PRIV: Uint8Array.from([...Buffer.from('owner\0'), 3, 0, 255])
    };
    const input = await updateBuffer(mp3(), { title: 'Old', native }, { id3TextEncoding });
    const options = { id3Version: 3, replaceId3: true } as const;
    const output = await updateBuffer(input, { title: 'New' }, options);
    const { common, native: read } = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(Object.keys(read)).toEqual(['ID3v2.3']);
    expect(common.title).toBe('New');
    const written = frames(output);
    expect(written.map(({ id }) => id).sort()).toEqual(['PRIV', 'TIT2', 'TLEN', 'TOWN']);
    expect(read['ID3v2.3'].find(({ id }) => id === 'TOWN')?.value).toBe('Ünïcödé 名前');
    expect(written.find(({ id }) => id === 'PRIV')?.body).toEqual(native.PRIV);
    for (const { id, body } of written.filter(({ id }) => id !== 'PRIV')) {
      expect(body[0], id).toBe(1);
    }
  });

  it.each([2, 3])('carries an object over from ID3v2.4 with text encoding %i', async encoding => {
    const text = (value: string) =>
      encoding === 3 ? Buffer.from(`${value}\0`) : Buffer.from(`${value}\0`, 'utf16le').swap16();
    const object = [0, 0, 1, 2, 3];
    const body = [encoding, ...Buffer.from('text/plain\0'), ...text('naam é'), ...text('名前'), ...object];
    const input = await updateBuffer(mp3(), { native: { GEOB: Uint8Array.from(body) } });
    const output = await updateBuffer(input, { title: 'x' }, { id3Version: 3, replaceId3: true });
    const { native } = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(native['ID3v2.3'].find(({ id }) => id === 'GEOB')?.value).toEqual({
      type: 'text/plain',
      filename: 'naam é',
      description: '名前',
      data: Uint8Array.from(object)
    });
  });

  it('replaces the tag of a real ID3v2.4 file', async () => {
    const input = await sample("mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");
    const { common } = await parseBuffer(input, { mimeType: 'audio/mpeg' }, { includePostHeaders: true });
    const options = { id3Version: 3, id3v23Separator: '; ', replaceId3: true } as const;
    const output = await updateBuffer(input, common, options);
    const parsed = await parseBuffer(
      output,
      { mimeType: 'audio/mpeg' },
      { includePostHeaders: true, id3v23Separator: '; ' }
    );
    expect(parsed.format.tagTypes).toEqual(['ID3v2.3']);
    expect(parsed.common).toEqual(common);
  });
});
