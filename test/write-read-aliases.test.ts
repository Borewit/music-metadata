import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ICommonTagsResult, parseBuffer, type TagPatch, updateBuffer } from '../lib/index.js';

const samples = path.join(import.meta.dirname, 'samples');
const sample = (name: string) => readFile(path.join(samples, name));

type Field = keyof ICommonTagsResult & keyof TagPatch;
/** Native field which is read into the common field, the common field, a value to write and how it reads back */
type Alias = [native: string, field: Field, value: unknown, read?: unknown];

const formats: [name: string, file: string, aliases: Alias[]][] = [
  [
    'ID3v2.4',
    "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [no-tags].V4.mp3",
    [
      ['TDRV', 'date', '2020-01-02'],
      ['TXXX:DISCOGS_RELEASED', 'date', '2020-01-02'],
      ['TXXX:DISCOGS_DATE', 'originalDate', '2020-01-02'],
      ['TORY', 'originalYear', 2020],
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
      ['DESCRIPTION', 'comments', [{ text: 'Comment' }]],
      ['UNSYNCEDLYRICS', 'lyrics', [{ text: 'Words' }], [expect.objectContaining({ text: 'Words' })]],
      ['STYLE', 'genres', ['Rock', 'Blues']],
      ['ORGANIZATION', 'labels', ['Label']],
      ['PUBLISHER', 'labels', ['Label']],
      ['DISCOGS_LABEL', 'labels', ['Label']],
      ['DISCOGS_CATALOG', 'catalogNumber', ['CAT 1']],
      ['CATALOGID', 'catalogNumber', ['CAT 1']],
      ['DISCOGS_COUNTRY', 'releaseCountry', 'NL']
    ]
  ],
  [
    'MP4',
    'mp4/aac-faststart.m4a',
    [
      ['----:com.apple.iTunes:NOTES', 'comments', [{ text: 'Comment' }]],
      ['----:com.apple.iTunes:ALBUMARTISTSORT', 'albumArtistSort', 'Artist, The']
    ]
  ]
];

describe('a written common field does not read back from another native field', () => {
  for (const [format, file, aliases] of formats) {
    describe(format, () => {
      it.each(aliases)('%s, read as %s', async (native, field, value, read = value) => {
        const tagged = await updateBuffer(await sample(file), { [field]: null, native: { [native]: 'stale' } });
        expect((await parseBuffer(tagged, { path: file })).common[field]).toBeDefined();
        const changed = await updateBuffer(tagged, { [field]: value });
        expect((await parseBuffer(changed, { path: file })).common[field]).toEqual(read);
        const removed = await updateBuffer(tagged, { [field]: null });
        expect((await parseBuffer(removed, { path: file })).common[field]).toBeUndefined();
      });
    });
  }

  it('keeps the Vorbis fields which are written for a field of their own', async () => {
    const file = 'flac/acoustid-fingerprint.flac';
    const patch = {
      comments: [{ text: 'Comment' }],
      description: ['Description'],
      labels: ['Label'],
      publishers: ['Publisher']
    };
    const { native } = await parseBuffer(await updateBuffer(await sample(file), patch), { path: file });
    const values = (id: string) => native.vorbis.filter(tag => tag.id === id).map(tag => tag.value);
    expect(values('DESCRIPTION')).toEqual(['Description']);
    expect(values('PUBLISHER')).toEqual(['Publisher']);
  });

  it('writes the common tags of a file back without adding to them', async () => {
    const file = 'flac/acoustid-fingerprint.flac';
    const tagged = await updateBuffer(await sample(file), { native: { DESCRIPTION: 'Comment', STYLE: 'Blues' } });
    const { common } = await parseBuffer(tagged, { path: file });
    const { comments, genres } = (await parseBuffer(await updateBuffer(tagged, common), { path: file })).common;
    expect({ comments, genres }).toEqual({ comments: common.comments, genres: common.genres });
  });
});
