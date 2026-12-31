import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as Token from 'token-types';
import {
  type ICommonTagsResult,
  InvalidFileError,
  InvalidPatchError,
  MediaFile,
  orderTags,
  parseBuffer,
  parseFile,
  type TagPatch,
  UnsupportedFeatureError,
  updateBuffer,
  updateFile,
  WriteError
} from '../lib/index.js';
import * as sources from '../lib/write/core/source.js';
import { FileTagSnapshot, writeFileTags } from '../lib/write/file.js';
import * as mp4Boxes from './helpers/mp4-boxes.js';
import { readTags } from './helpers/read.js';
import { readSample } from './helpers/util.js';

const fixture = (name: string) => readSample(`mp4/${name}.m4a`);
it('reads back the written initial key', async () => {
  const updated = await updateBuffer(await fixture('alac'), { key: 'F#m' });
  expect((await parseBuffer(updated)).common.key).toBe('F#m');
});

for (const field of ['replayGainTrackRange', 'replayGainAlbumRange'] as const) {
  it.each([-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    `rejects invalid ${field}: %s`,
    async value => {
      await expect(updateBuffer(await fixture('alac'), { [field]: value })).rejects.toBeInstanceOf(InvalidPatchError);
    }
  );

  it.each([0, 7.5])(`preserves valid ${field}: %s and allows removal`, async value => {
    const output = await updateBuffer(await fixture('alac'), { [field]: value, replayGainReferenceLoudness: -18 });
    const { common } = await parseBuffer(output);
    expect(common[field]).toBe(value);
    expect(common.replayGainReferenceLoudness).toBe(-18);
    const unchanged = await updateBuffer(output, { [field]: undefined, title: 'Updated title' });
    expect((await parseBuffer(unchanged)).common[field]).toBe(value);
    const cleared = await updateBuffer(output, { [field]: null });
    expect((await parseBuffer(cleared)).common[field]).toBeUndefined();
  });
}

const { atom, boxes } = mp4Boxes;
const mdat = (bytes: Uint8Array) => {
  const box = boxes(bytes).find(b => b.type === 'mdat')!;
  return bytes.subarray(box.start + box.header, box.end);
};
function offsets(bytes: Uint8Array, start = 0, end = bytes.length): number[] {
  return boxes(bytes, start, end).flatMap(b => {
    if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(b.type)) {
      return offsets(bytes, b.start + b.header, b.end);
    }
    if (b.type !== 'stco' && b.type !== 'co64') {
      return [];
    }
    return Array.from({ length: Token.UINT32_BE.get(bytes, b.start + b.header + 4) }, (_, i) =>
      b.type === 'stco'
        ? Token.UINT32_BE.get(bytes, b.start + b.header + 8 + 4 * i)
        : Number(Token.UINT64_BE.get(bytes, b.start + b.header + 8 + 8 * i))
    );
  });
}

const chunkHeads = (bytes: Uint8Array) =>
  offsets(bytes).map(offset => Buffer.from(bytes.subarray(offset, offset + 16)));

describe('MP4 metadata', () => {
  it.each([true, false])('skips byte-identical updates and preserves hard links (atomic=%s)', async atomic => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp4-noop-'));
    const file = path.join(dir, 'track.m4a');
    try {
      await fs.writeFile(file, await fixture('aac-faststart'));
      const patch = { title: 'First', native: { '----:com.apple.iTunes:PRIVATE': 'ID' } };
      await updateFile(file, patch);
      await fs.link(file, path.join(dir, 'linked.m4a'));
      const before = await fs.stat(file, { bigint: true });
      for (const requested of [{}, patch]) {
        for (const dryRun of [true, false]) {
          expect(await updateFile(file, requested, { atomic, dryRun, backup: true })).toMatchObject({
            bytesWritten: 0,
            atomic: false
          });
        }
      }
      const after = await fs.stat(file, { bigint: true });
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeNs).toBe(before.mtimeNs);
      expect(await fs.readdir(dir)).not.toContain('track.m4a.bak');

      // A same-length change must still be committed.
      expect((await updateFile(file, { title: 'Other' }, { atomic })).bytesWritten).toBe(Number(before.size));
      expect((await readTags(file)).common.title).toBe('Other');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  for (const name of ['aac-faststart', 'alac']) {
    it(`round-trips ${name}, relocating offsets and preserving encoded samples`, async () => {
      const input = await fixture(name);
      const inputCopy = Buffer.from(input);
      const cover = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=',
        'base64'
      );
      const output = await updateBuffer(input, {
        title: '标题 🎵',
        artist: 'Artist',
        albumArtist: 'Album artist',
        album: 'Album',
        genres: ['Ambient', 'Electronic'],
        date: '2026-11-02',
        year: 2025,
        trackNumber: 2,
        trackTotal: 12,
        discNumber: 1,
        discTotal: 2,
        bpm: 123,
        lyrics: [{ language: 'eng', text: 'Words' }],
        comments: [{ text: 'Notes' }],
        compilation: true,
        copyright: 'Copyright',
        composers: ['A', 'B'],
        isrcs: ['USAAA2600001'],
        catalogNumber: 'CAT-1',
        mbReleaseId: 'release-id',
        replayGainTrackGain: { dB: -6, ratio: 0.5 },
        picture: [{ format: 'image/png', data: cover }],
        native: { '----:com.apple.iTunes:PRIVATE': 'Keep me' }
      });
      expect(input).toEqual(inputCopy);
      const tags = await readTags(output);
      expect(tags.format).toBe('mp4');
      expect(tags.common.title).toBe('标题 🎵');
      expect(tags.common.genres).toEqual(['Ambient', 'Electronic']);
      expect(tags.common.trackNumber).toBe(2);
      expect(tags.common.trackTotal).toBe(12);
      expect(tags.common.discNumber).toBe(1);
      expect(tags.common.discTotal).toBe(2);
      expect(tags.common.year).toBe(2026);
      expect(tags.common.bpm).toBe(123);
      expect(tags.common.compilation).toBe(true);
      expect(tags.common.lyrics?.[0]?.text).toBe('Words');
      expect(tags.common.comments?.[0]?.text).toBe('Notes');
      expect(tags.common.isrcs).toEqual(['USAAA2600001']);
      expect(tags.common.catalogNumber).toEqual(['CAT-1']);
      expect(tags.common.mbReleaseId).toBe('release-id');
      expect(tags.common.replayGainTrackGain?.dB).toBe(-6);
      expect(Buffer.from(tags.pictures[0]!.data)).toEqual(cover);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
      const oldOffsets = offsets(input);
      const newOffsets = offsets(output);
      const delta = output.length - input.length;
      expect(newOffsets).toEqual(oldOffsets.map(offset => offset + (name === 'aac-faststart' ? delta : 0)));
      const again = await updateBuffer(output, { title: 'Short', trackNumber: 3, picture: null, genres: null });
      expect(chunkHeads(again)).toEqual(chunkHeads(input));
      const updated = await readTags(again);
      expect(updated.common.trackNumber).toBe(3);
      expect(updated.common.trackTotal).toBe(12);
      expect(updated.pictures ?? updated.common.picture).toEqual([]);
      expect(updated.pictures).toEqual([]);
      expect(updated.common.genres).toBeUndefined();
      expect(orderTags(updated.native.iTunes ?? [])['----:com.apple.iTunes:PRIVATE']?.[0]).toBe('Keep me');
      expect(Buffer.from(mdat(again))).toEqual(Buffer.from(mdat(input)));
    });
  }

  it('stores text lyrics, derives text from synchronized input, and clears consistently', async () => {
    const input = await fixture('alac');
    const text = await updateBuffer(input, {
      lyrics: { language: 'zho', descriptor: '原文', text: '第一行\n第二行' }
    });
    const textTags = await readTags(text);
    expect(textTags.common.lyrics?.map(lyrics => lyrics.text)).toEqual(['第一行\n第二行']);
    expect(textTags.common.lyrics?.[0]?.language).toBeUndefined();
    expect(textTags.common.lyrics?.[0]?.descriptor).toBeUndefined();

    const synchronized = await updateBuffer(input, {
      lyrics: {
        contentType: 1,
        timeStampFormat: 2,
        syncText: [
          { text: 'First', timestamp: 1250 },
          { text: 'Second', timestamp: 2000 }
        ]
      }
    });
    const synchronizedTags = await readTags(synchronized);
    expect(synchronizedTags.common.lyrics?.map(lyrics => lyrics.text)).toEqual(['First\nSecond']);
    expect(synchronizedTags.common.lyrics?.[0]?.syncText).toEqual([]);

    const combined = await updateBuffer(input, {
      lyrics: { text: 'Text wins', contentType: 1, timeStampFormat: 2, syncText: [{ text: 'Ignored', timestamp: 0 }] }
    });
    expect((await readTags(combined)).common.lyrics?.map(lyrics => lyrics.text)).toEqual(['Text wins']);

    for (const value of ['', [], null] as const) {
      const cleared = await updateBuffer(synchronized, { lyrics: value });
      expect((await readTags(cleared)).common.lyrics).toBeUndefined();
    }
  });

  it.each(['M4A ', 'M4B ', 'isom', 'iso2', 'iso6', 'mp41', 'mp42', 'zzzz'])(
    'uses the same read and write format for the %s major brand',
    async brand => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-brand-'));
      try {
        const input = await fixture('aac-faststart');
        input.write(brand, 8, 'latin1');
        // Remove recognized compatible brands so normalization depends on detection.
        const ftyp = boxes(input)[0]!;
        input.fill(0, 16, ftyp.end);
        const file = path.join(dir, 'track.m4a');
        await fs.writeFile(file, input);
        expect((await readTags(input)).format).toBe('mp4');
        expect((await readTags(file)).format).toBe('mp4');
        expect((await updateFile(file, { title: 'Brand' })).format).toBe('mp4');
        expect((await readTags(file)).common.title).toBe('Brand');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  );

  it('round-trips complete raw freeform bodies, preserves them and deletes them', async () => {
    const input = await fixture('alac');
    const key = '----:com.apple.iTunes:PRIVATE:DETAIL';
    const body = Buffer.concat([
      atom('mean', Buffer.concat([Buffer.alloc(4), Buffer.from('com.apple.iTunes')])),
      atom('name', Buffer.concat([Buffer.alloc(4), Buffer.from('PRIVATE:DETAIL')])),
      atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Raw text')]))
    ]);
    const output = await updateBuffer(input, { native: { [key]: body } });
    expect((await readTags(output)).native.iTunes).toContainEqual({ id: key, value: 'Raw text' });
    expect(Buffer.from(output).includes(atom('----', body))).toBe(true);
    const preserved = await updateBuffer(output, { title: 'Other edit' });
    expect(Buffer.from(preserved).includes(atom('----', body))).toBe(true);
    const removed = await updateBuffer(preserved, { native: { [key]: null } });
    expect(Object.hasOwn(orderTags((await readTags(removed)).native.iTunes ?? []), key)).toBe(false);
    await expect(updateBuffer(input, { native: { [key]: new Uint8Array() } })).rejects.toBeInstanceOf(
      InvalidPatchError
    );
    await expect(updateBuffer(input, { native: { '----:other:NAME': body } })).rejects.toBeInstanceOf(
      InvalidPatchError
    );
    // Ordinary raw item bodies retain their existing encoding.
    const titleBody = atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from('Raw title')]));
    const title = await updateBuffer(input, { native: { '©nam': titleBody } });
    expect((await readTags(title)).common.title).toBe('Raw title');
  });

  it.each([false, true])('bounds non-atomic media reads and preserves the input on staging failure: %s', async fail => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-staging-'));
    const file = path.join(dir, 'track.m4a');
    const original = await fixture('aac-faststart');
    const input = Buffer.concat([original, Buffer.alloc(2 * 1024 * 1024 + 17, 0xa5)]);
    const media = boxes(original).find(box => box.type === 'mdat')!;
    input.writeUInt32BE(input.length - media.start, media.start);
    await fs.writeFile(file, input);
    const open = sources.openSource;
    let largeReads = 0;
    vi.spyOn(sources, 'openSource').mockImplementation(async value => {
      const source = await open(value);
      const read = source.read.bind(source);
      source.read = async (offset, length) => {
        expect(length).toBeLessThanOrEqual(1024 * 1024);
        if (length > 512 * 1024 && ++largeReads === 2 && fail) {
          throw new Error('Staging failed');
        }
        return read(offset, length);
      };
      return source;
    });
    try {
      if (fail) {
        await expect(updateFile(file, { title: 'New' }, { atomic: false, backup: true })).rejects.toBeInstanceOf(
          WriteError
        );
        expect((await fs.readFile(file)).equals(input)).toBe(true);
        expect(await fs.readdir(dir)).toEqual(['track.m4a']);
      } else {
        const dry = await updateFile(file, { title: 'Dry' }, { atomic: false, dryRun: true, backup: true });
        expect(dry.atomic).toBe(false);
        expect((await fs.readFile(file)).equals(input)).toBe(true);
        expect(await fs.readdir(dir)).toEqual(['track.m4a']);
        const result = await updateFile(file, { title: 'A longer title' }, { atomic: false, backup: true });
        expect(result.atomic).toBe(false);
        const output = await fs.readFile(file);
        expect(result.bytesWritten).toBe(output.length);
        expect(Buffer.from(mdat(output)).equals(Buffer.from(mdat(input)))).toBe(true);
        expect(offsets(output)).toEqual(offsets(input).map(offset => offset + output.length - input.length));
        expect((await readTags(file)).common.title).toBe('A longer title');
        expect((await fs.readFile(`${file}.bak`)).equals(input)).toBe(true);
        await updateFile(file, { title: 'X' }, { atomic: false });
        expect((await readTags(file)).common.title).toBe('X');
        expect(Buffer.from(mdat(await fs.readFile(file))).equals(Buffer.from(mdat(input)))).toBe(true);
        const readsBeforeRetry = largeReads;
        expect((await updateFile(file, { title: 'X' }, { atomic: false, backup: true })).bytesWritten).toBe(0);
        expect(largeReads).toBe(readsBeforeRetry);
        expect((await fs.readFile(`${file}.bak`)).equals(input)).toBe(true);
        expect((await fs.readdir(dir)).sort()).toEqual(['track.m4a', 'track.m4a.bak']);
      }
      expect(largeReads).toBeGreaterThanOrEqual(2);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // Behavioral references: node-taglib-sharp's M4A #701689 and extended-tag tests.
  // Use our generated fixtures and assert native identities as well as reader values.
  it.each(['aac-faststart', 'alac'])('keeps distinct MusicBrainz IDs in %s', async name => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-musicbrainz-'));
    try {
      const file = path.join(dir, 'track.m4a');
      const input = await fixture(name);
      const recording = '883821fc-9bbc-4e04-be79-b4b12c4c4a4e';
      const releaseTrack = 'a046e3d1-650b-4b6f-9ace-e1b83c853528';
      await fs.writeFile(file, input);
      await updateFile(file, { mbRecordingId: recording, mbReleaseTrackId: releaseTrack });
      const tags = await readTags(file);
      expect(tags.common.mbRecordingId).toBe(recording);
      expect(tags.common.mbReleaseTrackId).toBe(releaseTrack);
      expect(tags.native.iTunes).toContainEqual({ id: '----:com.apple.iTunes:MusicBrainz Track Id', value: recording });
      expect(tags.native.iTunes).toContainEqual({
        id: '----:com.apple.iTunes:MusicBrainz Release Track Id',
        value: releaseTrack
      });
      // Changing a recording must leave the release-track identity intact.
      await updateFile(file, { mbRecordingId: releaseTrack, title: 'Other edit' });
      const changed = await readTags(file);
      expect(changed.common.mbRecordingId).toBe(releaseTrack);
      expect(changed.common.mbReleaseTrackId).toBe(releaseTrack);
      expect(
        changed.native.iTunes?.filter(tag => tag.id === '----:com.apple.iTunes:MusicBrainz Track Id')
      ).toHaveLength(1);
      await updateFile(file, { mbRecordingId: null });
      const removed = await readTags(file);
      expect(removed.common.mbRecordingId).toBeUndefined();
      expect(removed.common.mbReleaseTrackId).toBe(releaseTrack);
      const output = await fs.readFile(file);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(offsets(output)).toEqual(
        offsets(input).map(offset => offset + (name === 'aac-faststart' ? output.length - input.length : 0))
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['aac-faststart', 'alac'])('round-trips all ReplayGain fields in %s', async name => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-replaygain-'));
    try {
      const file = path.join(dir, 'track.m4a');
      const input = await fixture(name);
      await fs.writeFile(file, input);
      await updateFile(file, {
        replayGainTrackGain: '-10.28 dB',
        replayGainTrackPeak: '0.999969',
        replayGainAlbumGain: '-9.98 dB',
        replayGainAlbumPeak: '0.999980'
      });
      // Reopen after an unrelated edit to check persistence of untouched items.
      await updateFile(file, { title: 'Preserve ReplayGain' });
      const tags = await readTags(file);
      expect(tags.common.replayGainTrackGain?.dB).toBeCloseTo(-10.28, 6);
      expect(tags.common.replayGainTrackPeak?.ratio).toBeCloseTo(0.999969, 6);
      expect(tags.common.replayGainAlbumGain?.dB).toBeCloseTo(-9.98, 6);
      expect(tags.common.replayGainAlbumPeak?.ratio).toBeCloseTo(0.99998, 6);
      const nativeReplayGain = {
        replayGainTrackGain: 'replaygain_track_gain',
        replayGainTrackPeak: 'replaygain_track_peak',
        replayGainAlbumGain: 'replaygain_album_gain',
        replayGainAlbumPeak: 'replaygain_album_peak'
      } as const;
      for (const [field, value] of Object.entries({
        replayGainTrackGain: '-10.28 dB',
        replayGainTrackPeak: '0.999969',
        replayGainAlbumGain: '-9.98 dB',
        replayGainAlbumPeak: '0.999980'
      })) {
        const id = `----:com.apple.iTunes:${nativeReplayGain[field as keyof typeof nativeReplayGain]}`;
        expect(tags.native.iTunes?.filter(tag => tag.id === id)).toEqual([{ id, value }]);
      }
      await updateFile(file, { replayGainTrackGain: null, replayGainAlbumPeak: null });
      const removed = await readTags(file);
      expect(removed.common.replayGainTrackGain).toBeUndefined();
      expect(removed.common.replayGainAlbumPeak).toBeUndefined();
      expect(removed.common.replayGainTrackPeak?.ratio).toBeCloseTo(0.999969, 6);
      expect(removed.common.replayGainAlbumGain?.dB).toBeCloseTo(-9.98, 6);
      const output = await fs.readFile(file);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(offsets(output)).toEqual(
        offsets(input).map(offset => offset + (name === 'aac-faststart' ? output.length - input.length : 0))
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('saves MP4 metadata through MediaFile with atomic replacement, backup and dry run', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-'));
    try {
      const file = path.join(dir, 'track.m4a');
      const input = await fixture('aac-faststart');
      await fs.writeFile(file, input);
      const mediaFile = await MediaFile.open(file);
      expect(mediaFile.metadata.common.movementNumber).toBeUndefined();
      expect(mediaFile.metadata.common.movementTotal).toBeUndefined();
      mediaFile.metadata.common.title = 'Dry run';
      const dry = await mediaFile.save({ dryRun: true });
      expect(dry.format).toBe('mp4');
      expect(await fs.readFile(file)).toEqual(input);
      mediaFile.metadata.common.title = 'File title';
      const result = await mediaFile.save({ backup: true });
      expect(result.format).toBe('mp4');
      expect(result.atomic).toBe(true);
      expect((await readTags(file)).common.title).toBe('File title');
      expect(await fs.readFile(`${file}.bak`)).toEqual(input);
      expect((await fs.readdir(dir)).sort()).toEqual(['track.m4a', 'track.m4a.bak']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('applies a year-only edit without the unchanged date overriding it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-date-'));
    try {
      const file = path.join(dir, 'track.m4a');
      await fs.writeFile(file, await updateBuffer(await fixture('aac-faststart'), { date: '2001-02-03' }));
      const mediaFile = await MediaFile.open(file);
      expect(mediaFile.metadata.common).toMatchObject({ year: 2001, date: '2001-02-03' });

      mediaFile.metadata.common.year = 2015;
      await mediaFile.save();
      expect((await parseFile(file)).common).toMatchObject({ year: 2015, date: '2015' });
      expect(mediaFile.metadata.common).toMatchObject({ year: 2015, date: '2015' });

      mediaFile.metadata.common.title = 'Another edit';
      await mediaFile.save();
      expect((await parseFile(file)).common).toMatchObject({ title: 'Another edit', year: 2015, date: '2015' });

      mediaFile.metadata.common.year = 2016;
      await mediaFile.save();
      expect((await parseFile(file)).common).toMatchObject({ year: 2016, date: '2016' });

      mediaFile.metadata.common.year = 2001;
      await mediaFile.save();
      expect((await parseFile(file)).common).toMatchObject({ year: 2001, date: '2001' });

      mediaFile.metadata.common.date = '1999-12-31';
      await mediaFile.save();
      expect((await parseFile(file)).common).toMatchObject({ year: 1999, date: '1999-12-31' });
      expect(mediaFile.metadata.common).toMatchObject({ year: 1999, date: '1999-12-31' });

      mediaFile.metadata.common.date = '2020-06-15';
      const pendingDateSave = mediaFile.save();
      mediaFile.metadata.common.year = 2021;
      await pendingDateSave;
      expect((await parseFile(file)).common).toMatchObject({ year: 2020, date: '2020-06-15' });
      expect(mediaFile.metadata.common.year).toBe(2021);

      const pendingYearSave = mediaFile.save();
      mediaFile.metadata.common.date = '2022-07-16';
      await pendingYearSave;
      expect((await parseFile(file)).common).toMatchObject({ year: 2021, date: '2021' });
      expect(mediaFile.metadata.common.date).toBe('2022-07-16');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('saves independent artist credits and lists without changing the live model', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-artists-'));
    try {
      const pathName = path.join(dir, 'track.m4a');
      await fs.writeFile(
        pathName,
        await updateBuffer(await fixture('aac-faststart'), {
          artists: ['Original'],
          albumArtists: ['Original album artist']
        })
      );
      const file = await MediaFile.open(pathName);
      const tags = file.metadata.common;
      tags.artist = 'Solo';
      tags.albumArtist = 'Album solo';
      await file.save();
      // A display-credit edit must not erase the separately stored individual names.
      const single = (await parseFile(pathName)).common;
      expect(single).toMatchObject({ artist: 'Solo', albumArtist: 'Album solo' });
      expect(single.artists).toEqual(['Original']);
      expect(single.albumArtists).toEqual(['Original album artist']);
      expect(tags.artists).toEqual(single.artists);
      expect(tags.albumArtists).toEqual(single.albumArtists);
      tags.artists = ['Solo', 'Guest'];
      tags.albumArtists = ['Ensemble', 'Guest'];
      tags.artist = 'Solo feat. Guest';
      await file.save();
      const saved = {
        artist: 'Solo feat. Guest',
        artists: ['Solo', 'Guest'],
        albumArtist: 'Album solo',
        albumArtists: ['Ensemble', 'Guest']
      };
      expect((await parseFile(pathName)).common).toMatchObject(saved);
      expect(tags).toMatchObject(saved);

      tags.artist = 'Next';
      tags.albumArtist = 'Next album artist';
      await file.save({ dryRun: true });
      expect(tags.artists).toEqual(saved.artists);
      expect(tags.albumArtists).toEqual(saved.albumArtists);
      await file.save();
      await file.save();
      const next = (await parseFile(pathName)).common;
      expect(next).toMatchObject({ artist: 'Next', albumArtist: 'Next album artist' });
      expect(next.artists).toEqual(saved.artists);
      expect(next.albumArtists).toEqual(saved.albumArtists);
      expect(tags.artists).toEqual(saved.artists);
      expect(tags.albumArtists).toEqual(saved.albumArtists);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves artist edits made while an MP4 save is pending', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-artists-'));
    try {
      const filePath = path.join(dir, 'track.m4a');
      await fs.writeFile(filePath, await fixture('aac-faststart'));
      const file = await MediaFile.open(filePath);
      const { common } = file.metadata;
      common.artist = 'Submitted credit';
      common.artists = ['Submitted'];
      const pending = file.save();
      common.artist = 'Later credit';
      common.artists.push('Later guest');
      await pending;

      const saved = (await parseFile(filePath)).common;
      expect(saved.artist).toBe('Submitted credit');
      expect(saved.artists).toEqual(['Submitted']);
      expect(common.artist).toBe('Later credit');
      expect(common.artists).toEqual(['Submitted', 'Later guest']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves a populated MP4 movement name and index when saving a title edit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-movement-'));
    try {
      const file = path.join(dir, 'track.m4a');
      const input = await fixture('aac-faststart');
      await fs.writeFile(
        file,
        await updateBuffer(input, {
          stik: 2,
          hdVideo: 2,
          showMovement: true,
          native: {
            catg: ['Classical', 'Music'],
            egid: 'episode-1',
            keyw: ['live', 'concert'],
            '----:com.apple.iTunes:Movement Name': 'Allegro',
            '----:com.apple.iTunes:Movement': '1',
            '----:com.apple.iTunes:Movement Total': '3'
          }
        })
      );

      const mediaFile = await MediaFile.open(file);
      expect(mediaFile.metadata.common).toMatchObject({ movementNumber: 1, movementTotal: 3 });
      mediaFile.metadata.common.title = 'New title';
      await mediaFile.save();

      const { common, native } = await parseFile(file);
      expect(common.title).toBe('New title');
      expect(common).toMatchObject({
        stik: 2,
        hdVideo: 2,
        showMovement: true,
        categories: ['Classical', 'Music'],
        podcastId: 'episode-1',
        keywords: ['live', 'concert']
      });
      expect(common.movement).toBe('Allegro');
      expect(common).toMatchObject({ movementNumber: 1, movementTotal: 3 });
      expect(native.iTunes).toEqual(
        expect.arrayContaining([
          { id: '©mvn', value: 'Allegro' },
          { id: '©mvi', value: 1 },
          { id: '©mvc', value: 3 }
        ])
      );
      mediaFile.metadata.common.movementNumber = null;
      mediaFile.metadata.common.movementTotal = null;
      await mediaFile.save({ dryRun: true });
      expect((await parseFile(file)).common).toMatchObject({ movementNumber: 1, movementTotal: 3 });
      await mediaFile.save();
      expect((await parseFile(file)).common.movementNumber).toBeUndefined();
      expect(mdat(await fs.readFile(file))).toEqual(mdat(input));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('clears saved canonical movement fields using a pair patch', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-movement-'));
    try {
      const file = path.join(dir, 'track.m4a');
      await fs.writeFile(file, await fixture('aac-faststart'));
      const snapshot = new FileTagSnapshot((await parseFile(file)).common);
      await writeFileTags(file, { movementNumber: 2, movementTotal: 3 }, {}, snapshot);
      expect((await parseFile(file)).common).toMatchObject({ movementNumber: 2, movementTotal: 3 });
      await writeFileTags(file, { title: 'New title' }, {}, snapshot);
      await writeFileTags(file, { movementNumber: null }, {}, snapshot);
      expect((await parseFile(file)).common.movementTotal).toBe(3);

      await writeFileTags(file, { movementIndex: { no: null, of: null } }, {}, snapshot);
      const { common } = await parseFile(file);
      expect(common.movementNumber).toBeUndefined();
      expect(common.movementTotal).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('clears both saved movement components with a null pair and treats a repeated clear as a no-op', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-movement-'));
    try {
      const file = path.join(dir, 'track.m4a');
      await fs.writeFile(file, await fixture('aac-faststart'));
      const snapshot = new FileTagSnapshot((await parseFile(file)).common);
      await writeFileTags(file, { movementNumber: 2, movementTotal: 3 }, {}, snapshot);
      await writeFileTags(file, { movementIndex: null }, {}, snapshot);
      const cleared = await fs.readFile(file);
      const { common } = await parseFile(file);
      expect(common.movementNumber).toBeUndefined();
      expect(common.movementTotal).toBeUndefined();

      await writeFileTags(file, { movementIndex: { no: null, of: null } }, {}, snapshot);
      expect(await fs.readFile(file)).toEqual(cleared);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('writes a replaced item in its place, and a new item last', async () => {
    const input = await updateBuffer(await fixture('aac-faststart'), { title: 'Title', lyrics: 'Words' });
    const ids = async (bytes: Uint8Array) => (await parseBuffer(bytes)).native.iTunes.map(tag => tag.id);
    const before = await ids(input);
    expect(before.indexOf('©nam')).toBeLessThan(before.indexOf('©lyr'));

    const updated = await updateBuffer(input, { title: 'Other title', album: 'New' });

    expect(await ids(updated)).toEqual([...before, '©alb']);
    expect(await updateBuffer(updated, { title: 'Other title' })).toEqual(updated);
  });

  describe('user data text of a QuickTime movie', () => {
    const movie = () => readSample('mp4/quicktime-user-data.mov');
    /** Names of the atoms in the user data of the movie */
    const userData = (bytes: Uint8Array) => {
      const moov = boxes(bytes).find(box => box.type === 'moov')!;
      const udta = boxes(bytes, moov.start + moov.header, moov.end).find(box => box.type === 'udta')!;
      return boxes(bytes, udta.start + udta.header, udta.end).map(box => box.type);
    };

    /** The movie with further text in its user data: a list of texts, each with its language */
    const movieWith = async (texts: Record<string, [language: number, text: string][]>) => {
      const input = await movie();
      const added = Object.entries(texts).map(([name, list]) =>
        atom(
          name,
          Buffer.concat(
            list.map(([language, text]) => {
              const bytes = Buffer.alloc(4 + text.length);
              bytes.writeUInt16BE(text.length, 0);
              bytes.writeUInt16BE(language, 2);
              bytes.write(text, 4, 'latin1');
              return bytes;
            })
          )
        )
      );
      // The user data ends the movie, which ends the file
      const output = Buffer.concat([input, ...added]);
      const moov = boxes(input).find(box => box.type === 'moov')!;
      const udta = boxes(input, moov.start + moov.header, moov.end).find(box => box.type === 'udta')!;
      expect([moov.end, udta.end]).toEqual([input.length, input.length]);
      for (const { start } of [moov, udta]) {
        output.writeUInt32BE(output.length - start, start);
      }
      return output;
    };
    /** Save a movie with MediaFile, and return the saved bytes */
    const save = async (input: Uint8Array, ...edits: ((common: TagPatch) => void)[]) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-mp4-'));
      try {
        const file = path.join(dir, 'movie.mov');
        await fs.writeFile(file, input);
        const media = await MediaFile.open(file);
        for (const edit of edits) {
          edit(media.metadata.common as TagPatch);
          await media.save();
        }
        return new Uint8Array(await fs.readFile(file));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    };
    const english = 0x15c7;
    const german = 0x10b2;

    it('removes the text of a removed field', async () => {
      const input = await movie();
      expect((await parseBuffer(input)).common).toMatchObject({ title: 'Old title', artist: 'Old artist' });

      const updated = await updateBuffer(input, { title: null, genres: null });

      const { common } = await parseBuffer(updated);
      expect(common).toMatchObject({ artist: 'Old artist', date: '2021' });
      expect(common.title).toBeUndefined();
      expect(common.genres).toBeUndefined();
      expect(Buffer.from(mdat(updated))).toEqual(mdat(input));
    });

    it('replaces the text of a changed field and keeps the text of others', async () => {
      const input = await movie();
      expect(userData(input)).toEqual(['©ART', '©nam', '©day', '©gen']);

      const updated = await updateBuffer(input, { title: 'New title', year: 2022 });

      expect(userData(updated)).toEqual(['©ART', '©gen', 'meta']);
      expect((await parseBuffer(updated)).common).toMatchObject({
        title: 'New title',
        artist: 'Old artist',
        year: 2022,
        genres: ['Ambient']
      });
    });

    it('removes a field of which the text has another name than the metadata item', async () => {
      const input = await readSample('mp4/sample_640x360.mov');
      expect((await parseBuffer(input)).common.encodedBy).toBe('Lavf57.83.100');

      const updated = await updateBuffer(input, { encodedBy: null });

      expect((await parseBuffer(updated)).common.encodedBy).toBeUndefined();
    });

    it('removes the text of the composer with the composer, and keeps it when the comments are removed', async () => {
      // '©com' is the composer in user data, and a comment as metadata item
      const input = Buffer.from(await movie());
      input.write('©com', input.indexOf('©gen', 'latin1'), 'latin1');

      expect(userData(await updateBuffer(input, { comments: null }))).toContain('©com');
      expect(userData(await updateBuffer(input, { composers: null }))).not.toContain('©com');
      expect(userData(await updateBuffer(input, { composers: ['New composer'] }))).not.toContain('©com');
    });

    it('reads a picture only when it is written', async () => {
      let reads = 0;
      class Cover {
        data = Uint8Array.of(0xff, 0xd8, 0xff);
        get format() {
          return reads++ === 0 ? 'image/jpeg' : '';
        }
      }
      // The media precedes the movie, which is then built once
      const updated = await updateBuffer(await readSample('mp4/alac.m4a'), { picture: [new Cover()] });

      expect((await parseBuffer(updated)).common.picture).toHaveLength(1);
    });

    it('saves the removal of a field through MediaFile', async () => {
      const saved = await save(await movie(), common => {
        common.title = null;
      });
      expect((await parseBuffer(saved)).common.title).toBeUndefined();
    });

    it('keeps the text of fields which did not change through MediaFile', async () => {
      const input = await movieWith({
        '©alb': [
          [english, 'Album'],
          [german, 'Albumtitel']
        ],
        '©wrt': [[english, 'Writer']],
        '©com': [[english, 'Composer']]
      });
      expect((await parseBuffer(input)).common).toMatchObject({ album: 'Album', composers: ['Writer'] });

      const unedited = await save(input, () => undefined);
      expect(userData(unedited).filter(name => name !== 'meta')).toEqual(userData(input));

      const saved = await save(input, common => {
        common.title = 'New title';
      });
      expect(userData(saved)).toEqual(['©ART', '©day', '©gen', '©alb', '©wrt', '©com', 'meta']);
      expect(Buffer.from(saved).includes('Albumtitel')).toBe(true);
      expect((await parseBuffer(saved)).common).toMatchObject({ title: 'New title', album: 'Album' });

      const composed = await save(input, common => {
        common.composers = ['New composer'];
      });
      expect(userData(composed)).toEqual(['©ART', '©nam', '©day', '©gen', '©alb', 'meta']);
      expect((await parseBuffer(composed)).common.composers).toEqual(['New composer']);
    });

    it('replaces the text of an artist of which only the list changed', async () => {
      const saved = await save(await movie(), common => {
        common.artists = ['Old artist', 'New artist'];
      });
      expect(userData(saved)).not.toContain('©ART');
    });

    it('keeps the last value of a field which is set back to the loaded text', async () => {
      const saved = await save(
        await movie(),
        common => {
          common.title = 'New title';
        },
        common => {
          common.title = 'Old title';
        }
      );
      expect(userData(saved)).not.toContain('©nam');
      expect((await parseBuffer(saved)).common.title).toBe('Old title');
    });
  });

  it('removes MP4 movement name and index tags when cleared', async () => {
    const input = await updateBuffer(await fixture('aac-faststart'), {
      movement: 'Allegro',
      movementNumber: 1,
      movementTotal: 3,
      native: {
        '----:com.apple.iTunes:Movement Name': 'Allegro',
        '----:com.apple.iTunes:Movement': '1/3',
        '----:com.apple.iTunes:Movement Total': '3'
      }
    });

    const output = await updateBuffer(input, { movement: null, movementNumber: null, movementTotal: null });
    const { common, native } = await parseBuffer(output, 'audio/mp4');
    expect(common.movement).toBeUndefined();
    expect(common.movementNumber).toBeUndefined();
    const ids = (native.iTunes ?? []).map(tag => tag.id);
    for (const id of [
      '©mvn',
      '©mvi',
      '©mvc',
      '----:com.apple.iTunes:Movement Name',
      '----:com.apple.iTunes:Movement',
      '----:com.apple.iTunes:Movement Total'
    ]) {
      expect(ids).not.toContain(id);
    }
    expect(mdat(output)).toEqual(mdat(input));
  });

  it('preserves explicit movement components when removing the MP4 movement name', async () => {
    const input = await updateBuffer(await fixture('aac-faststart'), {
      movement: 'Allegro',
      movementNumber: 1,
      movementTotal: 3
    });
    const output = await updateBuffer(input, { movement: null, movementNumber: 2 });
    const { common } = await parseBuffer(output, 'audio/mp4');
    expect(common.movement).toBeUndefined();
    expect(common.movementNumber).toBe(2);
    expect(common.movementTotal).toBe(3);
    expect(mdat(output)).toEqual(mdat(input));
  });

  it('preserves the total in a combined movement alias when editing only the number', async () => {
    const input = await updateBuffer(await fixture('aac-faststart'), {
      native: { '----:com.apple.iTunes:Movement': '1/3' }
    });
    const output = await updateBuffer(input, { movementNumber: 2 });
    expect((await parseBuffer(output, 'audio/mp4')).common).toMatchObject({ movementNumber: 2, movementTotal: 3 });
  });

  it('rejects an MP4 movement number that exceeds int32', async () => {
    const input = await fixture('aac-faststart');
    await expect(updateBuffer(input, { movementIndex: { no: 0x80000000, of: null } })).rejects.toThrow(
      'MP4 movement number exceeds int32'
    );
  });

  it('rejects replaceId3 for MP4', async () => {
    const input = await fixture('aac-faststart');
    await expect(updateBuffer(input, { title: 'Unsafe' }, { replaceId3: true })).rejects.toBeInstanceOf(
      UnsupportedFeatureError
    );
  });

  it('rejects malformed top-level atom sizes', async () => {
    const input = await fixture('aac-faststart');
    const movie = boxes(input).find(b => b.type === 'moov')!;
    input.writeUInt32BE(7, movie.start);
    await expect(updateBuffer(input, { title: 'Bad' })).rejects.toBeInstanceOf(InvalidFileError);
  });
});

describe('MP4 existing-common write parity', () => {
  // Literal external names, independent of the library's common mapping tables.
  const fields = [
    ['djMixers', '----:com.apple.iTunes:DJMIXER', ['DJ One', 'DJ Two']],
    ['mbTrmId', '----:com.apple.iTunes:MusicBrainz TRM Id', 'trm-id'],
    ['acoustId', '----:com.apple.iTunes:Acoustid Id', 'acoustid-id'],
    ['acoustIdFingerprint', '----:com.apple.iTunes:Acoustid Fingerprint', 'fingerprint-value'],
    ['musicIpPuid', '----:com.apple.iTunes:MusicIP PUID', 'puid-id'],
    ['musicIpFingerprint', '----:com.apple.iTunes:fingerprint', 'musicip-value'],
    ['tvShow', 'tvsh', 'A Show'],
    ['tvShowSort', 'sosn', 'Show, A'],
    ['tvEpisodeId', 'tven', 'Episode ID'],
    ['tvNetwork', 'tvnn', 'Network'],
    ['podcastUrl', 'purl', 'https://example.org/podcast.xml']
  ] as const satisfies readonly (readonly [keyof ICommonTagsResult, string, unknown])[];

  it.each(fields)('reads, rewrites and removes %s using its native key %s', async (field, key, value) => {
    const input = await fixture('alac');
    const seeded = await updateBuffer(input, { native: { [key]: value } });
    expect((await parseBuffer(seeded)).common[field]).toEqual(value);
    const output = await updateBuffer(input, { [field]: value });
    expect((await parseBuffer(output)).common[field]).toEqual(value);
    expect(orderTags((await parseBuffer(output)).native.iTunes)[key]).toEqual(Array.isArray(value) ? value : [value]);
    const kept = await updateBuffer(output, { title: 'Unrelated' });
    expect((await parseBuffer(kept)).common[field]).toEqual(value);
    const removed = await updateBuffer(kept, { [field]: null });
    const parsed = await parseBuffer(removed);
    expect(parsed.common[field]).toBeUndefined();
    expect(orderTags(parsed.native.iTunes)[key]).toBeUndefined();
    for (const buffer of [seeded, output, kept, removed]) {
      expect(Buffer.from(mdat(buffer))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(buffer)).toEqual(chunkHeads(input));
    }
  });

  function itemData(bytes: Uint8Array, key: string): Uint8Array {
    let children = boxes(bytes);
    for (const type of ['moov', 'udta', 'meta', 'ilst', key, 'data']) {
      const child = children.find(box => box.type === type)!;
      const start = child.start + child.header;
      if (type === 'data') {
        return bytes.subarray(start, child.end);
      }
      children = boxes(bytes, start + (type === 'meta' ? 4 : 0), child.end);
    }
    throw new Error('Missing data atom');
  }

  for (const [field, key] of [
    ['tvSeason', 'tvsn'],
    ['tvEpisode', 'tves']
  ] as const) {
    it.each([0, 1, 0x7fffffff, 0x80000000, Number.MAX_SAFE_INTEGER])(
      `stores ${field} %s as a typed integer`,
      async value => {
        const input = await fixture('alac');
        const output = await updateBuffer(input, { [field]: value });
        const data = itemData(output, key);
        expect(Token.UINT32_BE.get(data, 0)).toBe(21);
        expect(data.length).toBe(8 + (value <= 0x7fffffff ? 4 : 8));
        expect((await parseBuffer(output)).common[field]).toBe(value);
        const removed = await updateBuffer(output, { [field]: null });
        const parsed = await parseBuffer(removed);
        expect(parsed.common[field]).toBeUndefined();
        expect(orderTags(parsed.native.iTunes)[key]).toBeUndefined();
        expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      }
    );

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '3'])(
      `rejects invalid ${field} %s`,
      async value => {
        await expect(updateBuffer(await fixture('alac'), { [field]: value } as TagPatch)).rejects.toBeInstanceOf(
          InvalidPatchError
        );
      }
    );
  }

  it.each([true, false])('stores podcast %s as a one-byte integer, and removes it', async value => {
    const output = await updateBuffer(await fixture('alac'), { podcast: value });
    const data = itemData(output, 'pcst');
    expect(Array.from(data)).toEqual([0, 0, 0, 21, 0, 0, 0, 0, value ? 1 : 0]);
    expect((await parseBuffer(output)).common.podcast).toBe(value);
    const removed = await parseBuffer(await updateBuffer(output, { podcast: null }));
    expect(removed.common.podcast).toBeUndefined();
    expect(orderTags(removed.native.iTunes).pcst).toBeUndefined();
  });

  it.each([0, 1, 'true'])('rejects invalid podcast %s', async value => {
    await expect(updateBuffer(await fixture('alac'), { podcast: value } as unknown as TagPatch)).rejects.toBeInstanceOf(
      InvalidPatchError
    );
  });

  it.each(['tvsn', 'tves', 'pcst'])('requires a raw native item body for %s', async key => {
    await expect(updateBuffer(await fixture('alac'), { native: { [key]: '1' } })).rejects.toBeInstanceOf(
      InvalidPatchError
    );
    const width = key === 'pcst' ? 1 : 4;
    const data = Buffer.alloc(8 + width);
    data.writeUInt32BE(21);
    data[data.length - 1] = 1;
    const output = await updateBuffer(await fixture('alac'), { native: { [key]: atom('data', data) } });
    expect(orderTags((await parseBuffer(output)).native.iTunes)[key]).toEqual([1]);
  });

  it('encodes structured ReplayGain fields as scalar text and removes them independently', async () => {
    const fields = {
      replayGainTrackMinMax: [10, 120],
      replayGainAlbumMinMax: [20, 200],
      replayGainUndo: { leftChannel: -3, rightChannel: 5 }
    } satisfies TagPatch;
    const native = {
      '----:com.apple.iTunes:replaygain_track_minmax': '10,120',
      '----:com.apple.iTunes:replaygain_album_minmax': '20,200',
      '----:com.apple.iTunes:replaygain_undo': '-3,5'
    };
    const input = await fixture('alac');
    const seeded = await updateBuffer(input, { native });
    expect((await parseBuffer(seeded)).common).toMatchObject(fields);
    const output = await updateBuffer(input, fields);
    const parsed = await parseBuffer(output);
    expect(parsed.common).toMatchObject(fields);
    expect(orderTags(parsed.native.iTunes)).toMatchObject(
      Object.fromEntries(Object.entries(native).map(([key, value]) => [key, [value]]))
    );
    const removed = await parseBuffer(
      await updateBuffer(output, { replayGainTrackMinMax: null, replayGainUndo: null })
    );
    expect(removed.common.replayGainTrackMinMax).toBeUndefined();
    expect(removed.common.replayGainUndo).toBeUndefined();
    expect(removed.common.replayGainAlbumMinMax).toEqual(fields.replayGainAlbumMinMax);
  });

  it.each([
    { replayGainTrackMinMax: [1] },
    { replayGainAlbumMinMax: [1, Number.NaN] },
    { replayGainUndo: { leftChannel: 0.5, rightChannel: 1 } }
  ])('rejects malformed structured ReplayGain fields %j', async patch => {
    await expect(updateBuffer(await fixture('alac'), patch)).rejects.toBeInstanceOf(InvalidPatchError);
  });
});
