import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type ICommonTagsResult, parseBuffer, type TagPatch, updateBuffer } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const samples = samplePath;
const sample = (name: string) => readFile(path.join(samples, name));

type Field = keyof ICommonTagsResult & keyof TagPatch;
/** Native field which is read into the common field, the common field, a value to write, how it reads back, and the earlier value */
type Alias = [native: string, field: Field, value: unknown, read?: unknown, stale?: string];

const formats: [name: string, file: string, aliases: Alias[]][] = [
  [
    'ID3v2.4',
    "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [no-tags].V4.mp3",
    [
      ['TDRV', 'date', '2020-01-02'],
      ['TXXX:DISCOGS_RELEASED', 'date', '2020-01-02'],
      ['TXXX:DISCOGS_DATE', 'originalDate', '2020-01-02'],
      ['TORY', 'originalYear', 2020, 2020, '1999'],
      ['TXXX:STYLE', 'genres', ['Rock', 'Blues']],
      ['TXXX:DISCOGS_LABEL', 'labels', ['Label']],
      ['TXXX:DISCOGS_CATALOG', 'catalogNumber', ['CAT 1']],
      ['TXXX:CATALOGID', 'catalogNumber', ['CAT 1']],
      ['TXXX:RELEASECOUNTRY', 'releaseCountry', 'NL'],
      ['TXXX:DISCOGS_COUNTRY', 'releaseCountry', 'NL'],
      ['TXXX:ISRC', 'isrcs', ['NLABC2400001']],
      ['TXXX:ACOUSTID_ID', 'acoustId', 'b5d5c9a1']
    ]
  ],
  [
    'Vorbis comment',
    'flac/acoustid-fingerprint.flac',
    [
      ['ALBUM ARTIST', 'albumArtist', 'Artist'],
      ['DISCOGS_RELEASED', 'date', '2020-01-02'],
      ['DISCOGS_DATE', 'originalDate', '2020-01-02'],
      ['UNSYNCEDLYRICS', 'lyrics', [{ text: 'Words' }], [expect.objectContaining({ text: 'Words' })]],
      ['STYLE', 'genres', ['Rock', 'Blues']],
      ['ORGANIZATION', 'labels', ['Label']],
      ['PUBLISHER', 'labels', ['Label']],
      ['DISCOGS_LABEL', 'labels', ['Label']],
      ['DISCOGS_CATALOG', 'catalogNumber', ['CAT 1']],
      ['CATALOGID', 'catalogNumber', ['CAT 1']],
      ['DISCOGS_COUNTRY', 'releaseCountry', 'NL'],
      ['INITIALKEY', 'key', '8A']
    ]
  ],
  [
    'MP4',
    'mp4/aac-faststart.m4a',
    [
      ['----:com.apple.iTunes:Band', 'albumArtist', 'Artist'],
      ['----:com.apple.iTunes:NOTES', 'comments', [{ text: 'Comment' }]],
      ['----:com.apple.iTunes:ALBUMARTISTSORT', 'albumArtistSort', 'Artist, The']
    ]
  ]
];

describe('a written common field does not read back from another native field', () => {
  for (const [format, file, aliases] of formats) {
    describe(format, () => {
      it.each(aliases)('%s, read as %s', async (native, field, value, read = value, stale = 'stale') => {
        const tagged = await updateBuffer(await sample(file), { [field]: null, native: { [native]: stale } });
        expect((await parseBuffer(tagged, { path: file })).common[field]).toBeDefined();
        const changed = await updateBuffer(tagged, { [field]: value });
        expect((await parseBuffer(changed, { path: file })).common[field]).toEqual(read);
        const removed = await updateBuffer(tagged, { [field]: null });
        expect((await parseBuffer(removed, { path: file })).common[field]).toBeUndefined();
      });
    });
  }

  describe('the grouping (GRP1) and the peak level (private frame of the owner PeakValue) of an ID3v2.4 tag', () => {
    const frame = (id: string, body: string) => {
      const data = Buffer.from(body, 'latin1');
      return Buffer.concat([Buffer.from(id), Buffer.from([0, 0, 0, data.length, 0, 0]), data]);
    };
    const frames = Buffer.concat([
      frame('GRP1', '\x03Old'),
      frame('PRIV', 'PeakValue\0\x2a\0\0\0'),
      frame('PRIV', 'Other\0data')
    ]);
    const tagged = Buffer.concat([
      Buffer.from('ID3\x04\0\0\0\0\0', 'latin1'),
      Buffer.from([frames.length]),
      frames,
      Buffer.from([255, 251, 144, 196]),
      Buffer.alloc(413)
    ]);
    const read = async (data: Uint8Array) => {
      const { common, native } = await parseBuffer(data, 'audio/mpeg');
      const frames = native['ID3v2.4'].map(tag =>
        tag.id === 'PRIV' ? `PRIV:${(tag.value as { owner_identifier: string }).owner_identifier}` : tag.id
      );
      return { grouping: common.grouping, peakLevel: common.peakLevel, frames };
    };

    it('are read', async () => {
      expect(await read(tagged)).toEqual({
        grouping: 'Old',
        peakLevel: 42,
        frames: ['GRP1', 'PRIV:PeakValue', 'PRIV:Other']
      });
    });

    it('are replaced', async () => {
      expect(await read(await updateBuffer(tagged, { grouping: 'New', peakLevel: 7 }))).toEqual({
        grouping: 'New',
        peakLevel: 7,
        frames: ['PRIV:Other', 'PRIV:PeakLevel', 'TIT1']
      });
    });

    it('are removed, leaving the private frame of another owner', async () => {
      expect(await read(await updateBuffer(tagged, { grouping: null, peakLevel: null }))).toEqual({
        grouping: undefined,
        peakLevel: undefined,
        frames: ['PRIV:Other']
      });
    });
  });

  describe.each(['flac/acoustid-fingerprint.flac', 'picard/home_id3v2.4.mp3', 'mp4/aac-faststart.m4a'])(
    'the deprecated publishers of %s',
    file => {
      const labelsOf = async (data: Uint8Array) => (await parseBuffer(data, { path: file })).common.labels;

      it('are written as labels', async () => {
        const tagged = await updateBuffer(await sample(file), { publishers: ['Publisher'] });
        expect(await labelsOf(tagged)).toEqual(['Publisher']);
        expect(await labelsOf(await updateBuffer(tagged, { publishers: null }))).toBeUndefined();
      });

      it('give way to labels', async () => {
        const tagged = await updateBuffer(await sample(file), { publishers: ['Publisher'], labels: ['Label'] });
        expect(await labelsOf(tagged)).toEqual(['Label']);
      });
    }
  );

  it('writes the publishers of a Vorbis comment to LABEL, in place of PUBLISHER', async () => {
    const file = 'flac/acoustid-fingerprint.flac';
    const stored = await updateBuffer(await sample(file), { native: { PUBLISHER: ['Stored'] } });
    const { native } = await parseBuffer(await updateBuffer(stored, { publishers: ['Publisher'] }), { path: file });
    const ids = native.vorbis.filter(tag => tag.id === 'PUBLISHER' || tag.id === 'LABEL');
    expect(ids).toEqual([{ id: 'LABEL', value: 'Publisher' }]);
  });

  it('reads a Vorbis description back as it is written, apart from the comments', async () => {
    const file = 'flac/acoustid-fingerprint.flac';
    const patch = { comments: [{ text: 'Comment' }], description: ['Description'] };
    const tagged = await updateBuffer(await sample(file), patch);
    const { common, native } = await parseBuffer(tagged, { path: file });
    expect(common.description).toEqual(['Description']);
    expect(common.comments).toEqual([{ text: 'Comment' }]);
    expect(native.vorbis.filter(tag => tag.id === 'DESCRIPTION').map(tag => tag.value)).toEqual(['Description']);

    // A change or removal of the comments leaves the description, which may hold application data
    for (const comments of [[{ text: 'Other' }], null]) {
      const { common } = await parseBuffer(await updateBuffer(tagged, { comments }), { path: file });
      expect(common.description).toEqual(['Description']);
    }
    expect((await parseBuffer(await updateBuffer(tagged, { description: null }), { path: file })).common).toMatchObject(
      { comments: [{ text: 'Comment' }] }
    );
  });

  it('writes the common tags of a file back without adding to them', async () => {
    const file = 'flac/acoustid-fingerprint.flac';
    const tagged = await updateBuffer(await sample(file), { native: { DESCRIPTION: 'Remark', STYLE: 'Blues' } });
    const { common } = await parseBuffer(tagged, { path: file });
    expect(common.description).toEqual(['Remark']);
    const { description, genres } = (await parseBuffer(await updateBuffer(tagged, common), { path: file })).common;
    expect({ description, genres }).toEqual({ description: common.description, genres: common.genres });
  });
});
