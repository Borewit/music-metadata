import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as Token from 'token-types';
import { describe, expect, it, vi } from 'vitest';
import {
  type IChapter,
  type ICommonTagsResult,
  InvalidFileError,
  InvalidPatchError,
  MediaFile,
  orderTags,
  parseBuffer,
  parseFile,
  parseStream,
  type TagPatch,
  UnsupportedFeatureError,
  updateBuffer,
  updateFile,
  WriteError,
  type WriteOptions
} from '../lib/index.js';
import { updateBuffer as updateBrowserBuffer } from '../lib/write/browser.js';
import * as sources from '../lib/write/core/source.js';
import { openSource } from '../lib/write/core/source.js';
import { FileTagSnapshot, writeFileTags } from '../lib/write/file.js';
import { relocateFragments } from '../lib/write/mp4/fragments.js';
import { buildMp4Update } from '../lib/write/mp4/mp4.js';
import { quickTimeTrack } from '../lib/write/mp4/quicktime.js';
import * as mp4Tags from '../lib/write/mp4/tags.js';
import * as mp4Boxes from './helpers/mp4-boxes.js';
import { readTags } from './helpers/read.js';

const fixture = (name: string) => fs.readFile(fileURLToPath(new URL(`./samples/mp4/${name}.m4a`, import.meta.url)));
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

interface Atom {
  type: string;
  start: number;
  end: number;
  header: number;
}
function boxes(bytes: Uint8Array, start = 0, end = bytes.length): Atom[] {
  const result: Atom[] = [];
  while (start < end) {
    const raw = Token.UINT32_BE.get(bytes, start);
    const size = raw === 1 ? Number(Token.UINT64_BE.get(bytes, start + 8)) : raw || end - start;
    result.push({
      type: Buffer.from(bytes.subarray(start + 4, start + 8)).toString('latin1'),
      start,
      end: start + size,
      header: raw === 1 ? 16 : 8
    });
    start += size;
  }
  return result;
}
const atom = (type: string, body: Uint8Array) => {
  const result = Buffer.alloc(8 + body.length);
  result.writeUInt32BE(result.length);
  result.write(type, 4, 'latin1');
  result.set(body, 8);
  return result;
};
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
        if (length === 1024 * 1024 && ++largeReads === 2 && fail) {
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

describe('MP4 structure variants', () => {
  const rewrite = (bytes: Uint8Array, transform: (box: Atom, body: Uint8Array) => Uint8Array | null): Buffer =>
    Buffer.concat(
      boxes(bytes).flatMap(box => {
        let body = bytes.subarray(box.start + box.header, box.end);
        if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'udta'].includes(box.type)) {
          body = rewrite(body, transform);
        }
        const replacement = transform(box, body);
        return replacement === null ? [] : [atom(box.type, replacement)];
      })
    );

  // Independent behavioral counterparts to Mutagen's MP4 duplicate/binary/bad-item cases.
  const mapItems = (input: Uint8Array, transform: (items: Uint8Array) => Uint8Array) =>
    rewrite(input, (box, body) =>
      box.type !== 'meta'
        ? body
        : Buffer.concat([
            body.subarray(0, 4),
            ...boxes(body, 4).map(child =>
              child.type === 'ilst'
                ? atom('ilst', transform(body.subarray(child.start + child.header, child.end)))
                : body.subarray(child.start, child.end)
            )
          ])
    );
  const textData = (text: string) =>
    atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(text)]));
  const freeformBody = (name: string, ...data: Uint8Array[]) =>
    Buffer.concat([
      atom('mean', Buffer.concat([Buffer.alloc(4), Buffer.from('com.apple.iTunes')])),
      atom('name', Buffer.concat([Buffer.alloc(4), Buffer.from(name)])),
      ...data
    ]);

  describe('Nero chapters', () => {
    const chapterFixture = (name = 'chapters-leading') =>
      fs.readFile(fileURLToPath(new URL(`./samples/mp4/${name}.m4b`, import.meta.url)));
    const movieChildren = (bytes: Uint8Array) => {
      const movie = boxes(bytes).find(box => box.type === 'moov')!;
      return boxes(bytes, movie.start + movie.header, movie.end);
    };
    const chapterLists = (bytes: Uint8Array) =>
      movieChildren(bytes)
        .filter(box => box.type === 'udta')
        .flatMap(box => boxes(bytes, box.start + box.header, box.end).filter(child => child.type === 'chpl'));
    const tracks = (bytes: Uint8Array) => movieChildren(bytes).filter(box => box.type === 'trak');
    const chapterRefs = (bytes: Uint8Array) =>
      tracks(bytes).flatMap(track =>
        boxes(bytes, track.start + track.header, track.end)
          .filter(box => box.type === 'tref')
          .flatMap(box => boxes(bytes, box.start + box.header, box.end).filter(child => child.type === 'chap'))
      );
    const readChapters = async (bytes: Uint8Array) => {
      const metadata = await parseBuffer(bytes, 'audio/mp4', { includeChapters: true });
      expect(metadata.common.chapters).toBe(metadata.format.chapters);
      return metadata.common.chapters;
    };
    const replacement: readonly IChapter[] = Object.freeze([
      Object.freeze({ title: '序章 🎵', start: 0, end: 3000, timeScale: 1000 }),
      Object.freeze({ title: '', start: 3, end: 7 }),
      Object.freeze({ title: 'Finale', start: 70_000_000, timeScale: 10_000_000 })
    ]);
    const expected = [
      { title: '序章 🎵', start: 0, end: 30_000_000, timeScale: 10_000_000 },
      { title: '', start: 30_000_000, end: 70_000_000, timeScale: 10_000_000 },
      { title: 'Finale', start: 70_000_000, end: 100_080_000, timeScale: 10_000_000 }
    ];
    // These transformations affect moov only. Keep the playable fixture's media
    // references valid when its leading moov grows or shrinks.
    const alter = (input: Uint8Array, transform: Parameters<typeof rewrite>[1]) => {
      const modified = rewrite(input, transform);
      const movie = boxes(input).find(box => box.type === 'moov')!;
      const media = boxes(input).find(box => box.type === 'mdat')!;
      const delta = movie.end <= media.start ? modified.length - input.length : 0;
      return rewrite(modified, (box, body) => {
        if (box.type === 'stco') {
          const updated = Buffer.from(body);
          for (let p = 8; p < updated.length; p += 4) {
            updated.writeUInt32BE(updated.readUInt32BE(p) + delta, p);
          }
          return updated;
        }
        return body;
      });
    };

    it('writes common metadata, including lyrics and chapters, as a Nero list', async () => {
      const input = await chapterFixture('chapters-nero');
      const common: ICommonTagsResult = {
        title: 'Common metadata',
        lyrics: [{ text: 'First line\nSecond line', contentType: 1, timeStampFormat: 2, syncText: [] }],
        chapters: [
          { title: 'Opening', start: 0 },
          { title: 'Next', start: 3 }
        ]
      };
      const copy = structuredClone(common);
      const output = await updateBuffer(input, common);
      const metadata = await parseBuffer(output, 'audio/mp4', { includeChapters: true });
      expect(metadata.common.title).toBe(common.title);
      expect(metadata.common.lyrics?.[0].text).toBe(common.lyrics?.[0].text);
      expect(
        metadata.common.chapters?.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))
      ).toEqual(common.chapters);
      expect(metadata.common.chapters).toBe(metadata.format.chapters);
      expect(chapterLists(output)).toHaveLength(1);
      expect(chapterRefs(output)).toHaveLength(0);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(common).toEqual(copy);
    });

    it.each(['chapters-leading', 'chapters-nero'])(
      'preserves unchanged %s chapters during unrelated MediaFile saves',
      async name => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapter-preservation-'));
        try {
          const file = path.join(directory, 'book.m4b');
          const input = await chapterFixture(name);
          await fs.writeFile(file, input);
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          const before = structuredClone(mediaFile.metadata.common.chapters);
          expect(before).toHaveLength(3);
          mediaFile.metadata.common.lyrics = [{ text: 'Words', contentType: 1, timeStampFormat: 2, syncText: [] }];
          for (const atomic of [true, false]) {
            mediaFile.metadata.common.title = `Title (${atomic})`;
            await mediaFile.save({ atomic });
            const output = await fs.readFile(file);
            const saved = await parseFile(file, { includeChapters: true });
            expect(saved.common.title).toBe(mediaFile.metadata.common.title);
            expect(saved.common.lyrics?.[0].text).toBe('Words');
            expect(saved.common.chapters).toEqual(before);
            expect(chapterRefs(output)).toHaveLength(chapterRefs(input).length);
            expect(chapterLists(output)).toHaveLength(chapterLists(input).length);
            expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
            expect((await mediaFile.save({ atomic })).bytesWritten).toBe(0);
          }
          expect(mediaFile.metadata.common.chapters).toEqual(before);
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      }
    );

    it('saves edited common chapters and tracks replacements and removals without updating a dry-run snapshot', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapter-edits-'));
      try {
        const file = path.join(directory, 'book.m4b');
        const input = await chapterFixture('chapters-nero');
        await fs.writeFile(file, input);
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        mediaFile.metadata.common.chapters = [
          { title: 'Edited', start: 0 },
          { title: 'Next', start: 3 }
        ];
        await mediaFile.save({ dryRun: true });
        expect(await fs.readFile(file)).toEqual(input);
        await mediaFile.save();
        expect(
          (await parseFile(file, { includeChapters: true })).common.chapters?.map(chapter => chapter.title)
        ).toEqual(['Edited', 'Next']);
        expect((await mediaFile.save()).bytesWritten).toBe(0);
        mediaFile.metadata.common.chapters = [];
        await mediaFile.save();
        expect((await parseFile(file, { includeChapters: true })).common.chapters).toBeUndefined();
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    it('captures submitted chapter contents while preserving edits made during a save', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapter-snapshot-'));
      try {
        const file = path.join(directory, 'book.m4b');
        await fs.writeFile(file, await chapterFixture('chapters-nero'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        mediaFile.metadata.common.chapters![0].title = 'Submitted';
        const pending = mediaFile.save();
        mediaFile.metadata.common.chapters![0].title = 'Later';
        await pending;
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Submitted');
        expect(mediaFile.metadata.common.chapters?.[0].title).toBe('Later');
        await mediaFile.save();
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Later');
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    it.each([
      { atomic: true, restoreLoaded: false },
      { atomic: false, restoreLoaded: false },
      { atomic: true, restoreLoaded: true },
      { atomic: false, restoreLoaded: true }
    ])('serializes queued chapter saves with $atomic atomic writes and $restoreLoaded restoration', async options => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapter-queue-'));
      let release: () => void;
      const waiting = new Promise<void>(resolve => {
        release = resolve;
      });
      const originalOpenSource = sources.openSource;
      const pending: Promise<unknown>[] = [];
      let open: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const file = path.join(directory, 'book.m4b');
        await fs.writeFile(file, await chapterFixture('chapters-nero'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        const loaded = structuredClone(mediaFile.metadata.common.chapters!);
        open = vi.spyOn(sources, 'openSource').mockImplementationOnce(async filePath => {
          await waiting;
          return originalOpenSource(filePath);
        });
        mediaFile.metadata.common.chapters![0].title = 'First';
        pending.push(mediaFile.save({ atomic: options.atomic }));
        mediaFile.metadata.common.chapters = structuredClone(loaded);
        const queuedTitle = options.restoreLoaded ? loaded[0].title : 'Queued';
        mediaFile.metadata.common.chapters[0].title = queuedTitle;
        pending.push(mediaFile.save({ atomic: options.atomic }));
        mediaFile.metadata.common.chapters[0].title = 'Later';
        await Promise.resolve();
        const openedWhilePending = open.mock.calls.length;
        release();
        await Promise.all(pending);
        expect(openedWhilePending).toBe(1);
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe(queuedTitle);
        expect(mediaFile.metadata.common.chapters[0].title).toBe('Later');
        await mediaFile.save({ atomic: options.atomic });
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Later');
        expect((await mediaFile.save({ atomic: options.atomic })).bytesWritten).toBe(0);
      } finally {
        release();
        await Promise.allSettled(pending);
        open?.mockRestore();
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    it('continues queued chapter saves after a failed save', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapter-queue-failure-'));
      try {
        const file = path.join(directory, 'book.m4b');
        await fs.writeFile(file, await chapterFixture('chapters-nero'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        mediaFile.metadata.common.chapters = [{ title: 'Invalid', start: -1 }];
        const failed = mediaFile.save();
        mediaFile.metadata.common.chapters = [{ title: 'Valid', start: 0 }];
        const saved = mediaFile.save();
        await Promise.all([expect(failed).rejects.toBeInstanceOf(InvalidPatchError), saved]);
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Valid');
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    it.each(['chapters-leading', 'chapters-nero'])('preserves omitted chapters while editing %s tags', async name => {
      const input = await chapterFixture(name);
      const output = await updateBuffer(input, { title: 'Unrelated', chapters: undefined });
      expect(await readChapters(output)).toEqual(await readChapters(input));
      expect(chapterRefs(output)).toHaveLength(chapterRefs(input).length);
      expect(chapterLists(output)).toHaveLength(chapterLists(input).length);
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    });

    it.each(['chapters-leading', 'chapters-nero'])(
      'replaces %s chapters and preserves media and ownership',
      async name => {
        const input = await chapterFixture(name);
        const copy = Buffer.from(input);
        const output = await updateBuffer(input, { chapters: replacement, title: 'Edited' });
        expect(input).toEqual(copy);
        expect(await readChapters(output)).toEqual(expected);
        expect((await readTags(output)).common.title).toBe('Edited');
        expect(chapterLists(output)).toHaveLength(1);
        expect(chapterRefs(output)).toHaveLength(0);
        expect(tracks(output)).toHaveLength(1);
        expect(chunkHeads(output)).toEqual(chunkHeads(input).slice(0, offsets(output).length));
        expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
        const again = await updateBuffer(output, { chapters: [{ title: 'Only', start: 0 }] });
        expect(await readChapters(again)).toEqual([
          { title: 'Only', start: 0, end: 100_080_000, timeScale: 10_000_000 }
        ]);
        expect(chapterLists(again)).toHaveLength(1);
        expect(Buffer.from(mdat(again))).toEqual(Buffer.from(mdat(input)));
      }
    );

    for (const name of ['chapters-leading', 'chapters-nero']) {
      it.each([{ chapters: null }, { chapters: [] }] as const)(
        `removes ${name} chapters with %j`,
        async ({ chapters }) => {
          const input = await chapterFixture(name);
          const output = await updateBuffer(input, { chapters });
          expect(await readChapters(output)).toBeUndefined();
          expect(chapterLists(output)).toHaveLength(0);
          expect(chapterRefs(output)).toHaveLength(0);
          expect(tracks(output)).toHaveLength(1);
          expect(chunkHeads(output)).toEqual(chunkHeads(input).slice(0, offsets(output).length));
          expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
        }
      );
    }

    it.each(['existing', 'without meta', 'without udta', 'root meta', 'multiple udta'])(
      'inserts one list into %s metadata',
      async shape => {
        let input: Buffer = await chapterFixture('chapters-nero');
        if (shape === 'without meta' || shape === 'without udta') {
          input = alter(input, (box, body) =>
            box.type === (shape === 'without meta' ? 'meta' : 'udta') ? null : body
          );
        } else if (shape === 'root meta') {
          const udta = movieChildren(input).find(box => box.type === 'udta')!;
          const meta = boxes(input, udta.start + udta.header, udta.end).find(box => box.type === 'meta')!;
          const raw = input.subarray(meta.start, meta.end);
          input = alter(input, (box, body) =>
            box.type === 'udta' ? null : box.type === 'moov' ? Buffer.concat([body, raw]) : body
          );
        } else if (shape === 'multiple udta') {
          const old = atom('chpl', Buffer.from([0, 0, 0, 0, 0]));
          input = alter(input, (box, body) =>
            box.type === 'moov' ? Buffer.concat([body, atom('udta', old), atom('udta', old)]) : body
          );
        }
        const output = await updateBuffer(input, { chapters: replacement, title: 'Created' });
        expect(await readChapters(output)).toEqual(expected);
        expect(chapterLists(output)).toHaveLength(1);
        expect((await readTags(output)).common.title).toBe('Created');
        expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
        expect(chunkHeads(output)).toEqual(chunkHeads(input));
      }
    );

    it.each(['bytes', 'blob'])('supports browser %s updates from a borrowed view', async kind => {
      const input = await chapterFixture('chapters-nero');
      const backing = Buffer.concat([Buffer.alloc(17, 0xa5), input, Buffer.alloc(19, 0x5a)]);
      const copy = Buffer.from(backing);
      const view = backing.subarray(17, 17 + input.length);
      const output = await updateBrowserBuffer(kind === 'bytes' ? view : new Blob([view]), { chapters: replacement });
      expect(backing).toEqual(copy);
      expect(await readChapters(output)).toEqual(expected);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    });

    it('supports file backup, dry-run and rejection without side effects', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp4-chapters-'));
      try {
        const input = await chapterFixture();
        const file = path.join(dir, 'book.m4b');
        await fs.writeFile(file, input);
        const dry = await updateFile(file, { chapters: replacement }, { dryRun: true, backup: true });
        expect(await fs.readFile(file)).toEqual(input);
        expect(await fs.readdir(dir)).toEqual(['book.m4b']);
        await expect(
          updateFile(file, { chapters: [{ title: 'Bad', start: -1 }] }, { backup: true })
        ).rejects.toBeInstanceOf(InvalidPatchError);
        expect(await fs.readFile(file)).toEqual(input);
        expect(await fs.readdir(dir)).toEqual(['book.m4b']);
        const written = await updateFile(file, { chapters: replacement }, { backup: true });
        expect(written.bytesWritten).toBe(dry.bytesWritten);
        expect((await parseFile(file, { includeChapters: true })).format.chapters).toEqual(expected);
        expect(await fs.readFile(`${file}.bak`)).toEqual(input);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('accepts exactly 255 chapters and 255 UTF-8 title bytes', async () => {
      const input = await chapterFixture('chapters-nero');
      const title = '界'.repeat(85);
      const chapters = Array.from({ length: 255 }, (_, i) => ({ title, start: i / 100 }));
      const output = await updateBuffer(input, { chapters });
      expect(await readChapters(output)).toEqual(
        chapters.map((chapter, index) => ({
          ...chapter,
          start: Math.round(chapter.start * 10_000_000),
          end: index + 1 < chapters.length ? (index + 1) * 100_000 : 100_080_000,
          timeScale: 10_000_000
        }))
      );
      expect(chapterLists(output)).toHaveLength(1);
    });

    it('round-trips reader chapter units and accepts matching explicit ends', async () => {
      const input = await chapterFixture();
      const metadata = await parseBuffer(input, 'audio/mp4', { includeChapters: true });
      const chapters = metadata.format.chapters!.map((chapter, i, all) => ({
        ...chapter,
        end: all[i + 1]?.start ?? metadata.format.containerDuration! * chapter.timeScale!
      }));
      const output = await updateBuffer(input, { chapters });
      expect(await readChapters(output)).toEqual([
        { title: 'Opening Credits', start: 0, end: 30_000_000, timeScale: 10_000_000 },
        { title: 'Chapter 1', start: 30_000_000, end: 70_000_000, timeScale: 10_000_000 },
        { title: 'Chapter 2', start: 70_000_000, end: 100_080_000, timeScale: 10_000_000 }
      ]);
    });

    it('round-trips derived Nero ends without rewriting the chapter boundaries', async () => {
      const input = await chapterFixture('chapters-nero');
      const chapters = await readChapters(input);
      const output = await updateBuffer(input, { chapters });
      expect(await readChapters(output)).toEqual(chapters);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    });

    it('does not silently extend a QuickTime sample end to the Nero final boundary', async () => {
      const input = await chapterFixture('chapters-leading');
      const chapters = await readChapters(input);
      expect(chapters.at(-1).end).toBe(10_000);
      await expect(updateBuffer(input, { chapters })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    });

    const wideHeader = (type: string, body: Uint8Array) => {
      const wide = Buffer.alloc(body.length + 12);
      wide.set(body.subarray(0, 4));
      wide[0] = 1;
      wide.writeBigUInt64BE(BigInt(Token.UINT32_BE.get(body, 4)), 4);
      wide.writeBigUInt64BE(BigInt(Token.UINT32_BE.get(body, 8)), 12);
      if (type === 'mvhd') {
        wide.set(body.subarray(12, 16), 20);
        wide.writeBigUInt64BE(BigInt(Token.UINT32_BE.get(body, 16)), 24);
        wide.set(body.subarray(20), 32);
      } else {
        wide.set(body.subarray(12, 20), 20);
        wide.writeBigUInt64BE(BigInt(Token.UINT32_BE.get(body, 20)), 28);
        wide.set(body.subarray(24), 36);
      }
      return wide;
    };

    it.each(['text', 'sbtl'])('retires %s chapter tracks with version-1 movie and track headers', async handler => {
      const input = alter(await chapterFixture(), (box, body) => {
        if (box.type === 'mvhd' || box.type === 'tkhd') {
          return wideHeader(box.type, body);
        }
        if (box.type === 'hdlr' && Buffer.from(body.subarray(8, 12)).toString('latin1') === 'text') {
          const changed = Buffer.from(body);
          changed.write(handler, 8, 'latin1');
          return changed;
        }
        return body;
      });
      const output = await updateBuffer(input, { chapters: replacement });
      expect(await readChapters(output)).toEqual(expected);
      expect(tracks(output)).toHaveLength(1);
      expect(chapterRefs(output)).toHaveLength(0);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input).slice(0, offsets(output).length));
    });

    it.each([
      { version: 0, handler: 'text', flags: 1 },
      { version: 0, handler: 'sbtl', flags: 3 },
      { version: 1, handler: 'text', flags: 5 },
      { version: 1, handler: 'sbtl', flags: 7 }
    ])('preserves enabled $handler tracks with v$version tkhd flags $flags', async ({ version, handler, flags }) => {
      const input = alter(await chapterFixture(), (box, body) => {
        if (box.type === 'tkhd' && Token.UINT32_BE.get(body, 12) === 2) {
          const header = version === 1 ? wideHeader(box.type, body) : Buffer.from(body);
          header.writeUIntBE(flags, 1, 3);
          return header;
        }
        if (box.type === 'hdlr' && Buffer.from(body.subarray(8, 12)).toString('latin1') === 'text') {
          const changed = Buffer.from(body);
          changed.write(handler, 8, 'latin1');
          return changed;
        }
        return body;
      });
      const copy = Buffer.from(input);
      for (const chapters of [replacement, null, []]) {
        await expect(updateBuffer(input, { chapters })).rejects.toBeInstanceOf(UnsupportedFeatureError);
        expect(input).toEqual(copy);
      }
      const output = await updateBuffer(input, { title: 'Unrelated' });
      expect(tracks(output)).toHaveLength(2);
      expect(chapterRefs(output)).toHaveLength(1);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      const track = tracks(output)[1];
      const header = boxes(output, track.start + track.header, track.end).find(box => box.type === 'tkhd')!;
      expect(Buffer.from(output).readUIntBE(header.start + header.header + 1, 3)).toBe(flags);
    });

    it('preserves exact Nero ticks near the safe-integer limit', async () => {
      const input = alter(await chapterFixture('chapters-nero'), (box, body) => {
        if (box.type !== 'mvhd') {
          return body;
        }
        const wide = wideHeader(box.type, body);
        wide.writeUInt32BE(10_000_000, 20);
        wide.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER), 24);
        return wide;
      });
      const chapters = [{ title: 'Exact', start: Number.MAX_SAFE_INTEGER - 1, timeScale: 10_000_000 }];
      const output = await updateBuffer(input, { chapters });
      expect(await readChapters(output)).toEqual(chapters);
    });

    it('plans chapter edits without reading media or taking ownership of a borrowed source', async () => {
      const input = await chapterFixture();
      const before = Buffer.from(input);
      const movie = boxes(input).find(box => box.type === 'moov')!;
      const backing = await openSource(input);
      const source: sources.ByteSource = {
        size: input.length,
        tokenizer: backing.tokenizer,
        read: vi.fn(async (offset, length) => {
          if (length > 16 && (offset !== movie.start || length !== movie.end - movie.start)) {
            throw new Error('Unexpected media payload read');
          }
          return input.subarray(offset, offset + length);
        }),
        close: vi.fn(async () => {
          // A borrowed source remains owned by the caller.
        })
      };
      try {
        const position = backing.tokenizer.position;
        const plan = await buildMp4Update(source, { chapters: replacement }, {});
        expect(source.close).not.toHaveBeenCalled();
        expect(backing.tokenizer.position).toBe(position);
        expect(input).toEqual(before);
        const output = Buffer.concat(
          plan.chunks.map(chunk =>
            chunk instanceof Uint8Array ? chunk : input.subarray(chunk.offset, chunk.offset + chunk.length)
          )
        );
        expect(await readChapters(output)).toEqual(expected);
        for (const chunk of plan.chunks) {
          if (!(chunk instanceof Uint8Array)) {
            expect(chunk.source).toBe(source);
          }
        }
        expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
        await expect(buildMp4Update(source, { chapters: [{ title: '', start: -1 }] }, {})).rejects.toBeInstanceOf(
          InvalidPatchError
        );
        expect(source.close).not.toHaveBeenCalled();
        expect(input).toEqual(before);
      } finally {
        await backing.close();
      }
    });

    it('bounds chapter-reference traversal before rebuilding the movie', async () => {
      const input = alter(await chapterFixture(), (box, body) => {
        if (box.type !== 'tref') {
          return body;
        }
        const targets = Buffer.alloc(4 * 100_000);
        for (let p = 0; p < targets.length; p += 4) {
          targets.writeUInt32BE(2, p);
        }
        return atom('chap', targets);
      });
      const copy = Buffer.from(input);
      await expect(updateBuffer(input, { chapters: null })).rejects.toThrow(
        'MP4 chapter reference count exceeds limit'
      );
      expect(input).toEqual(copy);
    });

    it.each([
      ['non-array', { length: 0 }],
      ['too many chapters', Array.from({ length: 256 }, () => ({ title: '', start: 0 }))],
      ['sparse array', new Array(1)],
      ['null entry', [null]],
      ['primitive entry', [1]],
      ['array entry', [[]]],
      ['missing start', [{ title: '' }]],
      ['negative start', [{ title: '', start: -1 }]],
      ['non-finite start', [{ title: '', start: Number.POSITIVE_INFINITY }]],
      ['unsafe start', [{ title: '', start: Number.MAX_SAFE_INTEGER }]],
      ['zero timescale', [{ title: '', start: 0, timeScale: 0 }]],
      ['fractional timescale', [{ title: '', start: 0, timeScale: 0.5 }]],
      ['unsafe timescale', [{ title: '', start: 0, timeScale: Number.MAX_SAFE_INTEGER + 1 }]],
      [
        'duplicate starts',
        [
          { title: 'A', start: 0 },
          { title: 'B', start: 0 }
        ]
      ],
      [
        'descending starts',
        [
          { title: 'A', start: 2 },
          { title: 'B', start: 1 }
        ]
      ],
      [
        'rounded duplicate starts',
        [
          { title: 'A', start: 0 },
          { title: 'B', start: 0.00000001 }
        ]
      ],
      ['past duration', [{ title: '', start: 11 }]],
      ['at duration', [{ title: '', start: 10.008 }]],
      ['missing title', [{ start: 0 }]],
      ['non-string title', [{ title: 1, start: 0 }]],
      ['long ASCII title', [{ title: 'a'.repeat(256), start: 0 }]],
      ['long UTF-8 title', [{ title: '界'.repeat(86), start: 0 }]],
      ['invalid end', [{ title: '', start: 0, end: -1 }]]
    ])('rejects %s patches as InvalidPatchError', async (_name, chapters) => {
      const input = await chapterFixture('chapters-nero');
      const copy = Buffer.from(input);
      await expect(updateBuffer(input, { chapters: chapters as readonly IChapter[] })).rejects.toBeInstanceOf(
        InvalidPatchError
      );
      expect(input).toEqual(copy);
    });

    it.each([
      { title: '', start: 0, url: { url: 'https://example.com', description: '' } },
      { title: '', start: 0, image: { format: 'image/png', data: new Uint8Array() } },
      { title: '', start: 0, end: 0 },
      { title: '', start: 0, end: 5 }
    ])('rejects unrepresentable chapter fields: %j', async chapter => {
      await expect(updateBuffer(await chapterFixture(), { chapters: [chapter] })).rejects.toBeInstanceOf(
        UnsupportedFeatureError
      );
    });

    it('retains non-chapter references but refuses shared chapter targets', async () => {
      const original = await chapterFixture();
      const reference = Buffer.alloc(4);
      reference.writeUInt32BE(1);
      const other = atom('hint', reference);
      const independent = alter(original, (box, body) =>
        box.type === 'trak' && !boxes(body).some(child => child.type === 'tref')
          ? Buffer.concat([body, atom('tref', other)])
          : body
      );
      const output = await updateBuffer(independent, { chapters: replacement });
      expect(await readChapters(output)).toEqual(expected);
      reference.writeUInt32BE(2);
      const shared = alter(original, (box, body) =>
        box.type === 'trak' && boxes(body).some(child => child.type === 'tref')
          ? Buffer.concat([body, atom('tref', atom('hint', reference))])
          : body
      );
      const copy = Buffer.from(shared);
      await expect(updateBuffer(shared, { chapters: null })).rejects.toBeInstanceOf(UnsupportedFeatureError);
      expect(shared).toEqual(copy);
      const retained = alter(original, (box, body) => (box.type === 'tref' ? Buffer.concat([body, other]) : body));
      const cleared = await updateBuffer(retained, { chapters: null });
      expect(Buffer.from(cleared).includes(other)).toBe(true);
      expect(chapterRefs(cleared)).toHaveLength(0);
      expect(Buffer.from(mdat(cleared))).toEqual(Buffer.from(mdat(retained)));
    });

    it.each(['soun', 'vide'])('refuses to delete a %s track referenced as a chapter', async handler => {
      const input = await chapterFixture();
      const at = input.indexOf(Buffer.from('text'), input.indexOf(Buffer.from('hdlr')) + 4);
      input.write(handler, at);
      await expect(updateBuffer(input, { chapters: null })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    });

    it.each([
      { version: 0, length: 16 },
      { version: 0, length: 37 },
      { version: 1, length: 24 },
      { version: 1, length: 49 }
    ])('rejects v$version tkhd payloads of $length bytes', async ({ version, length }) => {
      const input = alter(await chapterFixture(), (box, body) =>
        box.type === 'tkhd' ? (version === 1 ? wideHeader(box.type, body) : body).subarray(0, length) : body
      );
      const copy = Buffer.from(input);
      for (const chapters of [replacement, null, []]) {
        await expect(updateBuffer(input, { chapters })).rejects.toBeInstanceOf(InvalidFileError);
        expect(input).toEqual(copy);
      }
    });

    it.each([
      { version: 0, length: 38 },
      { version: 1, length: 50 }
    ])('accepts v$version tkhd payloads at the $length-byte reader boundary', async ({ version, length }) => {
      const input = alter(await chapterFixture(), (box, body) =>
        box.type === 'tkhd' ? (version === 1 ? wideHeader(box.type, body) : body).subarray(0, length) : body
      );
      expect(await readChapters(input)).toHaveLength(3);
      const output = await updateBuffer(input, { chapters: replacement });
      expect(await readChapters(output)).toEqual(expected);
      expect(tracks(output)).toHaveLength(1);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    });

    it.each([
      { version: 0, length: 20 },
      { version: 0, length: 99 },
      { version: 1, length: 32 },
      { version: 1, length: 100 },
      { version: 1, length: 111 }
    ])('rejects v$version mvhd payloads of $length bytes', async ({ version, length }) => {
      const input = alter(await chapterFixture('chapters-nero'), (box, body) =>
        box.type === 'mvhd' ? (version === 1 ? wideHeader(box.type, body) : body).subarray(0, length) : body
      );
      const copy = Buffer.from(input);
      await expect(updateBuffer(input, { chapters: replacement })).rejects.toBeInstanceOf(InvalidFileError);
      expect(input).toEqual(copy);
    });

    it.each([
      { version: 0, length: 100 },
      { version: 1, length: 112 }
    ])('accepts v$version mvhd payloads at the $length-byte reader boundary', async ({ version, length }) => {
      const input = alter(await chapterFixture('chapters-nero'), (box, body) =>
        box.type === 'mvhd' ? (version === 1 ? wideHeader(box.type, body) : body).subarray(0, length) : body
      );
      expect(await readChapters(input)).toHaveLength(3);
      const output = await updateBuffer(input, { chapters: replacement });
      expect(await readChapters(output)).toEqual(expected);
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    });

    it.each([
      'missing tkhd',
      'duplicate tkhd',
      'zero ID',
      'duplicate ID',
      'bad tkhd version',
      'truncated tkhd',
      'missing target',
      'bad reference length',
      'missing handler',
      'truncated handler',
      'duplicate handler',
      'duplicate media'
    ])('rejects malformed chapter structure: %s', async kind => {
      let input: Buffer = await chapterFixture();
      if (kind === 'duplicate tkhd') {
        input = alter(input, (box, body) =>
          box.type === 'trak' ? Buffer.concat([body, body.subarray(0, boxes(body)[0]!.end)]) : body
        );
      } else if (kind === 'duplicate handler' || kind === 'duplicate media') {
        input = alter(input, (box, body) => {
          const target = kind === 'duplicate media' ? 'trak' : 'mdia';
          const childType = kind === 'duplicate media' ? 'mdia' : 'hdlr';
          if (box.type !== target) {
            return body;
          }
          const child = boxes(body).find(c => c.type === childType)!;
          return Buffer.concat([body, body.subarray(child.start, child.end)]);
        });
      } else if (kind === 'truncated tkhd' || kind === 'truncated handler' || kind === 'bad reference length') {
        const type = kind === 'truncated tkhd' ? 'tkhd' : kind === 'truncated handler' ? 'mdia' : 'tref';
        input = alter(input, (box, body) => {
          if (box.type !== type) {
            return body;
          }
          if (type === 'tkhd') {
            return body.subarray(0, 15);
          }
          if (type === 'tref') {
            return atom('chap', Buffer.alloc(3));
          }
          return Buffer.concat(
            boxes(body).map(child =>
              child.type === 'hdlr' ? atom('hdlr', Buffer.alloc(11)) : body.subarray(child.start, child.end)
            )
          );
        });
      } else {
        const header = input.indexOf(Buffer.from('tkhd'));
        const secondHeader = input.indexOf(Buffer.from('tkhd'), header + 4);
        if (kind === 'missing tkhd') {
          input.write('free', header);
        }
        if (kind === 'zero ID') {
          input.writeUInt32BE(0, header + 16);
        }
        if (kind === 'duplicate ID') {
          input.writeUInt32BE(1, secondHeader + 16);
        }
        if (kind === 'bad tkhd version') {
          input[header + 4] = 2;
        }
        if (kind === 'missing target') {
          input.writeUInt32BE(99, input.indexOf(Buffer.from('chap')) + 4);
        }
        if (kind === 'missing handler') {
          input.write('free', input.indexOf(Buffer.from('hdlr'), secondHeader));
        }
      }
      await expect(updateBuffer(input, { chapters: null })).rejects.toBeInstanceOf(InvalidFileError);
    });

    it.each([
      'missing',
      'duplicate',
      'bad version',
      'truncated',
      'zero timescale',
      'unknown duration',
      'unsafe duration',
      'unsafe ticks'
    ])('rejects a %s movie header when writing chapters', async kind => {
      let input: Buffer = await chapterFixture('chapters-nero');
      if (kind === 'duplicate') {
        input = alter(input, (box, body) => {
          if (box.type !== 'moov') {
            return body;
          }
          const header = boxes(body).find(c => c.type === 'mvhd')!;
          return Buffer.concat([body, body.subarray(header.start, header.end)]);
        });
      } else if (kind === 'truncated' || kind === 'unsafe duration' || kind === 'unsafe ticks') {
        input = alter(input, (box, body) => {
          if (box.type !== 'mvhd') {
            return body;
          }
          if (kind === 'truncated') {
            return body.subarray(0, 19);
          }
          const wide = wideHeader(box.type, body);
          wide.writeUInt32BE(1000, 20);
          wide.writeBigUInt64BE(
            kind === 'unsafe duration' ? BigInt(Number.MAX_SAFE_INTEGER) + 1n : 1_000_000_000_000n,
            24
          );
          return wide;
        });
      } else {
        const at = input.indexOf(Buffer.from('mvhd'));
        if (kind === 'missing') {
          input.write('free', at);
        }
        if (kind === 'bad version') {
          input[at + 4] = 2;
        }
        if (kind === 'zero timescale') {
          input.writeUInt32BE(0, at + 16);
        }
        if (kind === 'unknown duration') {
          input.writeUInt32BE(0xffffffff, at + 20);
        }
      }
      await expect(updateBuffer(input, { chapters: [{ title: '', start: 0 }] })).rejects.toBeInstanceOf(
        ['unknown duration', 'unsafe duration', 'unsafe ticks'].includes(kind)
          ? UnsupportedFeatureError
          : InvalidFileError
      );
      // Removal does not need a duration header.
      const cleared = await updateBuffer(input, { chapters: [] });
      expect(chapterLists(cleared)).toHaveLength(0);
    });
  });

  it.each(['text', 'freeform'])('preserves duplicate %s items and replaces or deletes every occurrence', async kind => {
    const key = kind === 'text' ? '©grp' : '----:com.apple.iTunes:DUPLICATE';
    const encode = (value: string) =>
      kind === 'text' ? atom('©grp', textData(value)) : atom('----', freeformBody('DUPLICATE', textData(value)));
    const duplicates = Buffer.concat([encode('First value'), encode('Second value')]);
    const input = mapItems(await fixture('alac'), items => Buffer.concat([items, duplicates]));
    const preserved = await updateBuffer(input, { title: 'Unrelated edit' });
    expect(Buffer.from(preserved).includes(duplicates)).toBe(true);
    expect((await readTags(preserved)).native.iTunes?.filter(tag => tag.id === key).map(tag => tag.value)).toEqual([
      'First value',
      'Second value'
    ]);
    const replaced = await updateBuffer(preserved, { native: { [key]: ['Replacement A', 'Replacement B'] } });
    expect((await readTags(replaced)).native.iTunes?.filter(tag => tag.id === key).map(tag => tag.value)).toEqual([
      'Replacement A',
      'Replacement B'
    ]);
    expect(Buffer.from(replaced).includes(duplicates)).toBe(false);
    const removed = await updateBuffer(preserved, { native: { [key]: null } });
    expect(Object.hasOwn(orderTags((await readTags(removed)).native.iTunes ?? []), key)).toBe(false);
    for (const output of [preserved, replaced, removed]) {
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    }
  });

  it('preserves binary freeform data types, versions and locales across unrelated edits', async () => {
    const body = freeformBody(
      'BINARY',
      atom('data', Buffer.from([0, 0, 0, 0, 0, 0, 0, 7, 0, 255, 128, 1])),
      atom('data', Buffer.from([42, 0, 0, 142, 0, 0, 0, 9, 254, 0, 129, 2]))
    );
    const item = atom('----', body);
    const input = mapItems(await fixture('alac'), items => Buffer.concat([items, item]));
    const preserved = await updateBuffer(input, { album: 'Keep opaque data' });
    expect(Buffer.from(preserved).includes(item)).toBe(true);
    const copied = await updateBuffer(await fixture('alac'), {
      native: { '----:com.apple.iTunes:BINARY': body }
    });
    expect(Buffer.from(copied).includes(item)).toBe(true);
    const removed = await updateBuffer(preserved, { native: { '----:com.apple.iTunes:BINARY': null } });
    expect(Buffer.from(removed).includes(item)).toBe(false);
    expect(Buffer.from(mdat(preserved))).toEqual(Buffer.from(mdat(input)));
  });

  it.each(['aART', 'zzzz'])('preserves an unreadable %s item until explicitly replaced or deleted', async key => {
    // The outer item is well framed; its internal payload is intentionally undecodable.
    const opaque = atom(key, atom('datA', Buffer.from([255, 0, 128, 1, 2])));
    const input = mapItems(await fixture('alac'), items => Buffer.concat([items, opaque]));
    const preserved = await updateBuffer(input, { title: 'Unrelated edit' });
    expect(Buffer.from(preserved).includes(opaque)).toBe(true);
    const replaced = await updateBuffer(preserved, { native: { [key]: 'Readable replacement' } });
    expect(Buffer.from(replaced).includes(opaque)).toBe(false);
    expect(Buffer.from(replaced).includes(atom(key, textData('Readable replacement')))).toBe(true);
    const removed = await updateBuffer(preserved, { native: { [key]: null } });
    expect(Buffer.from(removed).includes(opaque)).toBe(false);
    for (const output of [preserved, replaced, removed]) {
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    }
  });

  it('retains explicit false flags and zero numeric values until null deletion', async () => {
    const initial = await updateBuffer(await fixture('alac'), {
      compilation: true,
      gapless: true,
      bpm: 140,
      trackNumber: 3,
      trackTotal: 8,
      discNumber: 2,
      discTotal: 4
    });
    const output = await updateBuffer(initial, {
      compilation: false,
      gapless: false,
      bpm: 0,
      trackNumber: 0,
      discTotal: 0
    });
    const tags = await readTags(output);
    expect(tags.common.compilation).toBe(false);
    expect(tags.common.gapless).toBe(false);
    expect(tags.common.bpm).toBe(0);
    // music-metadata normalizes zero pair components to null in common tags.
    expect(tags.common.trackNumber).toBeUndefined();
    expect(tags.common.trackTotal).toBe(8);
    expect(tags.common.discNumber).toBe(2);
    expect(tags.common.discTotal).toBeUndefined();
    expect(tags.native.iTunes).toContainEqual({ id: 'trkn', value: '0/8' });
    expect(tags.native.iTunes).toContainEqual({ id: 'disk', value: '2/0' });
    for (const id of ['cpil', 'pgap', 'tmpo']) {
      expect(tags.native.iTunes?.filter(tag => tag.id === id)).toEqual([{ id, value: 0 }]);
    }
    const removed = await updateBuffer(output, { compilation: null, gapless: null, bpm: null });
    expect((await readTags(removed)).native.iTunes?.filter(tag => ['cpil', 'pgap', 'tmpo'].includes(tag.id))).toEqual(
      []
    );
    expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(initial)));
  });

  it('accepts short artwork format names', async () => {
    const input = await fixture('aac-faststart');
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    const tagged = await updateBuffer(input, {
      picture: [
        { format: 'jpg', data: jpeg },
        { format: 'JPEG', data: jpeg },
        { format: 'png', data: png }
      ]
    });
    const pictures = (await readTags(tagged)).pictures;
    expect(pictures.map(picture => picture.format)).toEqual(['image/jpeg', 'image/jpeg', 'image/png']);
    expect(pictures.map(picture => Buffer.from(picture.data))).toEqual([
      Buffer.from(jpeg),
      Buffer.from(jpeg),
      Buffer.from(png)
    ]);
  });

  it('writes artwork whose format and data are accessors of a class', async () => {
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    class Cover {
      get format() {
        return 'image/jpeg';
      }
      get data() {
        return jpeg;
      }
    }
    const tagged = await updateBuffer(await fixture('aac-faststart'), { picture: [new Cover()] });
    const pictures = (await readTags(tagged)).pictures;
    expect(pictures.map(picture => picture.format)).toEqual(['image/jpeg']);
    expect(Buffer.from(pictures[0].data)).toEqual(Buffer.from(jpeg));
  });

  it.each([
    ['a picture list which is not an array', 'cover.jpg'],
    ['a picture which is not an object', ['cover.jpg']],
    // biome-ignore lint/suspicious/noSparseArray: deliberately invalid input
    ['a picture list with a hole', [{ format: 'image/jpeg', data: Uint8Array.of(255, 216, 255, 217) }, ,]],
    ['a picture without a format', [{ data: Uint8Array.of(255, 216, 255, 217) }]],
    ['a picture with an empty format', [{ format: '', data: Uint8Array.of(255, 216, 255, 217) }]],
    ['picture data which is not a Uint8Array', [{ format: 'image/jpeg', data: [255, 216, 255, 217] }]]
  ])('rejects %s as an invalid patch without touching input', async (_label, picture) => {
    const original = await fixture('aac-faststart');
    const copy = Buffer.from(original);
    // biome-ignore lint/suspicious/noExplicitAny: deliberately invalid input
    await expect(updateBuffer(original, { picture: picture as any })).rejects.toBeInstanceOf(InvalidPatchError);
    expect(original).toEqual(copy);
  });

  it('round-trips mixed JPEG and PNG artwork and preserves it across text edits', async () => {
    const input = await fixture('aac-faststart');
    // Payload signatures are enough here: this tests tag encoding, not image decoding.
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=',
      'base64'
    );
    const tagged = await updateBuffer(input, {
      picture: [
        { format: 'image/jpeg', data: jpeg },
        { format: 'image/png', data: png }
      ]
    });
    const preserved = await updateBuffer(tagged, { title: 'Keep both picture' });
    const pictures = (await readTags(preserved)).pictures;
    expect(pictures.map(picture => picture.format)).toEqual(['image/jpeg', 'image/png']);
    expect(pictures.map(picture => Buffer.from(picture.data))).toEqual([Buffer.from(jpeg), png]);
    const replaced = await updateBuffer(preserved, { picture: [{ format: 'image/png', data: png }] });
    expect((await readTags(replaced)).pictures.map(picture => Buffer.from(picture.data))).toEqual([png]);
    const removed = await updateBuffer(replaced, { picture: null });
    expect((await readTags(removed)).pictures).toEqual([]);
    for (const output of [preserved, replaced, removed]) {
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    }
  });

  it('rebuilds nested extended-size metadata parents through growth and shrinkage', async () => {
    const parents = new Set(['moov', 'udta', 'meta', 'ilst']);
    const widen = (bytes: Uint8Array): Buffer =>
      Buffer.concat(
        boxes(bytes).map(box => {
          let body = bytes.subarray(box.start + box.header, box.end);
          if (!parents.has(box.type)) {
            return bytes.subarray(box.start, box.end);
          }
          if (box.type === 'meta') {
            body = Buffer.concat([body.subarray(0, 4), widen(body.subarray(4))]);
          } else if (box.type !== 'ilst') {
            body = widen(body);
          }
          const header = Buffer.alloc(16);
          header.writeUInt32BE(1);
          header.write(box.type, 4, 'latin1');
          header.writeBigUInt64BE(BigInt(body.length + 16), 8);
          return Buffer.concat([header, body]);
        })
      );
    const input = widen(await fixture('alac'));
    const grown = await updateBuffer(input, { title: 'Extended metadata '.repeat(40), gapless: true });
    const shrunk = await updateBuffer(grown, { title: 'Small', gapless: null });
    expect(grown.length).toBeGreaterThan(input.length);
    expect(shrunk.length).toBeLessThan(grown.length);
    expect((await readTags(shrunk)).common.title).toBe('Small');
    for (const output of [grown, shrunk]) {
      const movie = boxes(output).find(box => box.type === 'moov')!;
      expect(movie.end).toBe(output.length);
      const udta = boxes(output, movie.start + movie.header, movie.end).find(box => box.type === 'udta')!;
      const meta = boxes(output, udta.start + udta.header, udta.end).find(box => box.type === 'meta')!;
      const list = boxes(output, meta.start + meta.header + 4, meta.end).find(box => box.type === 'ilst')!;
      expect(boxes(output, list.start + list.header, list.end).map(box => box.type)).toContain('©nam');
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    }
  });

  // Recreate the multiple-udta shape of node-taglib-sharp's #658920 fixture.
  it('preserves an empty name in a separate udta while editing the metadata container', async () => {
    const opaque = atom('udta', atom('name', Buffer.alloc(4)));
    const input = rewrite(await fixture('alac'), (box, body) =>
      box.type === 'moov' ? Buffer.concat([opaque, body]) : body
    );
    const output = await updateBuffer(input, { title: 'Edited across multiple udta containers' });
    expect((await readTags(output)).common.title).toBe('Edited across multiple udta containers');
    const movie = boxes(output).find(box => box.type === 'moov')!;
    const userData = boxes(output, movie.start + movie.header, movie.end).filter(box => box.type === 'udta');
    expect(userData).toHaveLength(2);
    expect(Buffer.from(output.subarray(userData[0]!.start, userData[0]!.end))).toEqual(opaque);
    const metadata = boxes(output, userData[1]!.start + userData[1]!.header, userData[1]!.end);
    expect(metadata.filter(box => box.type === 'meta')).toHaveLength(1);
    expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    expect(offsets(output)).toEqual(offsets(input));
  });

  // #676934 declares an ~800 MB atom in a small file. Never allocate its claimed size.
  it.each(['top-level', 'nested'])('rejects oversized %s atoms before writing', async location => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-oversized-'));
    try {
      const file = path.join(dir, 'bad.m4a');
      const input = await fixture('alac');
      const movie = boxes(input).find(box => box.type === 'moov')!;
      const target =
        location === 'top-level'
          ? movie
          : boxes(input, movie.start + movie.header, movie.end).find(box => box.type === 'trak')!;
      input.writeUInt32BE(800 * 1024 * 1024, target.start);
      await fs.writeFile(file, input);
      const source = await openSource(file);
      try {
        const read = vi.spyOn(source, 'read');
        await expect(buildMp4Update(source, { title: 'No' }, {})).rejects.toBeInstanceOf(InvalidFileError);
        expect(read.mock.calls.length).toBeGreaterThan(0);
        expect(read.mock.calls.every(([, length]) => length <= input.length)).toBe(true);
      } finally {
        await source.close();
      }
      await expect(updateFile(file, { title: 'No' }, { backup: true })).rejects.toBeInstanceOf(InvalidFileError);
      expect(await fs.readFile(file)).toEqual(input);
      expect(await fs.readdir(dir)).toEqual(['bad.m4a']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('creates metadata without duplicating an existing udta container', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => (box.type === 'meta' ? null : body));
    const result = await updateBuffer(input, { title: 'Created' });
    expect((await readTags(result)).common.title).toBe('Created');
    const movie = boxes(result).find(b => b.type === 'moov')!;
    expect(boxes(result, movie.start + movie.header, movie.end).filter(b => b.type === 'udta')).toHaveLength(1);
    expect(Buffer.from(mdat(result))).toEqual(Buffer.from(mdat(input)));
  });

  it('creates missing udta, preserves size-to-end children and repeated artists', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => (box.type === 'udta' ? null : body));
    // The terminal moov uses a size-to-end header.
    const movie = boxes(input).find(b => b.type === 'moov')!;
    input.writeUInt32BE(0, movie.start);
    const result = await updateBuffer(input, { artists: ['One', 'Two'], trackTotal: 9 });
    const common = (await readTags(result)).common;
    expect(common.artists).toEqual(['One', 'Two']);
    expect(common.trackTotal).toBe(9);
    expect(Buffer.from(mdat(result))).toEqual(Buffer.from(mdat(input)));
  });

  it('preserves a size-to-end opaque child when appending a metadata container', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => (box.type === 'udta' ? null : body));
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const tail = atom('zzzz', Uint8Array.of(1, 2, 3));
    tail.writeUInt32BE(0);
    const modified = Buffer.concat([
      input.subarray(0, movie.start),
      atom('moov', Buffer.concat([input.subarray(movie.start + 8), tail]))
    ]);
    const result = await updateBuffer(modified, { title: 'Created' });
    expect((await readTags(result)).common.title).toBe('Created');
    const moov = boxes(result).find(b => b.type === 'moov')!;
    expect(boxes(result, moov.start + moov.header, moov.end).map(b => b.type)).toContain('zzzz');
  });

  it('handles co64 tables and extended movie sizes', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => {
      if (box.type !== 'stco') {
        return body;
      }
      const count = Token.UINT32_BE.get(body, 4);
      const wide = Buffer.alloc(8 + 8 * count);
      body.subarray(0, 8).forEach((v, i) => {
        wide[i] = v;
      });
      for (let i = 0; i < count; i++) {
        wide.writeBigUInt64BE(BigInt(Token.UINT32_BE.get(body, 8 + i * 4)), 8 + i * 8);
      }
      return wide;
    });
    // Rename the changed table and give the trailing moov an extended header.
    const stco = input.indexOf(Buffer.from('stco'));
    input.write('co64', stco);
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const h = Buffer.alloc(16);
    h.writeUInt32BE(1);
    h.write('moov', 4);
    h.writeBigUInt64BE(BigInt(movie.end - movie.start + 8), 8);
    const extended = Buffer.concat([input.subarray(0, movie.start), h, input.subarray(movie.start + 8)]);
    const result = await updateBuffer(extended, { title: 'Wide' });
    expect(offsets(result)).toEqual(offsets(input));
    expect((await readTags(result)).common.title).toBe('Wide');
    expect(Buffer.from(mdat(result))).toEqual(Buffer.from(mdat(input)));
  });

  it('rejects external data references, unsupported metadata handlers and malformed nested sizes', async () => {
    const original = await fixture('alac');
    const external = Buffer.from(original);
    const url = external.indexOf(Buffer.from('url '));
    external.writeUInt32BE(0, url + 4);
    await expect(updateBuffer(external, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    const mdta = Buffer.from(original);
    const handler = mdta.indexOf(Buffer.from('mdir'));
    mdta.write('mdta', handler);
    await expect(updateBuffer(mdta, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    const truncated = Buffer.from(original);
    const table = truncated.indexOf(Buffer.from('stco'));
    truncated.writeUInt32BE(1000, table + 8);
    await expect(updateBuffer(truncated, { title: 'No' })).rejects.toBeInstanceOf(InvalidFileError);
  });

  describe('updates one part of a track number', () => {
    const size32 = (length: number) => [0, 0, 0, length + 16, ...Buffer.from('data')];
    const size64 = (length: number) => [0, 0, 0, 1, ...Buffer.from('data'), 0, 0, 0, 0, 0, 0, 0, length + 24];
    const title = [0, 0, 0, 25, 0xa9, ...Buffer.from('nam'), ...size32(1), 0, 0, 0, 1, 0, 0, 0, 0, 65];

    it.each([
      ['total, without a stored total', size32, [0, 0, 1, 5], { of: 7 }, [0, 0, 1, 5, 0, 7, 0, 0]],
      ['total, without a stored total (64-bit atom size)', size64, [0, 0, 1, 5], { of: 7 }, [0, 0, 1, 5, 0, 7, 0, 0]],
      ['total, with an empty value', size32, [], { of: 7 }, [0, 0, 0, 0, 0, 7, 0, 0]],
      ['number, with a stored total', size32, [0, 0, 0, 5, 1, 44, 0, 0], { no: 6 }, [0, 0, 0, 6, 1, 44, 0, 0]]
    ])('%s', (_, dataHeader, value, track, expected) => {
      const data = [...dataHeader(value.length), 0, 0, 0, 0, 0, 0, 0, 0, ...value];
      const items = Uint8Array.from([0, 0, 0, data.length + 8, ...Buffer.from('trkn'), ...data, ...title]);
      const output = mp4Tags.editItems(items, { track });
      const written = boxes(output, 8).find(box => box.type === 'trkn') as Atom;
      expect([...output.subarray(written.start + 24, written.end)]).toEqual(expected);
    });

    it.each([
      ['0261', { of: 7 }, [0, 0, 1, 5, 0, 7, 0, 0]],
      ['12/345', { of: 7 }, [0, 0, 0, 12, 0, 7, 0, 0]],
      ['12/345', { no: 13 }, [0, 0, 0, 13, 1, 89, 0, 0]],
      ['', { of: 7 }, [0, 0, 0, 0, 0, 7, 0, 0]]
    ])('of a number stored as text: "%s"', (text, track, expected) => {
      const data = [...size32(text.length), 0, 0, 0, 1, 0, 0, 0, 0, ...Buffer.from(text)];
      const items = Uint8Array.from([0, 0, 0, data.length + 8, ...Buffer.from('trkn'), ...data, ...title]);
      const output = mp4Tags.editItems(items, { track });
      const written = boxes(output, 8).find(box => box.type === 'trkn') as Atom;
      expect([...output.subarray(written.start + 24, written.end)]).toEqual(expected);
    });

    it('reads back a number above 255 after updating the total', async () => {
      const initial = await updateBuffer(await fixture('alac'), { track: { no: 261, of: 300 } });
      const output = await updateBuffer(initial, { track: { of: 301 } });
      expect((await readTags(output)).common).toMatchObject({ trackNumber: 261, trackTotal: 301 });
    });
  });

  describe('movie builds per update', () => {
    // The item list is edited once for each build of the movie
    async function update(name: string, patch: TagPatch) {
      const input = await fixture(name);
      const editItems = vi.spyOn(mp4Tags, 'editItems');
      try {
        const output = await updateBuffer(input, patch);
        return { input, output, builds: editItems.mock.calls.length };
      } finally {
        editItems.mockRestore();
      }
    }
    const title = async (bytes: Uint8Array) => (await readTags(bytes)).common.title;

    it('builds the movie once if its size does not change', async () => {
      // aac-faststart: the movie precedes the media
      const original = (await title(await fixture('aac-faststart'))) as string;
      const replacement = 'x'.repeat(original.length);
      expect(replacement).not.toBe(original);
      const { input, output, builds } = await update('aac-faststart', { title: replacement });
      expect(builds).toBe(1);
      expect(output.length).toBe(input.length);
      expect(await title(output)).toBe(replacement);
      expect(offsets(output)).toEqual(offsets(input));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    });

    it('builds the movie again to move the chunk offsets of media following a resized movie', async () => {
      const { input, output, builds } = await update('aac-faststart', { title: 'Growing metadata '.repeat(10) });
      const delta = output.length - input.length;
      expect(delta).toBeGreaterThan(0);
      expect(builds).toBe(2);
      expect(offsets(output)).toEqual(offsets(input).map(offset => offset + delta));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    });

    it('builds the movie once if it follows the media, also when its size changes', async () => {
      // alac: the media precedes the movie, no chunk offset depends on the size of the movie
      const { input, output, builds } = await update('alac', { title: 'Growing metadata '.repeat(10) });
      expect(output.length).toBeGreaterThan(input.length);
      expect(builds).toBe(1);
      expect(await title(output)).toBe('Growing metadata '.repeat(10));
      expect(offsets(output)).toEqual(offsets(input));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    });
  });

  it('promotes overflowing stco entries to co64 without reading a multi-gigabyte media payload', async () => {
    const input = await fixture('aac-faststart');
    const top = boxes(input);
    const ftyp = top.find(b => b.type === 'ftyp')!;
    const movie = top.find(b => b.type === 'moov')!;
    const moov = Buffer.from(input.subarray(movie.start, movie.end));
    const table = moov.indexOf(Buffer.from('stco'));
    const count = moov.readUInt32BE(table + 8);
    for (let i = 0; i < count; i++) {
      moov.writeUInt32BE(0xfffffff0, table + 12 + 4 * i);
    }
    const size = 0x100000100;
    const mdatHeader = Buffer.alloc(16);
    mdatHeader.writeUInt32BE(1);
    mdatHeader.write('mdat', 4);
    mdatHeader.writeBigUInt64BE(BigInt(size - (ftyp.end - ftyp.start) - moov.length), 8);
    const prefix = Buffer.concat([input.subarray(ftyp.start, ftyp.end), moov, mdatHeader]);
    const backing = await openSource(prefix);
    try {
      const source = {
        tokenizer: backing.tokenizer,
        size,
        read: async (offset: number, length: number) => {
          if (offset + length > prefix.length) {
            throw new Error('Unexpected media payload read');
          }
          return prefix.subarray(offset, offset + length);
        },
        close: async () => {
          /* The borrowed source remains owned by the caller. */
        }
      };
      const update = await buildMp4Update(source, { title: 'Growing metadata '.repeat(100) }, {});
      const result = update.chunks.find((chunk): chunk is Uint8Array => chunk instanceof Uint8Array)!;
      expect(Buffer.from(result).includes(Buffer.from('co64'))).toBe(true);
      expect(offsets(result)).toEqual(new Array(count).fill(0xfffffff0 + result.length - moov.length));
    } finally {
      await backing.close();
    }
  });

  it('rejects duplicate movies, unsupported structures and missing chunk tables', async () => {
    const input = await fixture('alac');
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const duplicate = Buffer.concat([input, input.subarray(movie.start, movie.end)]);
    await expect(updateBuffer(duplicate, { title: 'No' })).rejects.toBeInstanceOf(InvalidFileError);
    for (const type of ['cmov', 'saio']) {
      const modified = rewrite(input, (box, body) =>
        box.type === 'moov' ? Buffer.concat([body, atom(type, new Uint8Array())]) : body
      );
      await expect(updateBuffer(modified, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    }
    const missing = rewrite(input, (box, body) => (box.type === 'stco' ? null : body));
    await expect(updateBuffer(missing, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(input, { title: 'No' }, { padding: 100 })).rejects.toBeInstanceOf(
      UnsupportedFeatureError
    );
  });

  it('handles size-to-end media and clears complete number pairs and numeric fields', async () => {
    const input = await fixture('aac-faststart');
    const media = boxes(input).find(b => b.type === 'mdat')!;
    input.writeUInt32BE(0, media.start);
    const first = await updateBuffer(input, {
      trackNumber: 2,
      trackTotal: 10,
      discNumber: 1,
      discTotal: 2,
      bpm: 120,
      gapless: true
    });
    const output = await updateBuffer(first, { trackNumber: null, discNumber: null, bpm: null, gapless: null });
    const tags = await readTags(output);
    expect(tags.common.trackNumber).toBeUndefined();
    expect(tags.common.discNumber).toBeUndefined();
    expect(tags.common.bpm).toBeUndefined();
    expect(tags.common.gapless).toBeUndefined();
    expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
  });

  it('replaces freeform names without case sensitivity and applies native overrides last', async () => {
    const input = await updateBuffer(await fixture('alac'), {
      native: { '----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN': '-10 dB' }
    });
    const output = await updateBuffer(input, {
      replayGainTrackGain: '-6 dB',
      native: { '----:com.apple.iTunes:ReplayGain_Track_Gain': '-3 dB' }
    });
    const tags = await readTags(output);
    expect(tags.common.replayGainTrackGain?.dB).toBe(-3);
    expect(tags.native.iTunes?.filter(tag => tag.id.toLowerCase().endsWith(':replaygain_track_gain'))).toHaveLength(1);
  });

  it('rejects unsafe file rewrites without changing the original or creating a backup', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-rejected-'));
    try {
      const file = path.join(dir, 'bad.m4a');
      const input = Buffer.concat([await fixture('aac-faststart'), atom('meta', new Uint8Array())]);
      await fs.writeFile(file, input);
      await expect(updateFile(file, { title: 'No' }, { backup: true })).rejects.toBeInstanceOf(UnsupportedFeatureError);
      expect(await fs.readFile(file)).toEqual(input);
      expect(await fs.readdir(dir)).toEqual(['bad.m4a']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('supports native deletion and rejects unsupported values without touching input', async () => {
    const original = await fixture('alac');
    const copy = Buffer.from(original);
    await expect(
      updateBuffer(original, { picture: [{ format: 'image/webp', data: new Uint8Array() }] })
    ).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(original, { bpm: -1 })).rejects.toThrow();
    await expect(updateBuffer(original, { trackNumber: 65536 })).rejects.toThrow();
    await expect(updateBuffer(original, { native: { 'bad-key': 'value' } })).rejects.toThrow();
    const result = await updateBuffer(original, {
      native: { '©nam': null, '----:com.apple.iTunes:PRIVATE': ['A', 'B'] }
    });
    expect((await readTags(result)).common.title).toBeUndefined();
    expect(original).toEqual(copy);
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

describe('Fragmented MP4', () => {
  const sample = (name: string) => fs.readFile(fileURLToPath(new URL(`./samples/mp4/${name}`, import.meta.url)));
  const children = (bytes: Uint8Array, box: Atom) => boxes(bytes, box.start + box.header, box.end);
  /** The base data offset of each track fragment header holding one */
  const baseOffsets = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'moof')
      .flatMap(moof => children(bytes, moof).filter(b => b.type === 'traf'))
      .flatMap(traf => children(bytes, traf).filter(b => b.type === 'tfhd'))
      .filter(tfhd => bytes[tfhd.start + tfhd.header + 3] & 1)
      .map(tfhd => Number(Token.UINT64_BE.get(bytes, tfhd.start + tfhd.header + 8)));
  /** The movie fragment offsets of the random access index */
  const indexedOffsets = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'mfra')
      .flatMap(mfra => children(bytes, mfra).filter(b => b.type === 'tfra'))
      .flatMap(tfra => {
        const body = tfra.start + tfra.header;
        const width = bytes[body] === 1 ? 8 : 4;
        const lengths = bytes[body + 11];
        const entry = 2 * width + ((lengths >> 4) & 3) + ((lengths >> 2) & 3) + (lengths & 3) + 3;
        return Array.from({ length: Token.UINT32_BE.get(bytes, body + 12) }, (_, i) => {
          const position = body + 16 + i * entry + width;
          return width === 8 ? Number(Token.UINT64_BE.get(bytes, position)) : Token.UINT32_BE.get(bytes, position);
        });
      });
  const starts = (bytes: Uint8Array, type: string) =>
    boxes(bytes)
      .filter(b => b.type === type)
      .map(b => b.start);
  const media = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'mdat')
      .map(b => Buffer.from(bytes.subarray(b.start, b.end)));
  const picture = [{ format: 'image/jpeg', data: new Uint8Array(4096).fill(7) }];
  /** The input with its base data offsets and indexed movie fragment offsets moved */
  const moveOffsets = (input: Uint8Array, by: number, runs = 0) => {
    const output = Buffer.from(input);
    for (const top of boxes(output)) {
      for (const box of ['moof', 'mfra'].includes(top.type) ? children(output, top) : []) {
        if (box.type === 'tfra') {
          const body = box.start + box.header;
          for (let i = 0; i < output.readUInt32BE(body + 12); i++) {
            const position = body + 16 + i * 19 + 8;
            output.writeBigUInt64BE(output.readBigUInt64BE(position) + BigInt(by), position);
          }
        }
        for (const child of box.type === 'traf' ? children(output, box) : []) {
          const body = child.start + child.header;
          if (child.type === 'tfhd') {
            output.writeBigUInt64BE(output.readBigUInt64BE(body + 8) + BigInt(by), body + 8);
          } else if (child.type === 'trun') {
            output.writeInt32BE(output.readInt32BE(body + 8) + runs, body + 8);
          }
        }
      }
    }
    return output;
  };
  /** The file offset of the samples of each run: its data offset from the base of its track fragment */
  const sampleOffsets = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'moof')
      .flatMap(moof => children(bytes, moof).filter(b => b.type === 'traf'))
      .map(traf => {
        const [head, run] = ['tfhd', 'trun'].map(type => children(bytes, traf).find(b => b.type === type)!);
        return (
          Number(Token.UINT64_BE.get(bytes, head.start + head.header + 8)) +
          Token.INT32_BE.get(bytes, run.start + run.header + 8)
        );
      });
  const mediaStarts = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'mdat')
      .map(b => b.start + b.header);
  /** A box of the input with its body replaced, wherever it is nested */
  const replaceBody = (input: Buffer, type: string, edit: (body: Buffer) => void) => {
    const output = Buffer.from(input);
    const position = output.indexOf(Buffer.from(type)) - 4;
    edit(output.subarray(position + 8, position + output.readUInt32BE(position)));
    return output;
  };

  it('moves the base data offsets and the random access index along with the fragments', async () => {
    const input = await sample('fragmented-base-data-offset.m4a');
    expect(baseOffsets(input)).toEqual(starts(input, 'moof'));
    const output = await updateBuffer(input, { title: 'Fragmented', picture });
    const { common, format } = await parseBuffer(output, 'audio/mp4');
    expect(common.title).toBe('Fragmented');
    expect(common.picture?.[0].data).toEqual(picture[0].data);
    expect(format.duration).toBe((await parseBuffer(input, 'audio/mp4')).format.duration);
    expect(output.length).toBeGreaterThan(input.length + 4096);
    expect(starts(output, 'moof')).toEqual(starts(input, 'moof').map(start => start + output.length - input.length));
    expect(baseOffsets(output)).toEqual(starts(output, 'moof'));
    expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    expect(media(output)).toEqual(media(input));
    // Removing the tags moves the fragments back
    const removed = await updateBuffer(output, { title: null, picture: null });
    expect(removed.length).toBeLessThan(output.length);
    expect(baseOffsets(removed)).toEqual(starts(removed, 'moof'));
    expect(indexedOffsets(removed)).toEqual(starts(removed, 'moof'));
  });

  it('updates a fragmented file in place', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-fragmented-'));
    try {
      const file = path.join(dir, 'fragmented.m4a');
      await fs.copyFile(fileURLToPath(new URL('./samples/mp4/fragmented-base-data-offset.m4a', import.meta.url)), file);
      await updateFile(file, { title: 'Fragmented file', picture });
      const output = await fs.readFile(file);
      expect((await parseFile(file)).common.title).toBe('Fragmented file');
      expect(baseOffsets(output)).toEqual(starts(output, 'moof'));
      expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a segment index and fragments which are relative to their movie fragment', async () => {
    const input = await sample('fragmented-sidx.m4a');
    expect(baseOffsets(input)).toEqual([]);
    const output = await updateBuffer(input, { title: 'Indexed', picture });
    expect((await parseBuffer(output, 'audio/mp4')).common.title).toBe('Indexed');
    const delta = output.length - input.length;
    const index = boxes(input).find(b => b.type === 'sidx')!;
    expect(Buffer.from(output.subarray(index.start + delta, index.end + delta))).toEqual(
      input.subarray(index.start, index.end)
    );
    expect(boxes(output).map(b => b.type)).toEqual(boxes(input).map(b => b.type));
    expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    expect(media(output)).toEqual(media(input));
  });

  it('moves a random access index with 32-bit offsets', async () => {
    const input = await sample('frag_bunny.mp4');
    const output = await updateBuffer(input, { title: 'Bunny', picture });
    expect((await parseBuffer(output, 'video/mp4')).common.title).toBe('Bunny');
    const delta = output.length - input.length;
    const indexed = indexedOffsets(input);
    expect(indexed.length).toBeGreaterThan(0);
    expect(boxes(input).find(b => b.type === 'mfra')!.start).toBeGreaterThan(
      boxes(input).find(b => b.type === 'moov')!.end
    );
    // Each entry still locates the same movie fragment
    expect(indexed.every(offset => starts(input, 'moof').includes(offset))).toBe(true);
    expect(indexedOffsets(output)).toEqual(indexed.map(offset => offset + delta));
    expect(starts(output, 'moof')).toEqual(starts(input, 'moof').map(start => start + delta));
    const source = await openSource(input);
    try {
      await expect(relocateFragments(source, boxes(input), 0, 0xffffffff)).rejects.toThrow(
        'MP4 movie fragment offset exceeds 32 bits'
      );
    } finally {
      await source.close();
    }
  });

  it('leaves the offsets of data preceding the movie in place', async () => {
    const input = await sample('fragmented-base-data-offset.m4a');
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const length = movie.end - movie.start;
    // The movie moved to the end: nothing follows it
    const trailing = moveOffsets(
      Buffer.concat([
        input.subarray(0, movie.start),
        input.subarray(movie.end),
        input.subarray(movie.start, movie.end)
      ]),
      -length
    );
    expect(baseOffsets(trailing)).toEqual(starts(trailing, 'moof'));
    expect(indexedOffsets(trailing)).toEqual(starts(trailing, 'moof'));
    const output = await updateBuffer(trailing, { title: 'Trailing movie', picture });
    expect((await parseBuffer(output, 'audio/mp4')).common.title).toBe('Trailing movie');
    expect(baseOffsets(output)).toEqual(starts(output, 'moof'));
    expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    expect(Buffer.from(output.subarray(0, trailing.length - length))).toEqual(
      trailing.subarray(0, trailing.length - length)
    );
  });

  it('moves a base data offset which precedes the samples its runs locate', async () => {
    const original = await sample('fragmented-base-data-offset.m4a');
    expect(sampleOffsets(original)).toEqual(mediaStarts(original));
    // Each base moved to the start of the file, with the data offset of its run making up for it
    const bases = baseOffsets(original);
    const input = Buffer.from(original);
    boxes(input)
      .filter(b => b.type === 'moof')
      .forEach((moof, i) => {
        const moved = moveOffsets(input.subarray(moof.start, moof.end), -bases[i], bases[i]);
        input.set(moved, moof.start);
      });
    expect(baseOffsets(input)).toEqual(bases.map(() => 0));
    expect(sampleOffsets(input)).toEqual(mediaStarts(input));
    const output = await updateBuffer(input, { title: 'Zero base', picture });
    expect(baseOffsets(output)).toEqual(bases.map(() => output.length - input.length));
    expect(sampleOffsets(output)).toEqual(mediaStarts(output));
    // A run without a data offset starts at the base: the base of each track fragment is the start of its samples
    let based = Buffer.from(original);
    for (const moof of boxes(based)
      .filter(b => b.type === 'moof')
      .reverse()) {
      const traf = children(based, moof).find(b => b.type === 'traf')!;
      const run = children(based, traf).find(b => b.type === 'trun')!;
      const field = run.start + run.header + 8;
      // Clear data-offset-present and remove the data offset, keeping the other fields of the run
      based[run.start + run.header + 3] &= ~1;
      for (const box of [run, traf, moof]) {
        based.writeUInt32BE(based.readUInt32BE(box.start) - 4, box.start);
      }
      based = Buffer.concat([based.subarray(0, field), based.subarray(field + 4)]);
    }
    const payloads = mediaStarts(based);
    boxes(based)
      .filter(b => b.type === 'moof')
      .forEach((moof, i) => {
        const traf = children(based, moof).find(b => b.type === 'traf')!;
        const head = children(based, traf).find(b => b.type === 'tfhd')!;
        based.writeBigUInt64BE(BigInt(payloads[i]), head.start + head.header + 8);
        const run = children(based, traf).find(b => b.type === 'trun')!;
        expect(based[run.start + run.header + 3] & 1).toBe(0);
      });
    for (const index of boxes(based).filter(b => b.type === 'mfra')) {
      const table = children(based, index).find(b => b.type === 'tfra')!;
      starts(based, 'moof').forEach((start, i) => {
        based.writeBigUInt64BE(BigInt(start), table.start + table.header + 16 + i * 19 + 8);
      });
    }
    expect((await parseBuffer(based, 'audio/mp4')).format.duration).toBe(
      (await parseBuffer(original, 'audio/mp4')).format.duration
    );
    expect(baseOffsets(based)).toEqual(mediaStarts(based));
    const continued = await updateBuffer(based, { title: 'Continued', picture });
    expect(baseOffsets(continued)).toEqual(mediaStarts(continued));
    expect(indexedOffsets(continued)).toEqual(starts(continued, 'moof'));
    expect(media(continued)).toEqual(media(based));
    // Removing the tags moves the bases back to the start of the file
    const removed = await updateBuffer(output, { title: null, picture: null });
    expect(baseOffsets(removed)).toEqual(bases.map(() => 0));
    expect(sampleOffsets(removed)).toEqual(mediaStarts(removed));
    // A run locating samples before the movie, next to runs locating samples after it
    const run = input.indexOf(Buffer.from('trun'));
    const mixed = Buffer.concat([input.subarray(0, run - 4), input.subarray(run - 4)]);
    const traf = mixed.indexOf(Buffer.from('traf')) - 4;
    const moof = mixed.indexOf(Buffer.from('moof')) - 4;
    const size = mixed.readUInt32BE(run - 4);
    const extra = Buffer.from(mixed.subarray(run - 4, run - 4 + size));
    extra.writeInt32BE(8, 16);
    const doubled = Buffer.concat([mixed.subarray(0, run - 4 + size), extra, mixed.subarray(run - 4 + size)]);
    doubled.writeUInt32BE(doubled.readUInt32BE(traf) + size, traf);
    doubled.writeUInt32BE(doubled.readUInt32BE(moof) + size, moof);
    await expect(updateBuffer(doubled, { title: 'No', picture })).rejects.toThrow(
      'MP4 track fragment with samples on both sides of the movie'
    );
  });

  describe('track fragments located by synthetic movie fragments', () => {
    const full = (flags: number, ...fields: Buffer[]) => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(flags);
      return Buffer.concat([head, ...fields]);
    };
    const u32 = (value: number) => {
      const field = Buffer.alloc(4);
      field.writeInt32BE(value | 0);
      return field;
    };
    const u64 = (value: number) => {
      const field = Buffer.alloc(8);
      field.writeBigUInt64BE(BigInt(value));
      return field;
    };
    /** Track fragment header: track ID, preceded by the base data offset if given */
    const tfhd = (flags: number, base?: number) =>
      atom('tfhd', base === undefined ? full(flags, u32(1)) : full(flags | 1, u32(1), u64(base)));
    /** Run of one sample, with its data offset if given */
    const trun = (dataOffset?: number) =>
      atom('trun', dataOffset === undefined ? full(0, u32(1)) : full(1, u32(1), u32(dataOffset)));
    const saio = (version: number, ...offsets: number[]) =>
      atom(
        'saio',
        Buffer.concat([
          Buffer.from([version, 0, 0, 0]),
          u32(offsets.length),
          ...offsets.map(offset => (version ? u64(offset) : u32(offset)))
        ])
      );
    const traf = (...parts: Uint8Array[]) => atom('traf', Buffer.concat(parts));
    // 100 bytes precede the movie fragment; the movie ends at offset 50
    const lead = 100;
    const movieEnd = 50;
    const relocate = async (trafs: Uint8Array[], delta = 1000) => {
      const input = Buffer.concat([atom('free', new Uint8Array(lead - 8)), atom('moof', Buffer.concat(trafs))]);
      const source = await openSource(input);
      try {
        return (await relocateFragments(source, boxes(input), movieEnd, delta)).map(replacement => ({
          offset: replacement.offset,
          value: Number(Buffer.from(replacement.bytes).readBigUInt64BE())
        }));
      } finally {
        await source.close();
      }
    };

    it('leaves a track fragment relative to its movie fragment as it is', async () => {
      expect(await relocate([traf(tfhd(0x020000), trun(64))])).toEqual([]);
      expect(await relocate([traf(tfhd(0), trun(64))])).toEqual([]);
      expect(await relocate([traf(tfhd(0x020000), trun(64), saio(0, 80), saio(1, 90))])).toEqual([]);
    });

    it('rejects a run relative to its movie fragment which locates samples preceding the movie', async () => {
      for (const flags of [0x020000, 0]) {
        await expect(relocate([traf(tfhd(flags), trun(-lead + 10))])).rejects.toThrow(
          'MP4 track fragment with samples on the other side of the movie'
        );
      }
    });

    it('takes a first run without a data offset to start at the base', async () => {
      // The first run starts at the base preceding the movie, the second one follows the movie
      await expect(relocate([traf(tfhd(0, 10), trun(), trun(lead + 64))])).rejects.toThrow(
        'MP4 track fragment with samples on both sides of the movie'
      );
      // Both runs follow the movie
      const moved = await relocate([traf(tfhd(0, lead + 64), trun(), trun(32))]);
      expect(moved.map(replacement => replacement.value)).toEqual([lead + 64 + 1000]);
      // Both runs precede the movie
      expect(await relocate([traf(tfhd(0, 10), trun(), trun(8))])).toEqual([]);
    });

    it('rejects a base data offset which would precede the file', async () => {
      await expect(relocate([traf(tfhd(0, 0), trun(lead + 64))], -10)).rejects.toThrow(
        'MP4 track fragment base data offset would precede the file'
      );
      expect((await relocate([traf(tfhd(0, 10), trun(lead + 64))], -10)).map(r => r.value)).toEqual([0]);
    });

    it('requires auxiliary information to be on the same side of the movie as the samples', async () => {
      for (const version of [0, 1]) {
        const moved = await relocate([traf(tfhd(0, lead), trun(64), saio(version, 80, 90))]);
        expect(moved.map(replacement => replacement.value)).toEqual([lead + 1000]);
        // The auxiliary information precedes the movie, which the moved base would no longer locate
        await expect(relocate([traf(tfhd(0, 0), trun(lead + 64), saio(version, 10))])).rejects.toThrow(
          'MP4 track fragment with samples and auxiliary information on both sides of the movie'
        );
      }
    });

    it('rejects malformed auxiliary information offsets', async () => {
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', new Uint8Array(4)))])).rejects.toThrow(
        'Invalid MP4 auxiliary information offsets'
      );
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', full(1, u32(0))))])).rejects.toThrow(
        'Invalid MP4 auxiliary information offsets'
      );
      await expect(
        relocate([traf(tfhd(0, lead), trun(64), atom('saio', Buffer.concat([Buffer.from([2, 0, 0, 0]), u32(0)])))])
      ).rejects.toThrow('Unsupported MP4 auxiliary information offsets version');
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', full(0, u32(2), u32(80))))])).rejects.toThrow(
        'Truncated MP4 auxiliary information offsets'
      );
      const beyond = Buffer.concat([Buffer.from([1, 0, 0, 0]), u32(1), Buffer.alloc(8, 0xff)]);
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', beyond))])).rejects.toThrow(
        'MP4 offset exceeds safe range'
      );
      // An auxiliary information type and its parameter precede the entry count
      const typed = atom('saio', full(1, Buffer.from('cenc'), u32(0), u32(1), u32(80)));
      expect((await relocate([traf(tfhd(0, lead), trun(64), typed)])).map(r => r.value)).toEqual([lead + 1000]);
    });

    it('locates a later track fragment without a base by the data of the preceding one', async () => {
      // The data of the first track fragment follows the movie, and that of the second one continues after it
      expect(await relocate([traf(tfhd(0), trun(64)), traf(tfhd(0), trun(0)), traf(tfhd(0), trun())])).toEqual([]);
      await expect(relocate([traf(tfhd(0), trun(64)), traf(tfhd(0), trun(-200))])).rejects.toThrow(
        'MP4 track fragment with data which cannot be located'
      );
      // The data of the first track fragment precedes the movie
      const preceding = traf(tfhd(0, 10), trun(8));
      expect(await relocate([preceding, traf(tfhd(0), trun(0))])).toEqual([]);
      await expect(relocate([preceding, traf(tfhd(0), trun(8))])).rejects.toThrow(
        'MP4 track fragment with data which cannot be located'
      );
      // A track fragment without runs defines no data: its base does not locate the next track fragment
      const empty = traf(tfhd(0, lead + 500));
      await expect(relocate([preceding, empty, traf(tfhd(0), trun(lead + 64))])).rejects.toThrow(
        'MP4 track fragment with data which cannot be located'
      );
      expect((await relocate([preceding, empty, traf(tfhd(0), trun(0))])).map(r => r.value)).toEqual([lead + 1500]);
      // Without any data before it, a track fragment is located by the start of the movie fragment
      await expect(relocate([traf(tfhd(0, 10)), traf(tfhd(0), trun(-lead + 10))])).rejects.toThrow(
        'MP4 track fragment with samples on the other side of the movie'
      );
      expect(await relocate([traf(tfhd(0, 10)), traf(tfhd(0), trun(64))])).toEqual([]);
      // A track fragment without a header or without runs passes the base on
      expect(await relocate([traf(), traf(tfhd(0, lead)), traf(tfhd(0), trun(4))])).toHaveLength(1);
    });

    it('gives each movie fragment its own atom budget', async () => {
      const fragment = Buffer.from(atom('moof', traf(tfhd(0x020000), trun(64))));
      const source = await openSource(fragment);
      try {
        // Three atoms per movie fragment: more than 100,000 atoms in total
        const top = Array.from({ length: 40000 }, () => boxes(fragment)[0]);
        expect(await relocateFragments(source, top, 0, 8)).toEqual([]);
      } finally {
        await source.close();
      }
    });
  });

  it('does not write into the bytes of the source when relocating the random access index', async () => {
    const input = await sample('frag_bunny.mp4');
    const copy = Buffer.from(input);
    // A source returning a view on its bytes
    const source = {
      tokenizer: undefined as never,
      size: input.length,
      read: async (offset: number, length: number) => input.subarray(offset, offset + length),
      close: async () => {
        /* Nothing to close */
      }
    };
    await expect(relocateFragments(source, boxes(input), 0, 0xffffffff)).rejects.toThrow(
      'MP4 movie fragment offset exceeds 32 bits'
    );
    expect(input.equals(copy)).toBe(true);
    expect((await relocateFragments(source, boxes(input), 0, 8)).length).toBeGreaterThan(0);
    expect(input.equals(copy)).toBe(true);
  });

  it('accepts a movie fragment without track fragments', async () => {
    const input = await fixture('aac-faststart');
    const output = await updateBuffer(Buffer.concat([input, atom('moof', new Uint8Array())]), { title: 'Empty' });
    expect((await parseBuffer(output, 'audio/mp4')).common.title).toBe('Empty');
  });

  it('rejects a segment index preceding the movie', async () => {
    const input = await sample('fragmented-sidx.m4a');
    const [type, movie, index] = boxes(input);
    expect([movie.type, index.type]).toEqual(['moov', 'sidx']);
    const reordered = Buffer.concat([
      input.subarray(type.start, type.end),
      input.subarray(index.start, index.end),
      input.subarray(movie.start, movie.end),
      input.subarray(index.end)
    ]);
    await expect(updateBuffer(reordered, { title: 'No' })).rejects.toThrow(
      'MP4 segment index preceding the movie is not supported'
    );
  });

  it('rejects chapters for a fragmented file', async () => {
    const input = await sample('fragmented-sidx.m4a');
    await expect(updateBuffer(input, { chapters: [{ title: 'One', start: 0 }] })).rejects.toBeInstanceOf(
      UnsupportedFeatureError
    );
    // Nothing to remove
    expect((await parseBuffer(await updateBuffer(input, { title: 'Kept', chapters: null }))).common.title).toBe('Kept');
    // The samples of a chapter track would remain in the fragments
    const tracked = Buffer.concat([await sample('chapters-leading.m4b'), atom('moof', new Uint8Array())]);
    await expect(updateBuffer(tracked, { chapters: null })).rejects.toThrow(
      'Chapter removal is not supported for fragmented MP4'
    );
  });

  it('rejects malformed fragment structures', async () => {
    const input = await sample('fragmented-base-data-offset.m4a');
    const patch = { title: 'No', picture };
    const shortHeader = replaceBody(input, 'tfhd', body => body.writeUInt32BE(1, 0));
    // A header claiming a base data offset, cut off before it
    const position = shortHeader.indexOf(Buffer.from('tfhd')) - 4;
    const size = shortHeader.readUInt32BE(position);
    const cut = (keep: number) => {
      const output = Buffer.from(shortHeader);
      output.writeUInt32BE(keep, position);
      output.write('free', position + keep + 4, 'latin1');
      output.writeUInt32BE(size - keep, position + keep);
      return output;
    };
    await expect(updateBuffer(cut(8 + 12), patch)).rejects.toThrow('Invalid MP4 track fragment header');
    const truncated = Buffer.from(input);
    truncated.writeUInt32BE(8 + 4, position);
    truncated.writeUInt32BE(size - 12, position + 12);
    truncated.write('free', position + 16, 'latin1');
    await expect(updateBuffer(truncated, patch)).rejects.toThrow('Invalid MP4 track fragment header');
    await expect(
      updateBuffer(
        replaceBody(input, 'tfhd', body => body.writeBigUInt64BE(0xffffffffffffffffn, 8)),
        patch
      )
    ).rejects.toThrow('MP4 offset exceeds safe range');
    const run = input.indexOf(Buffer.from('trun')) - 4;
    for (const keep of [8 + 4, 8 + 8]) {
      const shortRun = Buffer.from(input);
      shortRun.writeUInt32BE(1, run + 8);
      shortRun.writeUInt32BE(keep, run);
      shortRun.writeUInt32BE(input.readUInt32BE(run) - keep, run + keep);
      shortRun.write('free', run + keep + 4, 'latin1');
      await expect(updateBuffer(shortRun, patch)).rejects.toThrow('Invalid MP4 track fragment run');
    }
    await expect(
      updateBuffer(
        replaceBody(input, 'tfra', body => body.writeUInt8(2, 0)),
        patch
      )
    ).rejects.toThrow('Unsupported MP4 track fragment random access version');
    await expect(
      updateBuffer(
        replaceBody(input, 'tfra', body => body.writeUInt32BE(1000, 12)),
        patch
      )
    ).rejects.toThrow('Truncated MP4 track fragment random access table');
    await expect(
      updateBuffer(
        replaceBody(input, 'tfra', body => body.writeBigUInt64BE(0xffffffffffffffffn, 16 + 8)),
        patch
      )
    ).rejects.toThrow('MP4 offset exceeds safe range');
    const index = input.indexOf(Buffer.from('tfra')) - 4;
    const shortIndex = Buffer.from(input);
    shortIndex.writeUInt32BE(8 + 8, index);
    shortIndex.writeUInt32BE(input.readUInt32BE(index) - 16, index + 16);
    shortIndex.write('free', index + 20, 'latin1');
    await expect(updateBuffer(shortIndex, patch)).rejects.toThrow('Invalid MP4 track fragment random access table');
  });

  it('rejects a movie fragment exceeding the size limit without reading it', async () => {
    const source = {
      tokenizer: undefined as never,
      size: 0x10000000,
      read: async () => {
        throw new Error('Unexpected read');
      },
      close: async () => {
        /* Nothing to close */
      }
    };
    await expect(
      relocateFragments(source, [{ type: 'moof', start: 0, end: 0x10000000, header: 8 }], 0, 8)
    ).rejects.toThrow('MP4 moof exceeds 64 MiB');
  });
});

describe('MP4 chapter writing', () => {
  const { alter, atom, body, boxes, descendants, find, rewrite } = mp4Boxes;
  const fixture = (name = 'chapters-leading') => fs.readFile(new URL(`./samples/mp4/${name}.m4b`, import.meta.url));
  const media = (data: Uint8Array) =>
    boxes(data)
      .filter(box => box.type === 'mdat')
      .map(box => Buffer.from(body(data, box)));
  const tracks = (data: Uint8Array) => find(data, 'trak');
  const trackId = (data: Uint8Array, track: mp4Boxes.Box) => {
    const header = boxes(data, track.start + track.header, track.end).find(box => box.type === 'tkhd')!;
    const bytes = body(data, header);
    return Token.UINT32_BE.get(bytes, bytes[0] === 1 ? 20 : 12);
  };
  const chapters = async (data: Uint8Array) =>
    (await parseBuffer(data, 'audio/mp4', { includeChapters: true })).format.chapters?.map(
      ({ title, start, timeScale }) => ({ title, start, timeScale })
    );
  const options: WriteOptions = { mp4ChapterFormat: 'quicktime' };
  const replacement: readonly IChapter[] = Object.freeze([
    Object.freeze({ title: '序章 🎵', start: 0, end: 3000, timeScale: 1000 }),
    Object.freeze({ title: '', start: 3 }),
    Object.freeze({ title: 'Finale', start: 70_000_000, end: 90_000_000, timeScale: 10_000_000 })
  ]);
  const expected = [
    { title: '序章 🎵', start: 0, timeScale: 1000 },
    { title: '', start: 3000, timeScale: 1000 },
    { title: 'Finale', start: 7000, timeScale: 1000 }
  ];

  describe('QuickTime chapter writing', () => {
    it.each(['nero', 'quicktime'] as const)(
      'writes common metadata, including lyrics and chapters, using %s chapters',
      async mp4ChapterFormat => {
        const input = await fixture('chapters-nero');
        const common: ICommonTagsResult = {
          title: 'Common metadata',
          lyrics: [{ text: 'First line\nSecond line', contentType: 1, timeStampFormat: 2, syncText: [] }],
          chapters: [
            { title: 'Opening', start: 0 },
            { title: 'Next', start: 3 }
          ]
        };
        const copy = structuredClone(common);
        const out = await updateBuffer(input, common, { mp4ChapterFormat });
        const metadata = await parseBuffer(out, 'audio/mp4', { includeChapters: true });
        expect(metadata.common.title).toBe(common.title);
        expect(metadata.common.lyrics?.[0].text).toBe(common.lyrics?.[0].text);
        expect(
          metadata.common.chapters?.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))
        ).toEqual(common.chapters);
        expect(metadata.common.chapters).toBe(metadata.format.chapters);
        expect(find(out, 'chpl')).toHaveLength(mp4ChapterFormat === 'nero' ? 1 : 0);
        expect(find(out, 'chap')).toHaveLength(mp4ChapterFormat === 'quicktime' ? 1 : 0);
        expect(common).toEqual(copy);
      }
    );

    it.each(['nero', 'quicktime'] as const)(
      'saves edited common.chapters through MediaFile in %s format',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          expect(mediaFile.metadata.common.chapters).toHaveLength(3);
          mediaFile.metadata.common.chapters = [
            { title: 'Edited', start: 0 },
            { title: 'Next', start: 3 }
          ];
          await mediaFile.save({ mp4ChapterFormat });
          const saved = await parseFile(file, { includeChapters: true });
          expect(saved.common.chapters?.map(chapter => chapter.title)).toEqual(['Edited', 'Next']);
          const out = await fs.readFile(file);
          expect(find(out, 'chpl')).toHaveLength(mp4ChapterFormat === 'nero' ? 1 : 0);
          expect(find(out, 'chap')).toHaveLength(mp4ChapterFormat === 'quicktime' ? 1 : 0);
          mediaFile.metadata.common.chapters = [];
          await mediaFile.save({ mp4ChapterFormat });
          expect((await parseFile(file, { includeChapters: true })).common.chapters).toBeUndefined();
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );

    it('rewrites loaded QuickTime chapters as a Nero list without holding their loaded ends against it', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        await fs.writeFile(file, await fixture('chapters-leading'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        const chapters = mediaFile.metadata.common.chapters!;
        const before = structuredClone(chapters);
        // The fixture's final chapter ends before the movie: a boundary which a Nero list does not store
        chapters[0].title = 'Renamed';
        await mediaFile.save();
        const out = await fs.readFile(file);
        expect(find(out, 'chpl')).toHaveLength(1);
        expect(find(out, 'chap')).toHaveLength(0);
        const written = (await parseFile(file, { includeChapters: true })).common.chapters!;
        expect(written.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))).toEqual(
          before.map(({ title, start, timeScale }, i) => ({
            title: i === 0 ? 'Renamed' : title,
            start: start / (timeScale ?? 1)
          }))
        );
        // The model keeps its loaded ends, and an unchanged model is not written again
        expect(chapters.at(-1)!.end).toBe(before.at(-1)!.end);
        expect((await mediaFile.save()).bytesWritten).toBe(0);
        // A second edit still passes with the loaded ends
        chapters[1].title = 'Renamed too';
        await mediaFile.save();
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[1].title).toBe('Renamed too');
        // Deleting a chapter moves the others: their loaded ends are recognized by time, not by position
        const removed = chapters.shift()!;
        await mediaFile.save();
        expect(
          (await parseFile(file, { includeChapters: true })).common.chapters?.map(chapter => chapter.title)
        ).toEqual(chapters.map(chapter => chapter.title));
        expect(chapters.map(chapter => chapter.title)).not.toContain(removed.title);
        // An end the caller supplies must follow the Nero rule
        chapters.at(-1)!.end = chapters.at(-1)!.end! - 1;
        await expect(mediaFile.save()).rejects.toThrow('Nero chapter ends must match the next start or movie duration');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it.each(['nero', 'quicktime'] as const)(
      'ends the loaded chapters at the next start when they are moved and saved as %s',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          const chapters = mediaFile.metadata.common.chapters!;
          expect(chapters.length).toBeGreaterThan(2);
          // The end of the first chapter remains as it was loaded
          chapters.splice(1, 1);
          await mediaFile.save({ mp4ChapterFormat });
          const written = (await parseFile(file, { includeChapters: true })).common.chapters!;
          expect(written.map(({ title }) => title)).toEqual(chapters.map(({ title }) => title));
          expect(written[0].end! / written[0].timeScale!).toBeCloseTo(written[1].start / written[1].timeScale!);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );

    it.each(['nero', 'quicktime'] as const)(
      'extends the chapter before a deleted last one when saved as %s',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          const chapters = mediaFile.metadata.common.chapters!;
          const { end, timeScale } = chapters.pop()!;
          await mediaFile.save({ mp4ChapterFormat });
          const written = (await parseFile(file, { includeChapters: true })).common.chapters!;
          expect(written.map(({ title }) => title)).toEqual(chapters.map(({ title }) => title));
          const last = written[written.length - 1];
          expect(last.end! / last.timeScale!).toBeCloseTo(end! / timeScale!);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );

    it('rejects to convert chapters of which the warning that these were cut, is omitted', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        const nero = await fixture('chapters-nero');
        // An atom which raises a warning before the chapters are read
        const stray = Buffer.alloc(16);
        stray.writeUInt32BE(stray.length, 0);
        stray.write('stsd', 4);
        const ftyp = nero.readUInt32BE(0);
        const input = Buffer.concat([nero.subarray(0, ftyp), stray, nero.subarray(ftyp)]);
        await fs.writeFile(file, input);
        const mediaFile = await MediaFile.open(file, { includeChapters: true, maxChapterCount: 1, maxWarnings: 1 });
        expect(mediaFile.metadata.quality.warnings.map(({ message }) => message)).toEqual([
          'Ignoring track-specific atom stsd outside a track',
          'Warning limit of 1 exceeded, further warnings are omitted'
        ]);
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        expect(await fs.readFile(file)).toEqual(input);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects to convert chapters which were cut at maxChapterCount', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        const input = await fixture('chapters-nero');
        await fs.writeFile(file, input);
        const mediaFile = await MediaFile.open(file, { includeChapters: true, maxChapterCount: 1 });
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        mediaFile.metadata.common.chapters![0].title = 'Renamed';
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        expect(await fs.readFile(file)).toEqual(input);
        delete mediaFile.metadata.common.chapters![0].end;
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toThrow('higher maxChapterCount');
        expect(await fs.readFile(file)).toEqual(input);
        // Another list replaces all chapters
        const partial = mediaFile.metadata.common.chapters!;
        mediaFile.metadata.common.chapters = [{ title: 'Replacement', start: 0 }];
        const replacement = mediaFile.save({ mp4ChapterFormat: 'quicktime' });
        // A save of the partial list which is queued behind it is still rejected
        mediaFile.metadata.common.chapters = partial;
        const queued = mediaFile.save({ mp4ChapterFormat: 'quicktime' });
        mediaFile.metadata.common.chapters = [{ title: 'Replacement', start: 0 }];
        await replacement;
        await expect(queued).rejects.toThrow('higher maxChapterCount');
        // Which chapters were loaded does not change how another value is rejected
        mediaFile.metadata.common.chapters = {} as IChapter[];
        await expect(mediaFile.save({ mp4ChapterFormat: 'quicktime' })).rejects.toBeInstanceOf(InvalidPatchError);
        mediaFile.metadata.common.chapters = [{ title: 'Replacement', start: 0 }];
        const { common } = await parseFile(file, { includeChapters: true });
        expect(common.chapters?.map(({ title }) => title)).toEqual(['Replacement']);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('leaves out the loaded end of a last chapter only when it equals its start', () => {
      const chapters = [
        { title: 'A', start: 0, end: 1 },
        { title: 'B', start: 1, end: 1 }
      ];
      const ends = (last: number) => {
        const loaded = [chapters[0], { ...chapters[1], end: last }];
        return new FileTagSnapshot({ chapters: loaded }).withoutLoadedEnds(loaded, true)?.map(({ end }) => end);
      };
      expect(ends(1)).toEqual([undefined, undefined]);
      expect(ends(2)).toEqual([undefined, 2]);
    });

    it('accepts a QuickTime chapter end which is rounded to the tick next to the start of the next one', async () => {
      const input = await fixture('chapters-nero');
      const { timeScale } = (
        await parseBuffer(await updateBuffer(input, { chapters: [{ title: 'A', start: 0 }] }, options), undefined, {
          includeChapters: true
        })
      ).common.chapters![0];
      const write = (ticks: number) =>
        updateBuffer(
          input,
          {
            chapters: [
              { title: 'A', start: 0, end: timeScale! + ticks, timeScale },
              { title: 'B', start: 1 }
            ]
          },
          options
        );
      const expected = await write(0);
      expect(await write(1)).toEqual(expected);
      expect(await write(-1)).toEqual(expected);
      await expect(write(2)).rejects.toThrow('QuickTime chapter ends must match');
      await expect(write(-2)).rejects.toThrow('QuickTime chapter ends must match');
    });

    it('preserves unchanged QuickTime chapters on lyrics-only saves and honors an explicit format selection', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
      try {
        const file = path.join(dir, 'book.m4b');
        await fs.writeFile(file, await fixture('chapters-leading'));
        const mediaFile = await MediaFile.open(file, { includeChapters: true });
        const before = structuredClone(mediaFile.metadata.common.chapters);
        mediaFile.metadata.common.lyrics = [{ text: 'Words', contentType: 1, timeStampFormat: 2, syncText: [] }];
        await mediaFile.save();
        const out = await fs.readFile(file);
        expect(find(out, 'chap')).toHaveLength(1);
        expect(media(out)).toHaveLength(1);
        const { common } = await parseFile(file, { includeChapters: true });
        expect(common.chapters).toEqual(before);
        expect(common.lyrics?.[0].text).toBe('Words');
        expect((await mediaFile.save()).bytesWritten).toBe(0);
        // The fixture's final chapter ends before the movie; Nero cannot preserve that boundary.
        await expect(mediaFile.save({ mp4ChapterFormat: 'nero' })).rejects.toThrow(
          'Nero chapter ends must match the next start or movie duration'
        );
        expect(await fs.readFile(file)).toEqual(out);
        expect(mediaFile.metadata.common.chapters).toEqual(before);
        expect((await mediaFile.save()).bytesWritten).toBe(0);

        // Explicitly allow the final chapter to extend to the movie end when changing formats.
        delete mediaFile.metadata.common.chapters!.at(-1)!.end;
        await mediaFile.save({ mp4ChapterFormat: 'nero' });
        const nero = await fs.readFile(file);
        expect(find(nero, 'chpl')).toHaveLength(1);
        expect(find(nero, 'chap')).toHaveLength(0);
        const converted = (await parseFile(file, { includeChapters: true })).common.chapters!;
        expect(converted.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))).toEqual(
          before!.map(({ title, start, timeScale }) => ({ title, start: start / (timeScale ?? 1) }))
        );
        expect(converted.at(-1)!.end! / (converted.at(-1)!.timeScale ?? 1)).toBeGreaterThan(
          before!.at(-1)!.end! / (before!.at(-1)!.timeScale ?? 1)
        );
        // A change within the loaded chapter list is not mistaken for an unchanged snapshot.
        mediaFile.metadata.common.chapters![0].title = 'Changed in place';
        await mediaFile.save({ mp4ChapterFormat: 'quicktime' });
        expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Changed in place');
        expect((await mediaFile.save()).bytesWritten).toBe(0);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it.each(['nero', 'quicktime'] as const)(
      'captures submitted %s chapters while preserving edits made during a save',
      async mp4ChapterFormat => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-common-chapters-'));
        try {
          const file = path.join(dir, 'book.m4b');
          await fs.writeFile(file, await fixture('chapters-nero'));
          const mediaFile = await MediaFile.open(file, { includeChapters: true });
          mediaFile.metadata.common.chapters![0].title = 'Submitted';
          const pending = mediaFile.save({ mp4ChapterFormat });
          mediaFile.metadata.common.chapters![0].title = 'Later';
          await pending;
          const intermediate = await fs.readFile(file);
          expect(find(intermediate, 'chap')).toHaveLength(mp4ChapterFormat === 'quicktime' ? 1 : 0);
          expect(find(intermediate, 'chpl')).toHaveLength(mp4ChapterFormat === 'nero' ? 1 : 0);
          expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Submitted');
          expect(mediaFile.metadata.common.chapters?.[0].title).toBe('Later');
          await mediaFile.save();
          expect((await parseFile(file, { includeChapters: true })).common.chapters?.[0].title).toBe('Later');
          expect((await mediaFile.save()).bytesWritten).toBe(0);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
    );
    it('reads and edits an independently muxed, QuickTime-only playable fixture', async () => {
      const input = await fixture('quicktime-chapters');
      expect(find(input, 'chpl')).toHaveLength(0);
      expect(
        (await chapters(input))?.map(({ title, start, timeScale }) => ({ title, seconds: start / timeScale! }))
      ).toEqual([
        { title: 'Opening', seconds: 0 },
        { title: 'Middle', seconds: 3 },
        { title: 'Finale', seconds: 7 }
      ]);
      const out = await updateBuffer(
        input,
        {
          chapters: [
            { title: 'Delayed', start: 1.25 },
            { title: 'Last', start: 7, end: 9 }
          ]
        },
        options
      );
      expect(await chapters(out)).toEqual([
        { title: 'Delayed', start: 27563, timeScale: 22050 },
        { title: 'Last', start: 154350, timeScale: 22050 }
      ]);
      expect(media(out).at(-1)).toEqual(media(input)[0]);
    });
    it('removes a Nero list directly under the movie, which the reader also selects', async () => {
      const nero = await fixture('chapters-nero');
      const list = find(nero, 'chpl')[0];
      const input = alter(nero, (box, payload) =>
        box.type === 'chpl'
          ? null
          : box.type === 'moov'
            ? Buffer.concat([payload, nero.subarray(list.start, list.end)])
            : payload
      );
      expect(
        boxes(input, ...(([movie]) => [movie.start + movie.header, movie.end] as const)(find(input, 'moov'))).map(
          box => box.type
        )
      ).toContain('chpl');
      expect(await chapters(input)).toEqual(await chapters(nero));
      // Without a title the reader prefers a Nero list, if one is left
      const out = await updateBuffer(input, { chapters: [{ title: '', start: 0 }] }, options);
      expect(find(out, 'chpl')).toHaveLength(0);
      const written = await chapters(out);
      expect(written).toHaveLength(1);
      expect(written).toMatchObject([{ title: '', start: 0 }]);
    });
    it('updates the movie header only, not another atom of that name', async () => {
      const nero = await fixture('chapters-nero');
      // A copy of the movie header: the reader takes any atom of this name as one
      const [header] = find(nero, 'mvhd');
      const opaque = Buffer.from(nero.subarray(header.start, header.end));
      const input = alter(nero, (box, payload) =>
        box.type === 'udta' && find(payload, 'chpl').length > 0 ? Buffer.concat([payload, opaque]) : payload
      );
      // Delayed chapters: the edit list of the chapter track is in units of the movie time scale
      const out = await updateBuffer(
        input,
        {
          chapters: [
            { title: 'A', start: 2 },
            { title: 'B', start: 4 },
            { title: 'C', start: 7, end: 9 }
          ]
        },
        options
      );
      expect((await parseBuffer(out, 'audio/mp4', { includeChapters: true })).format.chapters).toMatchObject([
        { title: 'A', start: 2000, end: 4000, timeScale: 1000 },
        { title: 'B', start: 4000, end: 7000, timeScale: 1000 },
        { title: 'C', start: 7000, end: 9000, timeScale: 1000 }
      ]);
      const headers = find(out, 'mvhd');
      expect(headers).toHaveLength(2);
      expect(Buffer.from(out.subarray(headers[1].start, headers[1].end))).toEqual(opaque);
    });
    it('gives equal chapter times the same tick, whatever their time scale', async () => {
      const input = await fixture('quicktime-chapters');
      // 1.25 seconds is tick 27562.5 of the movie timescale 22050, which rounds half up
      const expected = [
        { title: 'Delayed', start: 27563, timeScale: 22050 },
        { title: 'Last', start: 154350, timeScale: 22050 }
      ];
      for (const [start, timeScale] of [
        [1.25, 1],
        [5, 4],
        // 22050 / 132 is not exact as a floating point number
        [165, 132]
      ]) {
        const out = await updateBuffer(
          input,
          {
            chapters: [
              { title: 'Delayed', start, timeScale },
              { title: 'Last', start: 7 * timeScale, end: 9 * timeScale, timeScale }
            ]
          },
          options
        );
        expect(await chapters(out)).toEqual(expected);
      }
    });
    it.each([
      'chapters-leading',
      'chapters-nero',
      ...['leading', 'trailing'].flatMap(position =>
        ['normal', 'extended'].flatMap(header =>
          ['single', 'split'].map(layout => `seekable-chapters/${position}-${header}-${layout}`)
        )
      )
    ])('replaces %s chapters, leaving every original media payload unchanged', async name => {
      const input = await fixture(name);
      const copy = Buffer.from(input);
      const out = await updateBuffer(input, { chapters: replacement, title: 'Edited' }, options);
      expect(input).toEqual(copy);
      expect(await chapters(out)).toEqual(expected);
      expect((await parseBuffer(out)).common.title).toBe('Edited');
      expect(find(out, 'chpl')).toHaveLength(0);
      expect(tracks(out)).toHaveLength(2);
      expect(find(out, 'chap')).toHaveLength(1);
      const oldMedia = media(input);
      expect(media(out).filter(payload => oldMedia.some(old => old.equals(payload)))).toEqual(oldMedia);
      const oldMovie = boxes(input).find(box => box.type === 'moov')!;
      const offsets = (data: Uint8Array) => {
        const audio = tracks(data)[0];
        const table = descendants(data, audio.start + audio.header, audio.end).find(box =>
          ['stco', 'co64'].includes(box.type)
        )!;
        const payload = body(data, table);
        const count = Token.UINT32_BE.get(payload, 4);
        return Array.from({ length: count }, (_, i) =>
          table.type === 'stco'
            ? Token.UINT32_BE.get(payload, 8 + i * 4)
            : Number(Token.UINT64_BE.get(payload, 8 + i * 8))
        );
      };
      expect(offsets(out)).toEqual(
        offsets(input).map(offset => offset + (offset >= oldMovie.end ? out.length - input.length : 0))
      );
      expect(offsets(out).map(offset => Buffer.from(out.subarray(offset, offset + 16)))).toEqual(
        offsets(input).map(offset => Buffer.from(input.subarray(offset, offset + 16)))
      );
      const chapterTrack = tracks(out)[1];
      const description = descendants(out, chapterTrack.start + chapterTrack.header, chapterTrack.end).find(
        box => box.type === 'stsd'
      )!;
      const entry = body(out, description).subarray(8);
      expect(Buffer.from(entry.subarray(4, 8)).toString()).toBe('text');
      expect(Token.UINT64_BE.get(entry, 38)).toBe(0n);
      expect(Token.UINT16_BE.get(entry, 46)).toBe(3);
      expect(Buffer.from(entry.subarray(60, 60 + entry[59])).toString()).toBe('Geneva');
      const id = trackId(out, chapterTrack);
      expect(Token.UINT32_BE.get(body(out, find(out, 'chap')[0]), 0)).toBe(id);
      const header = body(out, find(out, 'tkhd')[1]);
      expect(header[3] & 1).toBe(0);
      const nextId = body(out, find(out, 'mvhd')[0]);
      expect(Token.UINT32_BE.get(nextId, nextId[0] === 1 ? 108 : 96)).toBeGreaterThan(id);
      const table = descendants(out, chapterTrack.start + chapterTrack.header, chapterTrack.end).find(
        box => box.type === 'co64'
      )!;
      const offset = Number(Token.UINT64_BE.get(body(out, table), 8));
      const sizes = body(out, find(out, 'stsz')[1]);
      let sampleOffset = offset;
      for (let i = 0; i < replacement.length; i++) {
        const text = Buffer.from(replacement[i].title);
        expect(Token.UINT16_BE.get(out, sampleOffset)).toBe(text.length);
        expect(Buffer.from(out.subarray(sampleOffset + 2, sampleOffset + 2 + text.length))).toEqual(text);
        expect(Buffer.from(out.subarray(sampleOffset + 2 + text.length, sampleOffset + 14 + text.length))).toEqual(
          Buffer.from([0, 0, 0, 12, 101, 110, 99, 100, 0, 0, 1, 0])
        );
        sampleOffset += Token.UINT32_BE.get(sizes, 12 + i * 4);
      }
      expect(Buffer.from(body(out, find(out, 'stts')[1]))).toEqual(
        Buffer.from([
          0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 1, 0, 0, 11, 184, 0, 0, 0, 1, 0, 0, 15, 160, 0, 0, 0, 1, 0, 0, 7, 208
        ])
      );
    });

    it('preserves chapters when the option is supplied without a chapter patch', async () => {
      const input = await fixture();
      const out = await updateBuffer(input, { title: 'Other', chapters: undefined }, options);
      // The whole chapters, ends included: `chapters()` leaves the ends out
      const read = async (data: Uint8Array) =>
        (await parseBuffer(data, 'audio/mp4', { includeChapters: true })).format.chapters;
      expect(await read(out)).toEqual(await read(input));
      expect((await read(out))?.at(-1)?.end).toBeDefined();
      expect(media(out)).toEqual(media(input));
      expect(find(out, 'chap')).toHaveLength(1);
    });

    it.each([{ value: null }, { value: [] }] as const)(
      'removes generated tracks with $value and can switch back to Nero',
      async ({ value }) => {
        const input = await updateBuffer(await fixture(), { chapters: replacement }, options);
        const out = await updateBuffer(input, { chapters: value }, options);
        expect(await chapters(out)).toBeUndefined();
        expect(tracks(out)).toHaveLength(1);
        expect(find(out, 'chap')).toHaveLength(0);
        expect(media(out)).toEqual(media(input));
        const nero = await updateBuffer(input, { chapters: [{ title: 'Nero', start: 0 }] });
        expect(find(nero, 'chpl')).toHaveLength(1);
        expect(find(nero, 'chap')).toHaveLength(0);
      }
    );

    it('replaces an existing generated track without accumulating tracks or references', async () => {
      const first = await updateBuffer(await fixture(), { chapters: replacement }, options);
      const out = await updateBuffer(first, { chapters: [{ title: 'Only', start: 0 }] }, options);
      expect(await chapters(out)).toEqual([{ title: 'Only', start: 0, timeScale: 1000 }]);
      expect(tracks(out)).toHaveLength(2);
      expect(find(out, 'chap')).toHaveLength(1);
      expect(trackId(out, tracks(out)[1])).toBe(trackId(first, tracks(first)[1]));
      expect(media(out)).toHaveLength(media(first).length + 1); // Logical deletion, not media compaction.
    });

    it('represents a delayed first start and a shortened final end without dummy chapters', async () => {
      const out = await updateBuffer(
        await fixture(),
        {
          chapters: [
            { title: 'Delayed', start: 1.2504 },
            { title: 'Last', start: 7, end: 9 }
          ]
        },
        options
      );
      expect(await chapters(out)).toEqual([
        { title: 'Delayed', start: 1250, timeScale: 1000 },
        { title: 'Last', start: 7000, timeScale: 1000 }
      ]);
      const edit = body(out, find(out, 'elst').at(-1)!);
      expect(edit.length).toBe(32);
      expect(Token.UINT32_BE.get(edit, 8)).toBe(1250);
      expect(Token.INT32_BE.get(edit, 12)).toBe(-1);
      expect(Token.UINT32_BE.get(edit, 20)).toBe(7750);
    });

    it.each(['bytes', 'blob'])('supports browser %s inputs with independent output ownership', async kind => {
      const input = await fixture();
      const storage = Buffer.concat([Buffer.alloc(13), input, Buffer.alloc(17)]);
      const copy = Buffer.from(storage);
      const view = storage.subarray(13, 13 + input.length);
      const out = await updateBrowserBuffer(
        kind === 'bytes' ? view : new Blob([view]),
        { chapters: replacement },
        options
      );
      expect(await chapters(out)).toEqual(expected);
      expect(storage).toEqual(copy);
      out[0] ^= 1;
      expect(storage).toEqual(copy);
    });

    it.each([true, false])('supports file save/reopen, dry-run and backup (atomic=%s)', async atomic => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-qt-'));
      try {
        const file = path.join(dir, 'book.m4b');
        const input = await fixture();
        await fs.writeFile(file, input);
        const dry = await updateFile(
          file,
          { chapters: replacement },
          { ...options, atomic, dryRun: true, backup: true }
        );
        expect(await fs.readFile(file)).toEqual(input);
        expect(await fs.readdir(dir)).toEqual(['book.m4b']);
        await expect(
          updateFile(file, { chapters: [{ title: 'Bad', start: -1 }] }, { ...options, atomic, backup: true })
        ).rejects.toBeInstanceOf(InvalidPatchError);
        expect(await fs.readdir(dir)).toEqual(['book.m4b']);
        const written = await updateFile(file, { chapters: replacement }, { ...options, atomic, backup: true });
        expect(written.bytesWritten).toBe(dry.bytesWritten);
        expect(written.atomic).toBe(atomic);
        expect(await fs.readFile(`${file}.bak`)).toEqual(input);
        expect(
          (await parseFile(file, { includeChapters: true })).format.chapters?.map(({ title, start, timeScale }) => ({
            title,
            start,
            timeScale
          }))
        ).toEqual(expected);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('plans without reading media or mutating borrowed inputs', async () => {
      const input = await fixture();
      const before = Buffer.from(input);
      const backing = await openSource(input);
      const top = boxes(input);
      const movie = top.find(box => box.type === 'moov')!;
      const assertMetadataRead = (offset: number, length: number) => {
        const headerRead = top.some(
          box => offset === box.start && length > 0 && length <= Math.min(16, input.length - offset)
        );
        expect(headerRead || (offset >= movie.start && offset + length <= movie.end)).toBe(true);
      };
      const peek = backing.tokenizer.peekBuffer.bind(backing.tokenizer);
      backing.tokenizer.peekBuffer = (buffer, options) => {
        assertMetadataRead(options?.position ?? backing.tokenizer.position, options?.length ?? buffer.length);
        return peek(buffer, options);
      };
      try {
        const source = {
          ...backing,
          size: input.length,
          tokenizer: backing.tokenizer,
          close: async () => {
            throw new Error('Borrowed source closed');
          },
          read: async (offset: number, length: number) => {
            assertMetadataRead(offset, length);
            return input.subarray(offset, offset + length);
          }
        };
        const plan = await buildMp4Update(source, { chapters: replacement }, options);
        expect(input).toEqual(before);
        const out = Buffer.concat(
          plan.chunks.map(chunk =>
            chunk instanceof Uint8Array ? chunk : input.subarray(chunk.offset, chunk.offset + chunk.length)
          )
        );
        expect(await chapters(out)).toEqual(expected);
      } finally {
        await backing.close();
      }
    });

    it('writes more chapters and longer titles than a Nero list holds', async () => {
      const input = await fixture('chapters-nero');
      const entries = Array.from({ length: 1_100 }, (_, i) => ({ title: `${i} ${'界'.repeat(86)}`, start: i / 200 }));
      const out = await updateBuffer(input, { chapters: entries }, options);
      const metadata = await parseBuffer(out, 'audio/mp4', { includeChapters: true, maxChapterCount: 2_000 });
      expect(
        metadata.format.chapters?.map(({ title, start, timeScale }) => ({ title, start: start / timeScale! }))
      ).toEqual(entries);
      const longest = 'a'.repeat(0xffff);
      const written = await chapters(await updateBuffer(input, { chapters: [{ title: longest, start: 0 }] }, options));
      expect(written?.map(chapter => chapter.title)).toEqual([longest]);
      await expect(updateBuffer(input, { chapters: [{ title: `${longest}a`, start: 0 }] }, options)).rejects.toThrow(
        'MP4 chapter titles support at most 65535 UTF-8 bytes'
      );
      await expect(updateBuffer(input, { chapters: new Array(1) }, options)).rejects.toBeInstanceOf(InvalidPatchError);
    });

    it('builds a QuickTime chapter track of 200,000 chapters', () => {
      const title = new Uint8Array(0);
      const track = quickTimeTrack(
        Array.from({ length: 200_000 }, (_, i) => ({ start: i, end: i + 1, title })),
        2,
        1000
      );
      // A sample holds the 16-bit title length and the encd atom
      expect(track.media).toHaveLength(8 + 200_000 * 14);
      expect(find(track.buildTrack(0), 'stsz')).toHaveLength(1);
    });

    it('keeps the 255-chapter / 255-byte limits of a Nero list', async () => {
      const input = await fixture('chapters-nero');
      const entries = Array.from({ length: 256 }, (_, i) => ({ title: '', start: i / 100 }));
      await expect(updateBuffer(input, { chapters: entries }, { mp4ChapterFormat: 'nero' })).rejects.toThrow(
        'MP4 chapter lists support an array of at most 255 chapters'
      );
      await expect(
        updateBuffer(input, { chapters: [{ title: '界'.repeat(86), start: 0 }] }, { mp4ChapterFormat: 'nero' })
      ).rejects.toThrow('MP4 chapter titles support at most 255 UTF-8 bytes');
    });

    it.each(
      [
        [
          { title: '', start: 0 },
          { title: '', start: 0.0004 }
        ],
        [
          { title: '', start: 0, end: 2 },
          { title: '', start: 3 }
        ],
        [
          { title: '', start: 0, end: 4 },
          { title: '', start: 3 }
        ],
        [{ title: '', start: 0, end: 0 }],
        [{ title: '', start: 0, end: 20 }],
        [{ title: '', start: 0, url: { url: 'https://example.org', description: '' } }]
      ].map(entries => ({ entries }))
    )('rejects collapsed starts and unrepresentable fields: $entries', async ({ entries }) => {
      await expect(updateBuffer(await fixture(), { chapters: entries }, options)).rejects.toBeInstanceOf(
        entries.length === 2 && entries[1].start < 0.001 ? InvalidPatchError : UnsupportedFeatureError
      );
    });

    it('references the chapter track from every enabled audio/video track and preserves other references', async () => {
      const input = await fs.readFile(new URL('./samples/mp4/mp4-audio-video.mp4', import.meta.url));
      // A nonzero start: any sample rate gives sample offset zero for a chapter at zero
      const out = await updateBuffer(input, { chapters: [{ title: 'AV', start: 0.02 }] }, options);
      expect(tracks(out)).toHaveLength(tracks(input).length + 1);
      const originalIds = new Set(tracks(input).map(track => trackId(input, track)));
      const generated = tracks(out).filter(track => !originalIds.has(trackId(out, track)));
      expect(generated).toHaveLength(1);
      const chapterId = trackId(out, generated[0]);
      const owners = tracks(out).filter(track => {
        const children = descendants(out, track.start + track.header, track.end);
        const header = body(out, children.find(box => box.type === 'tkhd')!);
        const handler = body(out, children.find(box => box.type === 'hdlr')!);
        return (
          (Token.UINT24_BE.get(header, 1) & 1) !== 0 &&
          ['soun', 'audi', 'vide'].includes(Buffer.from(handler.subarray(8, 12)).toString('latin1'))
        );
      });
      expect(owners).toHaveLength(2);
      for (const owner of owners) {
        const references = boxes(out, owner.start + owner.header, owner.end).filter(box => box.type === 'tref');
        expect(references).toHaveLength(1);
        const chapterReferences = boxes(out, references[0].start + references[0].header, references[0].end).filter(
          box => box.type === 'chap'
        );
        expect(chapterReferences).toHaveLength(1);
        const reference = body(out, chapterReferences[0]);
        expect(reference).toHaveLength(4);
        expect(Token.UINT32_BE.get(reference, 0)).toBe(chapterId);
      }
      const videoOnly = Buffer.from(out);
      const audioOwner = owners.find(owner => {
        const handler = descendants(out, owner.start + owner.header, owner.end).find(box => box.type === 'hdlr')!;
        return ['soun', 'audi'].includes(Buffer.from(body(out, handler).subarray(8, 12)).toString('latin1'));
      })!;
      const audioReference = descendants(out, audioOwner.start + audioOwner.header, audioOwner.end).find(
        box => box.type === 'chap'
      )!;
      videoOnly.write('free', audioReference.start + 4);
      const { format } = await parseBuffer(videoOnly, 'video/mp4', { includeChapters: true });
      // The offset follows from the rate of the audio track, which no longer refers to the chapter track
      expect(format.sampleRate).toBe(8000);
      expect(format.chapters).toMatchObject([{ title: 'AV', sampleOffset: 160 }]);

      const independent = alter(await fixture(), (box, payload) =>
        box.type === 'tref' ? Buffer.concat([payload, atom('hint', Buffer.from([0, 0, 0, 99]))]) : payload
      );
      const edited = await updateBuffer(independent, { chapters: replacement }, options);
      expect(Buffer.from(body(edited, find(edited, 'hint')[0]))).toEqual(Buffer.from([0, 0, 0, 99]));
      expect(find(edited, 'chap')).toHaveLength(1);
      const shared = alter(await fixture(), (box, payload) =>
        box.type === 'tref' ? Buffer.concat([payload, atom('hint', Buffer.from([0, 0, 0, 2]))]) : payload
      );
      await expect(updateBuffer(shared, { chapters: replacement }, options)).rejects.toBeInstanceOf(
        UnsupportedFeatureError
      );
    });

    it('rejects missing owners and duplicate IDs rather than corrupting references', async () => {
      const disabled = alter(await fixture('chapters-nero'), (box, payload) => {
        const out = Buffer.from(payload);
        if (box.type === 'tkhd') {
          out[3] &= ~1;
        }
        return out;
      });
      await expect(updateBuffer(disabled, { chapters: replacement }, options)).rejects.toBeInstanceOf(
        UnsupportedFeatureError
      );
      const duplicate = alter(await fixture(), (box, payload) => {
        const out = Buffer.from(payload);
        if (box.type === 'tkhd') {
          out.writeUInt32BE(1, 12);
        }
        return out;
      });
      await expect(updateBuffer(duplicate, { chapters: replacement }, options)).rejects.toBeInstanceOf(
        InvalidFileError
      );
    });

    it('validates the format option and rejects it for other containers', async () => {
      await expect(updateBuffer(await fixture(), {}, { mp4ChapterFormat: 'other' as 'nero' })).rejects.toBeInstanceOf(
        InvalidPatchError
      );
      const flac = await fs.readFile(new URL('./samples/flac/flac.flac', import.meta.url));
      await expect(updateBuffer(flac, {}, options)).rejects.toBeInstanceOf(UnsupportedFeatureError);
    });

    it.each(['media', 'movie'])('handles a size-to-end %s atom without swallowing generated data', async shape => {
      const input = await fixture(shape === 'media' ? 'chapters-leading' : 'seekable-chapters/trailing-normal-single');
      const last = boxes(input).at(-1)!;
      expect(last.type).toBe(shape === 'media' ? 'mdat' : 'moov');
      input.writeUInt32BE(0, last.start);
      const out = await updateBuffer(input, { chapters: replacement }, options);
      expect(await chapters(out)).toEqual(expected);
      expect(media(out)).toHaveLength(media(input).length + 1);
      expect(media(out).filter(payload => media(input).some(old => old.equals(payload)))).toEqual(media(input));
    });

    it('avoids IDs reserved by unrelated references and rejects exhausted track IDs', async () => {
      const input = alter(await fixture('chapters-nero'), (box, payload) =>
        box.type === 'trak' ? Buffer.concat([payload, atom('tref', atom('hint', Buffer.from([0, 0, 0, 2])))]) : payload
      );
      const out = await updateBuffer(input, { chapters: replacement }, options);
      expect(trackId(out, tracks(out).at(-1)!)).toBe(3);
      const exhausted = alter(await fixture('chapters-nero'), (box, payload) => {
        const out = Buffer.from(payload);
        if (box.type === 'tkhd') {
          out.writeUInt32BE(0xfffffffe, 12);
        }
        return out;
      });
      await expect(updateBuffer(exhausted, { chapters: replacement }, options)).rejects.toThrow(
        'No available QuickTime chapter track ID'
      );
    });

    it('uses version-1 track/media/edit headers for large timestamps, but bounds sample durations', async () => {
      const input = alter(await fixture('chapters-nero'), (box, payload) => {
        if (box.type !== 'mvhd') {
          return payload;
        }
        const wide = Buffer.alloc(112);
        wide[0] = 1;
        wide.writeUInt32BE(1, 20);
        wide.writeBigUInt64BE(0x100000010n, 24);
        wide.set(payload.subarray(20), 32);
        return wide;
      });
      const out = await updateBuffer(
        input,
        {
          chapters: [
            { title: 'Late', start: 0xfffffffe },
            { title: 'Last', start: 0x100000001, end: 0x100000003 }
          ]
        },
        options
      );
      expect(await chapters(out)).toEqual([
        { title: 'Late', start: 0xfffffffe, timeScale: 1 },
        { title: 'Last', start: 0x100000001, timeScale: 1 }
      ]);
      const header = body(out, find(out, 'tkhd').at(-1)!);
      expect(header[0]).toBe(1);
      expect(Token.UINT64_BE.get(header, 28)).toBe(0x100000003n);
      expect(body(out, find(out, 'mdhd').at(-1)!)[0]).toBe(1);
      expect(body(out, find(out, 'elst').at(-1)!)[0]).toBe(1);
      await expect(updateBuffer(input, { chapters: [{ title: 'Too long', start: 0 }] }, options)).rejects.toThrow(
        'sample timing range'
      );
    });

    it.each(['leading', 'trailing'])(
      'plans a sparse >4 GiB %s layout with co64 offsets and no media allocation',
      async layout => {
        const input = await fixture('chapters-nero');
        const backing = await openSource(input);
        try {
          const ftyp = boxes(input).find(box => box.type === 'ftyp')!;
          const fileType = input.subarray(ftyp.start, ftyp.end);
          const originalMovie = boxes(input).find(box => box.type === 'moov')!;
          const oldOffset = 0xfffffff0;
          const movie = rewrite(input.subarray(originalMovie.start, originalMovie.end), (box, payload) => {
            if (box.type !== 'stco') {
              return payload;
            }
            const updated = Buffer.from(payload);
            for (let p = 8; p < updated.length; p += 4) {
              updated.writeUInt32BE(oldOffset, p);
            }
            return updated;
          });
          const movieStart = layout === 'leading' ? fileType.length : 0x100000100;
          const mediaStart = layout === 'leading' ? movieStart + movie.length : fileType.length;
          const size = layout === 'leading' ? 0x100000100 : movieStart + movie.length;
          const mediaHeader = Buffer.alloc(16);
          mediaHeader.writeUInt32BE(1);
          mediaHeader.write('mdat', 4);
          mediaHeader.writeBigUInt64BE(BigInt((layout === 'leading' ? size : movieStart) - mediaStart), 8);
          const source = {
            size,
            tokenizer: backing.tokenizer,
            close: async () => {
              throw new Error('Borrowed source closed');
            },
            read: async (offset: number, length: number) => {
              if (offset === 0) {
                return fileType.subarray(0, length);
              }
              if (offset === movieStart) {
                return movie.subarray(0, length);
              }
              if (offset === mediaStart && length <= 16) {
                return mediaHeader.subarray(0, length);
              }
              throw new Error('Unexpected sparse media read');
            }
          };
          const plan = await buildMp4Update(source, { chapters: [{ title: 'Sparse', start: 0 }] }, options);
          const [updated, chapterData] = plan.chunks.filter(chunk => chunk instanceof Uint8Array);
          const chapterIndex = plan.chunks.indexOf(chapterData);
          const chapterStart = plan.chunks.slice(0, chapterIndex).reduce((offset, chunk) => offset + chunk.length, 0);
          const [chapterMedia] = boxes(chapterData);
          expect(chapterMedia.type).toBe('mdat');
          expect(find(updated, 'co64')).toHaveLength(layout === 'leading' ? 2 : 1);
          const chapterTable = find(updated, 'co64').at(-1)!;
          expect(Token.UINT64_BE.get(body(updated, chapterTable), 8)).toBe(BigInt(chapterStart + chapterMedia.header));

          const relocated = layout === 'leading';
          const oldAudio = body(movie, find(movie, 'stco')[0]);
          const audio = body(updated, find(updated, relocated ? 'co64' : 'stco')[0]);
          const count = Token.UINT32_BE.get(oldAudio, 4);
          expect(Token.UINT32_BE.get(audio, 4)).toBe(count);
          const delta = relocated ? updated.length - movie.length + chapterData.length : 0;
          const actual = Array.from({ length: count }, (_, i) =>
            relocated ? Number(Token.UINT64_BE.get(audio, 8 + i * 8)) : Token.UINT32_BE.get(audio, 8 + i * 4)
          );
          expect(actual).toEqual(
            Array.from({ length: count }, (_, i) => Token.UINT32_BE.get(oldAudio, 8 + i * 4) + delta)
          );
        } finally {
          await backing.close();
        }
      }
    );
  });

  describe('independent test box walker boundaries', () => {
    it('resolves a regular size-zero box to the remaining parent length', () => {
      const data = atom('free', Buffer.alloc(4));
      data.writeUInt32BE(0);
      expect(boxes(data)).toEqual([{ type: 'free', start: 0, end: 12, header: 8 }]);
    });

    it.each([0n, 8n, 17n, BigInt(Number.MAX_SAFE_INTEGER) + 1n])('rejects invalid extended length %s', length => {
      const data = Buffer.alloc(16);
      data.writeUInt32BE(1);
      data.write('free', 4);
      data.writeBigUInt64BE(length, 8);
      expect(() => boxes(data)).toThrow('Invalid test box size');
    });

    it('rejects truncated headers, undersized boxes and boxes exceeding their parent', () => {
      expect(() => boxes(Buffer.alloc(7))).toThrow('Truncated test box header');
      const extended = atom('free', Buffer.alloc(4));
      extended.writeUInt32BE(1);
      expect(() => boxes(extended)).toThrow('Truncated test box header');
      for (const size of [4, 13]) {
        const data = atom('free', Buffer.alloc(4));
        data.writeUInt32BE(size);
        expect(() => boxes(data)).toThrow('Invalid test box size');
      }
    });
  });

  describe('QuickTime chapter review regressions', () => {
    const parse = (data: Uint8Array, stream: boolean) =>
      stream
        ? parseStream(Readable.from([data], { objectMode: false }), 'audio/mp4', { includeChapters: true })
        : parseBuffer(data, 'audio/mp4', { includeChapters: true });

    it.each([false, true])(
      'derives sample offsets from delayed chapter starts, not relocated title bytes (stream=%s)',
      async stream => {
        const entries = [
          { title: 'First', start: 1.25, end: 3 },
          { title: 'Second', start: 3, end: 5 }
        ];
        const data = await updateBuffer(await fixture('chapters-nero'), { chapters: entries }, options);
        const metadata = await parse(data, stream);
        expect(metadata.common.chapters?.map(chapter => chapter.sampleOffset)).toEqual(
          entries.map(chapter => Math.round(chapter.start * metadata.format.sampleRate!))
        );
      }
    );
  });
});
