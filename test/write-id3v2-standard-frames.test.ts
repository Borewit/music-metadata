import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type IAudioMetadata, MediaFile, parseBuffer, parseFile, updateBuffer } from '../lib/index.js';

const samples = path.join(import.meta.dirname, 'samples');
const audio = Uint8Array.from([0xff, 0xfb, 0x90, 0xc4, ...new Uint8Array(413)]);

function frames(metadata: IAudioMetadata, pattern: RegExp): string[] {
  return (metadata.native['ID3v2.4'] ?? [])
    .filter(tag => pattern.test(tag.id))
    .map(tag => `${tag.id}=${typeof tag.value === 'string' ? tag.value : JSON.stringify(tag.value)}`);
}

async function write(patch: Parameters<typeof updateBuffer>[1], source: Uint8Array = audio) {
  return parseBuffer(await updateBuffer(source, patch), { mimeType: 'audio/mpeg' });
}

describe('ID3v2 frames of artists, performers and gapless', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'mm-id3-standard-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(['mp3/id3v2.3.mp3', 'mp3/id3v2.2.mp3'])(
    'upgrades %s to standard frames, with the same common values',
    async sample => {
      const file = path.join(dir, path.basename(sample));
      await copyFile(path.join(samples, sample), file);
      const before = (await parseFile(file)).common;
      const media = await MediaFile.open(file);
      await media.save({ replaceId3: true });
      const after = await parseFile(file);

      expect(frames(after, /^TXXX/)).toEqual([]);
      for (const field of ['artist', 'artists', 'performer:instrument', 'gapless'] as const) {
        expect(after.common[field], field).toEqual(before[field]);
      }
    }
  );

  describe('artists', () => {
    it.each([
      ['several artists, in TPE1', { artists: ['A', 'B'] }, ['TPE1=A', 'TPE1=B']],
      ['an artist which is the first of them', { artist: 'A', artists: ['A', 'B'] }, ['TPE1=A', 'TPE1=B']],
      [
        'an artist of its own',
        { artist: 'A feat. B', artists: ['A', 'B'] },
        ['TPE1=A feat. B', 'TXXX:ARTISTS=A', 'TXXX:ARTISTS=B']
      ],
      ['one artist', { artist: 'A', artists: ['A'] }, ['TPE1=A', 'TXXX:ARTISTS=A']],
      ['no artists', { artist: 'A', artists: null }, ['TPE1=A']],
      ['a removed artist', { artist: null, artists: ['A', 'B'] }, ['TXXX:ARTISTS=A', 'TXXX:ARTISTS=B']]
    ] as const)('writes %s', async (_case, patch, expected) => {
      const metadata = await write(patch);
      expect(frames(metadata, /^(TPE1|TXXX)/)).toEqual(expected);
      expect(metadata.common.artists).toEqual(patch.artists === null ? undefined : patch.artists);
    });

    it('keeps the artists held in TPE1 when only the artist is written', async () => {
      const several = await updateBuffer(audio, { artists: ['A', 'B'] });
      const metadata = await write({ artist: 'Z' }, several);
      expect(frames(metadata, /^(TPE1|TXXX)/)).toEqual(['TPE1=Z', 'TXXX:ARTISTS=A', 'TXXX:ARTISTS=B']);
      expect([metadata.common.artist, metadata.common.artists]).toEqual(['Z', ['A', 'B']]);
    });

    it('writes the artist and the artists over a TPE1 frame which cannot be read', async () => {
      const source = await updateBuffer(audio, { native: { TPE1: new Uint8Array([9, 0x41]) } });
      const metadata = await write({ artist: 'A', artists: ['A', 'B'] }, source);
      expect([metadata.common.artist, metadata.common.artists]).toEqual(['A', ['A', 'B']]);
    });

    it('leaves the artists of a Discogs frame when only the artist is written', async () => {
      const source = await updateBuffer(audio, {
        artists: ['A', 'B'],
        native: { 'TXXX:DISCOGS_ARTISTS': ['X', 'Y'] }
      });
      const metadata = await write({ artist: 'Z' }, source);
      expect(frames(metadata, /^(TPE1|TXXX)/)).toEqual(['TPE1=Z', 'TXXX:DISCOGS_ARTISTS=X', 'TXXX:DISCOGS_ARTISTS=Y']);
    });

    it('moves the artists held in TPE1 when the artist is removed', async () => {
      const several = await updateBuffer(audio, { artists: ['A', 'B'] });
      const metadata = await write({ artist: null }, several);
      expect(frames(metadata, /^(TPE1|TXXX)/)).toEqual(['TXXX:ARTISTS=A', 'TXXX:ARTISTS=B']);
    });

    it('replaces the artists of TXXX:Artists', async () => {
      const legacy = await updateBuffer(audio, { artist: 'A feat. B', native: { 'TXXX:Artists': ['A', 'B'] } });
      const metadata = await write({ artists: ['C', 'D'] }, legacy);
      expect(frames(metadata, /^(TPE1|TXXX)/)).toEqual(['TPE1=A feat. B', 'TXXX:ARTISTS=C', 'TXXX:ARTISTS=D']);
    });
  });

  describe('album artists', () => {
    it.each([
      ['several album artists, in TPE2', { albumArtists: ['A', 'B'] }, ['TPE2=A', 'TPE2=B']],
      [
        'an album artist which is the first of them',
        { albumArtist: 'A', albumArtists: ['A', 'B'] },
        ['TPE2=A', 'TPE2=B']
      ],
      [
        'an album artist of its own',
        { albumArtist: 'A & B', albumArtists: ['A', 'B'] },
        ['TPE2=A & B', 'TXXX:ALBUMARTISTS=A', 'TXXX:ALBUMARTISTS=B']
      ],
      ['one album artist', { albumArtist: 'A', albumArtists: ['A'] }, ['TPE2=A', 'TXXX:ALBUMARTISTS=A']],
      [
        'a removed album artist',
        { albumArtist: null, albumArtists: ['A', 'B'] },
        ['TXXX:ALBUMARTISTS=A', 'TXXX:ALBUMARTISTS=B']
      ]
    ] as const)('writes %s', async (_case, patch, expected) => {
      const metadata = await write(patch);
      expect(frames(metadata, /^(TPE2|TXXX)/)).toEqual(expected);
      expect(metadata.common.albumArtists).toEqual(patch.albumArtists);
    });

    it('keeps the album artists held in TPE2 when only the album artist is written', async () => {
      const several = await updateBuffer(audio, { albumArtists: ['A', 'B'] });
      const metadata = await write({ albumArtist: 'Z' }, several);
      expect(frames(metadata, /^(TPE2|TXXX)/)).toEqual(['TPE2=Z', 'TXXX:ALBUMARTISTS=A', 'TXXX:ALBUMARTISTS=B']);
      expect([metadata.common.albumArtist, metadata.common.albumArtists]).toEqual(['Z', ['A', 'B']]);
    });

    it('leaves the album artists of a Discogs frame when only the album artist is written', async () => {
      const source = await updateBuffer(audio, {
        albumArtists: ['A', 'B'],
        native: { 'TXXX:DISCOGS_ALBUM_ARTISTS': ['X', 'Y'] }
      });
      const metadata = await write({ albumArtist: 'Z' }, source);
      expect(frames(metadata, /^(TPE2|TXXX)/)).toEqual([
        'TPE2=Z',
        'TXXX:DISCOGS_ALBUM_ARTISTS=X',
        'TXXX:DISCOGS_ALBUM_ARTISTS=Y'
      ]);
    });

    it('writes the album artists of TPE2 back as they are', async () => {
      const sample = await readFile(path.join(samples, 'mp3/id3v2.4-with-multiple-album-artists-null-separated.mp3'));
      const { common } = await parseBuffer(sample, { mimeType: 'audio/mpeg' });
      const metadata = await write({ ...common, title: 'New title' }, sample);
      expect(frames(metadata, /^(TPE2|TXXX:ALBUMARTISTS)/)).toEqual(['TPE2=ArtistOne', 'TPE2=ArtistTwo']);
      expect(metadata.common.albumArtists).toEqual(common.albumArtists);
    });
  });

  describe('performers', () => {
    it('writes them as musician credits', async () => {
      const metadata = await write({ 'performer:instrument': ['Jane (guitar)', 'Joe', 'Ann (guitar)'] });
      expect(frames(metadata, /^(TMCL|TXXX)/)).toEqual(['TMCL={"guitar":["Jane","Ann"],"performer":["Joe"]}']);
      expect(metadata.common['performer:instrument']).toEqual(['Jane (guitar)', 'Ann (guitar)', 'Joe']);
    });

    it('removes the musician credits and the user defined frames', async () => {
      const source = await updateBuffer(audio, {
        'performer:instrument': ['Jane (guitar)'],
        native: { 'TXXX:PERFORMER': 'Joe' }
      });
      const metadata = await write({ 'performer:instrument': null }, source);
      expect(frames(metadata, /^(TMCL|TXXX)/)).toEqual([]);
      expect(metadata.common['performer:instrument']).toBeUndefined();
    });
  });

  describe('gapless', () => {
    it('writes it as the iTunes comment, in place of a previous one', async () => {
      const source = await updateBuffer(audio, {
        comments: [{ language: 'eng', descriptor: 'iTunPGAP', text: '0' }, { text: 'Comment' }],
        native: { 'TXXX:GAPLESS': '0' }
      });
      const metadata = await write({ gapless: true }, source);
      expect(frames(metadata, /^(COMM|TXXX)/)).toEqual([
        'COMM={"language":"eng","descriptor":"","text":"Comment"}',
        'COMM={"language":"eng","descriptor":"iTunPGAP","text":"1"}'
      ]);
      expect(metadata.common.gapless).toBe(true);
      expect(metadata.common.comments).toEqual([{ language: 'eng', descriptor: '', text: 'Comment' }]);
    });

    it('keeps it when only the comments are written', async () => {
      const source = await updateBuffer(audio, { gapless: true, comments: [{ text: 'Old' }] });
      const metadata = await write({ comments: [{ text: 'New' }] }, source);
      expect(metadata.common.gapless).toBe(true);
      expect(metadata.common.comments?.map(comment => comment.text)).toEqual(['New']);
    });

    it('writes it next to a comment frame which cannot be read', async () => {
      const source = await updateBuffer(audio, { native: { COMM: new Uint8Array([0, 0x65]) } });
      const metadata = await write({ gapless: true }, source);
      expect(metadata.common.gapless).toBe(true);
    });

    it('removes it', async () => {
      const source = await updateBuffer(audio, { gapless: false });
      const metadata = await write({ gapless: null }, source);
      expect(frames(metadata, /^(COMM|TXXX)/)).toEqual([]);
      expect(metadata.common.gapless).toBeUndefined();
    });
  });
});
