import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseBuffer, updateBuffer } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import { syncSafe } from '../lib/write/id3v2/frames.js';
import { samplePath } from './helpers/util.js';

const sample = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");
const input = await readFile(sample);
const payload = input.subarray(10 + syncSafe(input, 6));

const latin = (text: string) => Buffer.from(text, 'latin1');
const text = (value: string) => Buffer.concat([Buffer.of(0), latin(value)]);

/** Serato keeps its markers in a general encapsulated object, with bytes which need unsynchronisation. */
const geob = Buffer.concat([
  Buffer.of(0),
  latin('application/octet-stream\0\0Serato Markers2\0'),
  Buffer.of(1, 1, 0xff, 0xe0, 0xff, 0, 0xff)
]);
const priv = Buffer.concat([latin('TRAKTOR4\0'), Buffer.of(0xff, 0xfb, 0, 1, 2)]);
const wxxx = Buffer.concat([Buffer.of(0), latin('Shop\0https://example.org/shop')]);
const mcdi = Buffer.from(Array.from({ length: 804 }, (_, index) => index & 0xff));
const ufid = Buffer.concat([latin('http://example.org\0'), Buffer.of(1, 2, 3)]);

/** The frames which have no common field, by their ID3v2.4 identifier. */
const carried: [string, Buffer][] = [
  ['GEOB', geob],
  ['PRIV', priv],
  ['TLEN', text('201000')],
  ['MCDI', mcdi],
  ['UFID', ufid]
];

function frame(major: number, id: string, data: Uint8Array, flags = 0): Buffer {
  if (major === 2) {
    return Buffer.concat([latin(id), Buffer.of(data.length >> 16, data.length >> 8, data.length), data]);
  }
  const header = Buffer.alloc(10);
  header.write(id, 'latin1');
  if (major === 4) {
    UINT32SYNCSAFE.put(header, 4, data.length);
  } else {
    header.writeUInt32BE(data.length, 4);
  }
  header.writeUInt16BE(flags, 8);
  return Buffer.concat([header, data]);
}

function unsynchronise(data: Uint8Array): Buffer {
  return Buffer.from([...data].flatMap((byte, index) => (byte === 0xff && index < data.length ? [byte, 0] : [byte])));
}

function tag(major: number, body: Uint8Array, flags = 0): Buffer {
  const header = Buffer.from([73, 68, 51, major, 0, flags, 0, 0, 0, 0]);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body, payload]);
}

/** The frames of an ID3v2.4 tag, as written. */
function framesOf(data: Uint8Array): [string, Buffer][] {
  expect(data[3]).toBe(4);
  const end = 10 + syncSafe(data, 6);
  const frames: [string, Buffer][] = [];
  for (let offset = 10; offset < end && data[offset] !== 0; ) {
    const size = syncSafe(data, offset + 4);
    expect(data[offset + 8] | data[offset + 9]).toBe(0);
    frames.push([
      Buffer.from(data.subarray(offset, offset + 4)).toString('latin1'),
      Buffer.from(data.subarray(offset + 10, offset + 10 + size))
    ]);
    offset += 10 + size;
  }
  expect(Buffer.from(data.subarray(end))).toEqual(Buffer.from(payload));
  return frames;
}

const v22Ids: Record<string, string> = {
  GEOB: 'GEO',
  TLEN: 'TLE',
  MCDI: 'MCI',
  UFID: 'UFI'
};

describe('frames without a common field are carried over by replaceId3', () => {
  it.each([3, 4])('from ID3v2.%i', async major => {
    const source = tag(
      major,
      Buffer.concat([
        frame(major, 'TIT2', text('Old title')),
        frame(major, 'TALB', text('Old album')),
        ...carried.map(([id, data]) => frame(major, id, data))
      ])
    );
    const before = await parseBuffer(source);
    const output = await updateBuffer(
      source,
      { ...before.common, title: 'New title' },
      { replaceId3: true, padding: 0 }
    );
    const frames = framesOf(output);
    expect(frames.filter(([id]) => carried.some(([carriedId]) => carriedId === id))).toEqual(carried);
    const after = await parseBuffer(output);
    expect(after.common.title).toBe('New title');
    expect(after.common.album).toBe('Old album');
    // Replacing the tag again changes nothing
    expect(await updateBuffer(output, { ...after.common }, { replaceId3: true, padding: 0 })).toEqual(output);
  });

  it('from ID3v2.2, under the ID3v2.4 identifier', async () => {
    const legacy = carried.filter(([id]) => id in v22Ids);
    const source = tag(
      2,
      Buffer.concat([
        frame(2, 'TT2', text('Old title')),
        ...legacy.map(([id, data]) => frame(2, v22Ids[id], data)),
        // User-defined text is written through the custom tags, and no ID3v2.4 frame takes the body of the others
        frame(2, 'TXX', text('MY FIELD\0my value')),
        frame(2, 'CRM', Buffer.of(1, 2, 3)),
        frame(2, 'XYZ', Buffer.of(1, 2, 3))
      ])
    );
    const before = await parseBuffer(source);
    const output = await updateBuffer(source, { ...before.common }, { replaceId3: true, padding: 0 });
    expect(framesOf(output).filter(([id]) => id !== 'TIT2' && id !== 'TXXX')).toEqual(legacy);
    const after = await parseBuffer(output);
    expect(after.common.title).toBe('Old title');
    expect(after.common.customTags).toEqual([{ name: 'MY FIELD', value: 'my value' }]);
  });

  it('from ID3v2.2 identifiers in an ID3v2.3 tag, under the ID3v2.4 identifier', async () => {
    const frames = [frame(3, 'TP1\0', text('Artist')), frame(3, 'TLE\0', text('201000')), frame(3, 'GEO\0', geob)];
    const source = tag(3, Buffer.concat(frames));
    const { common } = await parseBuffer(source);
    const output = await updateBuffer(source, { ...common }, { replaceId3: true, padding: 0 });
    expect((await parseBuffer(output)).common).toStrictEqual(common);
    expect(common.artist).toBe('Artist');
    expect(framesOf(output)).toEqual(
      expect.arrayContaining([
        ['TLEN', text('201000')],
        ['GEOB', geob]
      ])
    );
  });

  it('from an unsynchronised ID3v2.3 tag with an extended header', async () => {
    const extendedHeader = Buffer.from([0, 0, 0, 6, 0, 0, 0, 0, 0, 0]);
    const body = Buffer.concat([
      extendedHeader,
      unsynchronise(Buffer.concat([frame(3, 'GEOB', geob), frame(3, 'PRIV', priv)]))
    ]);
    const output = await updateBuffer(tag(3, body, 0xc0), { title: 'Title' }, { replaceId3: true, padding: 0 });
    expect(framesOf(output)).toEqual([
      ['GEOB', geob],
      ['PRIV', priv],
      ['TIT2', Buffer.concat([Buffer.of(3), latin('Title')])]
    ]);
  });

  it('from ID3v2.4 frames which are unsynchronised and have a data length indicator', async () => {
    const length = Buffer.alloc(4);
    UINT32SYNCSAFE.put(length, 0, geob.length);
    const source = tag(
      4,
      Buffer.concat([
        frame(4, 'GEOB', unsynchronise(Buffer.concat([length, geob])), 3),
        frame(4, 'PRIV', unsynchronise(priv), 2)
      ])
    );
    expect(framesOf(await updateBuffer(source, {}, { replaceId3: true, padding: 0 }))).toEqual([
      ['GEOB', geob],
      ['PRIV', priv]
    ]);
  });

  it('removes the unsynchronisation of an ID3v2.4 tag once', async () => {
    const body = Buffer.concat([latin('OWNER\0'), Buffer.of(0xff, 0, 0xe0)]);
    const source = tag(4, frame(4, 'PRIV', unsynchronise(body)), 0x80);
    expect(framesOf(await updateBuffer(source, {}, { replaceId3: true, padding: 0 }))).toEqual([['PRIV', body]]);
  });

  it('does not carry what a common field holds, the ID3v2.3 only frames, or what it cannot decode', async () => {
    const source = tag(
      3,
      Buffer.concat([
        frame(3, 'TIT2', text('Title')),
        frame(3, 'TYER', text('2001')),
        frame(3, 'TDAT', text('0102')),
        frame(3, 'TORY', text('1999')),
        frame(3, 'TSIZ', text('1234')),
        frame(3, 'RVAD', Buffer.of(0, 16, 0, 1, 0, 1)),
        frame(3, 'EQUA', Buffer.of(16, 0, 1, 0, 1)),
        frame(3, 'IPLS', text('producer\0Someone')),
        frame(3, 'TXXX', text('MusicBrainz Album Id\0f5b6ed4a')),
        frame(3, 'TXXX', text('MY FIELD\0my value')),
        frame(3, 'UFID', Buffer.concat([latin('http://musicbrainz.org\0'), latin('8b0bb2c1')])),
        frame(3, 'PRIV', Buffer.concat([latin('PeakValue\0'), Buffer.of(1, 0, 0, 0)])),
        frame(3, 'COMM', Buffer.concat([Buffer.of(0), latin('eng\0A comment')])),
        frame(3, 'APIC', Buffer.concat([Buffer.of(0), latin('image/png\0'), Buffer.of(3, 0, 1, 2, 3)])),
        // Compressed, encrypted and grouped frames
        frame(3, 'GEOB', geob, 0x80),
        frame(3, 'GEOB', geob, 0x40),
        frame(3, 'GEOB', geob, 0x20),
        frame(3, 'PRIV', priv)
      ])
    );
    const output = await updateBuffer(source, { title: 'Title' }, { replaceId3: true, padding: 0 });
    expect(framesOf(output).map(([id]) => id)).toEqual(['PRIV', 'TIT2']);
    expect(framesOf(await updateBuffer(source, {}, { replaceId3: true, padding: 0 }))).toEqual([['PRIV', priv]]);
  });

  it('carries a UTF-16 text frame with a big endian byte order mark unchanged', async () => {
    const tlen = Buffer.of(1, 0xfe, 0xff, 0, 0x31);
    const output = await updateBuffer(tag(3, frame(3, 'TLEN', tlen)), {}, { replaceId3: true, padding: 0 });
    expect(framesOf(output)).toEqual([['TLEN', tlen]]);
    expect((await parseBuffer(output)).native['ID3v2.4']!.find(tag => tag.id === 'TLEN')?.value).toBe('1');
  });

  it('does not carry a text frame which cannot be decoded', async () => {
    const source = tag(3, Buffer.concat([frame(3, 'TLEN', Buffer.of(2, 0)), frame(3, 'MCDI', mcdi)]));
    expect(framesOf(await updateBuffer(source, {}, { replaceId3: true, padding: 0 }))).toEqual([['MCDI', mcdi]]);
  });

  it('does not carry a frame of a data length indicator only', async () => {
    const source = tag(4, Buffer.concat([frame(4, 'GEOB', Buffer.alloc(4), 1), frame(4, 'PRIV', priv)]));
    const output = await updateBuffer(source, {}, { replaceId3: true, padding: 0 });
    expect(framesOf(output)).toEqual([['PRIV', priv]]);
    // The tag which is written can be updated
    expect((await parseBuffer(await updateBuffer(output, { title: 'Title' }))).common.title).toBe('Title');
  });

  it('writes the synchronised lyrics of ID3v2.2 from the common lyrics on replacement', async () => {
    const lyrics = Buffer.concat([
      Buffer.of(0),
      latin('eng'),
      Buffer.of(2, 1),
      latin('\0Line\0'),
      Buffer.of(0, 0, 3, 232)
    ]);
    const source = tag(2, frame(2, 'SLT', lyrics));
    expect(framesOf(await updateBuffer(source, {}, { replaceId3: true, padding: 0 }))).toEqual([]);
    const { common } = await parseBuffer(source);
    const output = await updateBuffer(source, { lyrics: common.lyrics }, { replaceId3: true, padding: 0 });
    expect(framesOf(output).map(([id]) => id)).toEqual(['SYLT']);
    expect((await parseBuffer(output)).common.lyrics?.[0].syncText).toEqual([{ text: 'Line', timestamp: 1000 }]);
  });

  it('does not carry the URL frames, which the common links hold', async () => {
    const source = tag(3, Buffer.concat([frame(3, 'WXXX', wxxx), frame(3, 'WCOM', latin('https://example.org/buy'))]));
    expect(framesOf(await updateBuffer(source, {}, { replaceId3: true, padding: 0 }))).toEqual([]);
    const { common } = await parseBuffer(source);
    const output = await updateBuffer(source, { urls: common.urls }, { replaceId3: true, padding: 0 });
    expect(framesOf(output).map(([id]) => id)).toEqual(['WXXX', 'WCOM']);
    expect((await parseBuffer(output)).common.urls).toEqual([
      { type: 'user', url: 'https://example.org/shop', description: 'Shop' },
      { type: 'commercial', url: 'https://example.org/buy' }
    ]);
  });

  it('carries the frames before a frame which exceeds the tag', async () => {
    const truncated = frame(3, 'GEOB', geob);
    truncated.writeUInt32BE(geob.length + 100, 4);
    const output = await updateBuffer(
      tag(3, Buffer.concat([frame(3, 'PRIV', priv), truncated])),
      {},
      { replaceId3: true, padding: 0 }
    );
    expect(framesOf(output)).toEqual([['PRIV', priv]]);
  });

  it('lets the native patch replace or remove a carried frame', async () => {
    const source = tag(3, Buffer.concat(carried.map(([id, data]) => frame(3, id, data))));
    const output = await updateBuffer(
      source,
      { native: { GEOB: null, MCDI: null, TLEN: '1000' } },
      { replaceId3: true, padding: 0 }
    );
    const frames = framesOf(output);
    expect(frames.map(([id]) => id)).toEqual(['PRIV', 'TLEN', 'UFID']);
    const { native } = await parseBuffer(output);
    expect(native['ID3v2.4']!.find(tag => tag.id === 'TLEN')?.value).toBe('1000');
  });
});
