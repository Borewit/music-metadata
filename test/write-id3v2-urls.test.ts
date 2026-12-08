import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type IUrlTag, MediaFile, parseBuffer, parseFile, type TagPatch, updateBuffer } from '../lib/index.js';
import { encodeFrame, type Frame, makeFrames } from '../lib/write/id3v2/frames.js';

const samples = path.join(import.meta.dirname, 'samples');
const sample = (name: string) => readFile(path.join(samples, name));
const audio = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);

function syncSafe(data: Uint8Array, offset: number): number {
  return (data[offset] << 21) | (data[offset + 1] << 14) | (data[offset + 2] << 7) | data[offset + 3];
}

/** An ID3v2 tag of the given frames, followed by audio */
function tagged(frames: Frame[], major = 4): Buffer {
  const body = Buffer.concat(
    frames.map(frame => {
      if (major === 4) {
        return encodeFrame(frame);
      }
      const header = Buffer.alloc(10);
      header.write(frame.id, 'latin1');
      header.writeUInt32BE(frame.data.length, 4);
      return Buffer.concat([header, frame.data]);
    })
  );
  const header = Buffer.from([0x49, 0x44, 0x33, major, 0, 0, 0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) {
    header[9 - i] = (body.length >> (7 * i)) & 0x7f;
  }
  return Buffer.concat([header, body, audio]);
}

/** The frame IDs of a tag, read without the parser */
function frameIds(data: Uint8Array): string[] {
  const end = 10 + syncSafe(data, 6);
  const ids: string[] = [];
  for (let offset = 10; offset < end && data[offset] !== 0; offset += 10 + syncSafe(data, offset + 4)) {
    ids.push(Buffer.from(data.subarray(offset, offset + 4)).toString('latin1'));
  }
  return ids;
}

/** Each type of link, with the frame which holds it */
const links: [IUrlTag, string][] = [
  [{ type: 'commercial', url: 'https://shop.example.org/1' }, 'WCOM'],
  [{ type: 'commercial', url: 'https://shop.example.org/2' }, 'WCOM'],
  [{ type: 'audioFile', url: 'https://example.org/file' }, 'WOAF'],
  [{ type: 'audioSource', url: 'https://example.org/source' }, 'WOAS'],
  [{ type: 'radioStation', url: 'https://radio.example.org/' }, 'WORS'],
  [{ type: 'payment', url: 'https://pay.example.org/' }, 'WPAY'],
  [{ type: 'publisher', url: 'https://label.example.org/' }, 'WPUB'],
  [{ type: 'user', url: 'https://example.org/', description: 'Homepage' }, 'WXXX'],
  [{ type: 'user', url: 'https://example.org/lyrics', description: '' }, 'WXXX']
];
const urls = links.map(([link]) => link);
const urlFrames = links.flatMap(([link, id]) => makeFrames(id === 'WXXX' ? `WXXX:${link.description}` : id, link.url));

const source = tagged([
  ...makeFrames('TIT2', 'Title'),
  ...makeFrames('WOAR', 'https://artist.example.org/'),
  ...urlFrames,
  ...makeFrames('WCOP', 'https://license.example.org/'),
  ...makeFrames('TALB', 'Album')
]);

describe('links of ID3v2', () => {
  it.each([3, 4])('reads the URL frames of ID3v2.%i, apart from the website and the license', async major => {
    const { common } = await parseBuffer(
      tagged([...makeFrames('WOAR', 'https://artist.example.org/'), ...urlFrames], major)
    );
    expect(common.urls).toEqual(urls);
    expect(common.website).toBe('https://artist.example.org/');
    expect((await parseBuffer(tagged(makeFrames('TIT2', 'Title')))).common.urls).toBeUndefined();
  });

  it('writes them back as they were read', async () => {
    const { common } = await parseBuffer(source);
    const output = await updateBuffer(source, { urls: common.urls });
    expect(Buffer.from(output)).toEqual(source);
  });

  it('replaces the URL frames, in the place of the first one, and no other frame', async () => {
    const output = await updateBuffer(source, {
      urls: [
        { type: 'user', url: 'https://example.org/new', description: 'New' },
        { type: 'payment', url: 'https://pay.example.org/new' }
      ]
    });
    expect(frameIds(output)).toEqual(['TIT2', 'WOAR', 'WXXX', 'WPAY', 'WCOP', 'TALB']);
    const { common } = await parseBuffer(output);
    expect(common.urls).toEqual([
      { type: 'user', url: 'https://example.org/new', description: 'New' },
      { type: 'payment', url: 'https://pay.example.org/new' }
    ]);
    expect(common.website).toBe('https://artist.example.org/');
    expect(common.license).toBe('https://license.example.org/');
  });

  it.each(['wav/pcm16-fact.wav', 'aac/adts-mpeg4-2.aac'])('adds them to %s, which has no ID3v2 tag', async name => {
    const output = await updateBuffer(await sample(name), { urls });
    expect((await parseBuffer(output, { path: name })).common.urls).toEqual(urls);
  });

  it.each<[TagPatch['urls']]>([[null], [[]]])('removes them with %j', async value => {
    const output = await updateBuffer(source, { urls: value });
    expect(frameIds(output)).toEqual(['TIT2', 'WOAR', 'WCOP', 'TALB']);
    expect((await parseBuffer(output)).common.urls).toBeUndefined();
  });

  it('leaves the frames as they are without links in the patch', async () => {
    const output = await updateBuffer(source, { title: 'Title' });
    expect(Buffer.from(output)).toEqual(source);
  });

  it('removes them with replaceId3 when the patch holds none', async () => {
    const legacy = tagged(urlFrames, 3);
    expect((await parseBuffer(await updateBuffer(legacy, {}, { replaceId3: true }))).common.urls).toBeUndefined();
    const { common } = await parseBuffer(legacy);
    const upgraded = await updateBuffer(legacy, { urls: common.urls }, { replaceId3: true });
    expect((await parseBuffer(upgraded)).common.urls).toEqual(urls);
  });

  it('lets the native patch override the links', async () => {
    const output = await updateBuffer(source, { urls, native: { WPAY: null } });
    expect((await parseBuffer(output)).common.urls).toEqual(urls.filter(link => link.type !== 'payment'));
  });

  it.each<[string, unknown, string]>([
    ['no list', { type: 'user', url: 'https://example.org/' }, 'urls must be an array or null'],
    ['an unknown type', [{ type: 'homepage', url: 'https://example.org/' }], 'Each URL requires a type of'],
    ['a URL which is no string', [{ type: 'payment', url: 1 }], 'A URL must be a string of Latin-1 characters'],
    [
      'an empty URL of another type than user',
      [{ type: 'commercial', url: '' }],
      'A URL of type commercial cannot be empty'
    ],
    [
      'a URL with other than Latin-1',
      [{ type: 'payment', url: 'https://例え.jp/' }],
      'A URL must be a string of Latin-1'
    ],
    ['a URL with a null character', [{ type: 'payment', url: 'https://\0' }], 'A URL must be a string of Latin-1'],
    [
      'a description of another type',
      [{ type: 'payment', url: 'https://example.org/', description: 'Pay' }],
      'Only a URL of type user has a description'
    ],
    [
      'a description with a null character',
      [{ type: 'user', url: 'https://example.org/', description: 'a\0b' }],
      'A URL description must be a string'
    ],
    [
      'two links of a single type',
      [
        { type: 'publisher', url: 'a' },
        { type: 'publisher', url: 'b' }
      ],
      'Duplicate URL of type publisher'
    ],
    [
      'two links to the audio file',
      [
        { type: 'audioFile', url: 'a' },
        { type: 'audioFile', url: 'b' }
      ],
      'Duplicate URL of type audioFile'
    ],
    [
      'the same commercial link twice',
      [
        { type: 'commercial', url: 'a' },
        { type: 'commercial', url: 'a' }
      ],
      'Duplicate URL of type commercial'
    ],
    [
      'two user links of one description',
      [
        { type: 'user', url: 'a' },
        { type: 'user', url: 'b', description: '' }
      ],
      'Each URL of type user requires a different description'
    ]
  ])('rejects %s', async (_name, value, message) => {
    await expect(updateBuffer(source, { urls: value as TagPatch['urls'] })).rejects.toThrow(message);
  });

  it('writes the fields of a link as these were validated, also when given through accessors', async () => {
    let reads = 0;
    const changing = {
      type: 'user' as const,
      url: 'https://example.org/a',
      get description() {
        return reads++ === 0 ? 'A' : 'B';
      }
    };
    const output = await updateBuffer(source, {
      urls: [changing, { type: 'user', url: 'https://example.org/b', description: 'B' }]
    });
    expect((await parseBuffer(output)).common.urls).toEqual([
      { type: 'user', url: 'https://example.org/a', description: 'A' },
      { type: 'user', url: 'https://example.org/b', description: 'B' }
    ]);
  });

  it('reads the links of an ID3v2.2 tag, with the website and the license, and writes them to ID3v2.4', async () => {
    const frame = (id: string, body: string) => {
      const data = Buffer.from(body, 'latin1');
      return Buffer.concat([Buffer.from(id, 'latin1'), Buffer.from([0, 0, data.length]), data]);
    };
    const body = Buffer.concat([
      frame('TT2', '\0Title'),
      frame('WAR', 'https://artist.example.org/'),
      frame('WCM', 'https://shop.example.org/'),
      frame('WAF', 'https://example.org/file'),
      frame('WAS', 'https://example.org/source'),
      frame('WPB', 'https://label.example.org/'),
      frame('WXX', '\0Homepage\0https://example.org/'),
      frame('WCP', 'https://license.example.org/')
    ]);
    const legacy = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 2, 0, 0, 0, 0, body.length >> 7, body.length & 0x7f]),
      body,
      audio
    ]);
    const { common } = await parseBuffer(legacy);
    const legacyUrls = [
      { type: 'commercial', url: 'https://shop.example.org/' },
      { type: 'audioFile', url: 'https://example.org/file' },
      { type: 'audioSource', url: 'https://example.org/source' },
      { type: 'publisher', url: 'https://label.example.org/' },
      { type: 'user', url: 'https://example.org/', description: 'Homepage' }
    ];
    expect(common.urls).toEqual(legacyUrls);
    expect(common.website).toBe('https://artist.example.org/');
    expect(common.license).toBe('https://license.example.org/');

    const upgraded = await parseBuffer(await updateBuffer(legacy, { ...common }, { replaceId3: true }));
    expect(Object.keys(upgraded.native)).toEqual(['ID3v2.4']);
    expect(upgraded.common.urls).toEqual(legacyUrls);
    expect(upgraded.common.website).toBe('https://artist.example.org/');
    expect(upgraded.common.license).toBe('https://license.example.org/');
  });

  it('rejects them for a format which does not store ID3v2', async () => {
    const flac = await sample('flac/acoustid-fingerprint.flac');
    await expect(updateBuffer(flac, { urls })).rejects.toThrow('URL writing is only supported for ID3v2');
  });

  it('keeps them when MediaFile replaces an ID3v2.3 tag, and writes them only when they change', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-urls-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      await writeFile(target, tagged([...makeFrames('TIT2', 'Title'), ...urlFrames], 3));
      const file = await MediaFile.open(target);
      expect(file.metadata.common.urls).toEqual(urls);
      file.metadata.common.title = 'New title';
      await file.save({ replaceId3: true });
      const saved = await parseFile(target);
      expect(Object.keys(saved.native)).toEqual(['ID3v2.4']);
      expect(saved.common.urls).toEqual(urls);

      // A frame which another tagger wrote is not written again when the links did not change
      const stored = tagged([
        { id: 'WXXX', flags: 0, data: Buffer.from('\x01\xff\xfeA\x00\x00\x00https://a/', 'latin1') }
      ]);
      await writeFile(target, stored);
      const reopened = await MediaFile.open(target);
      expect(reopened.metadata.common.urls).toEqual([{ type: 'user', url: 'https://a/', description: 'A' }]);
      reopened.metadata.common.title = 'Next title';
      await reopened.save();
      expect((await readFile(target)).includes(Buffer.from('\xff\xfeA', 'latin1'))).toBe(true);

      // An edit is saved
      reopened.metadata.common.urls = [{ type: 'publisher', url: 'https://label.example.org/' }];
      await reopened.save();
      expect((await parseFile(target)).common.urls).toEqual(reopened.metadata.common.urls);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
