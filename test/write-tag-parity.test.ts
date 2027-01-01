import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type ICommonTagsResult,
  type ILyricsTag,
  InvalidPatchError,
  lrcToLyrics,
  parseBuffer,
  type TagPatch,
  updateBuffer,
  updateFile
} from '../lib/index.js';
import { COMMON_FIELDS, completePatch, fullCommon } from './helpers/common-tags.js';
import { makeFlac } from './helpers/flac.js';
import { readTags } from './helpers/read.js';
import { samplePath } from './helpers/util.js';
import { riffChunk } from './helpers/wav.js';

describe('music-metadata read-back', () => {
  it('writes tags that music-metadata maps to common fields', async () => {
    const input = makeFlac();
    const output = await updateBuffer(input, {
      title: 'Parity title',
      artist: 'Display artist',
      artists: ['Artist A', 'Artist B'],
      albumArtist: 'Display album artist',
      albumArtists: ['Album Artist A', 'Album Artist B'],
      album: 'Parity album',
      date: '2025-06-01',
      originalDate: '1999-01-01',
      genres: ['Jazz', 'Fusion'],
      comments: 'Parity comment',
      composers: ['Composer A', 'Composer B'],
      trackNumber: 4,
      trackTotal: 12,
      discNumber: 1,
      discTotal: 2,
      mbRecordingId: 'recording-id',
      mbReleaseTrackId: 'release-track-id',
      mbReleaseId: 'album-id',
      mbArtistId: ['artist-id-1', 'artist-id-2'],
      mbAlbumArtistId: ['album-artist-id'],
      mbReleaseGroupId: 'release-group-id',
      mbWorkId: 'work-id'
    });

    const parsed = await parseBuffer(output, { mimeType: 'audio/flac' });
    const common = parsed.common;

    expect(common.title).toBe('Parity title');
    // Preserve the display artist independently of the individual artist list.
    expect(common.artist).toBe('Display artist');
    expect(common.artists).toEqual(['Artist A', 'Artist B']);
    expect(common.albumArtist).toBe('Display album artist');
    expect(common.albumArtists).toEqual(['Album Artist A', 'Album Artist B']);
    expect(common.album).toBe('Parity album');
    expect(common.date).toBe('2025-06-01');
    expect(common.originalDate).toBe('1999-01-01');
    expect(common.genres).toEqual(['Jazz', 'Fusion']);
    expect(common.comments?.map(comments => comments.text)).toEqual(['Parity comment']);
    expect(common.composers).toEqual(['Composer A', 'Composer B']);
    expect(common.trackNumber).toBe(4);
    expect(common.trackTotal).toBe(12);
    expect(common.discNumber).toBe(1);
    expect(common.discTotal).toBe(2);
    expect(common.mbRecordingId).toBe('recording-id');
    expect(common.mbReleaseTrackId).toBe('release-track-id');
    expect(common.mbReleaseId).toBe('album-id');
    expect(common.mbArtistId).toEqual(['artist-id-1', 'artist-id-2']);
    expect(common.mbAlbumArtistId).toEqual(['album-artist-id']);
    expect(common.mbReleaseGroupId).toBe('release-group-id');
    expect(common.mbWorkId).toBe('work-id');

    const viaEditor = await readTags(output);
    expect(viaEditor.common).toEqual(common);
    expect(viaEditor.native).toEqual(parsed.native);
    expect(viaEditor.pictures).toEqual(parsed.common.picture ?? []);
  });
});

// Compile-time regression: every reader result must be a valid patch without a cast.
const acceptsCommonTags = (common: ICommonTagsResult): TagPatch => common;
void acceptsCommonTags;

// Lyrics may be supplied as a string, one entry or an array of entries.
const singleLyricsEntry: TagPatch = { lyrics: { text: 'Words' } };
const lyricsEntryArray: TagPatch = { lyrics: [{ text: 'Words', language: 'zho' }] };
void singleLyricsEntry;
void lyricsEntryArray;

describe('complete common-tag writing', () => {
  it('reads back Vorbis common text fields with their declared types', async () => {
    const fields = [
      'technicians',
      'longDescription',
      'tvShow',
      'tvShowSort',
      'tvSeason',
      'tvEpisode',
      'tvEpisodeId',
      'tvNetwork',
      'podcast',
      'podcastUrl',
      'gapless',
      'musicIpFingerprint',
      'performer:instrument',
      'averageLevel',
      'peakLevel',
      'originalAlbum',
      'originalArtist',
      'categories',
      'hdVideo',
      'keywords',
      'movement',
      'movementNumber',
      'podcastId',
      'showMovement',
      'stik',
      'playCounter'
    ] as const;
    const tags = Object.fromEntries(fields.map(field => [field, fullCommon[field]]));
    const updated = await updateBuffer(makeFlac(), tags);
    expect((await parseBuffer(updated)).common).toMatchObject(tags);
  });

  it('preserves fractional Vorbis average and peak levels', async () => {
    const tags = { averageLevel: 0.125, peakLevel: 1.75 };
    const updated = await updateBuffer(makeFlac(), tags);
    expect((await parseBuffer(updated)).common).toMatchObject(tags);
  });

  it('omits invalid Vorbis levels from the common model', async () => {
    const { common } = await parseBuffer(
      makeFlac({
        comments: [
          { key: 'AVERAGELEVEL', value: '   ' },
          { key: 'PEAKLEVEL', value: 'Infinity' }
        ]
      })
    );
    expect(common.averageLevel).toBeUndefined();
    expect(common.peakLevel).toBeUndefined();
  });

  it('reads back ID3 common text fields with their declared types', async () => {
    const fields = [
      'work',
      'technicians',
      'longDescription',
      'tvShow',
      'tvShowSort',
      'tvSeason',
      'tvEpisode',
      'tvEpisodeId',
      'tvNetwork',
      'gapless',
      'performer:instrument',
      'notes',
      'hdVideo',
      'showMovement',
      'stik'
    ] as const;
    const tags = Object.fromEntries(fields.map(field => [field, fullCommon[field]]));
    const updated = await updateBuffer(Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]), tags);
    expect((await parseBuffer(updated)).common).toMatchObject(tags);
  });

  for (const format of ['flac', 'mp3'] as const) {
    it(`writes all common fields to ${format} without losing any audio bytes`, async () => {
      const source =
        format === 'flac'
          ? makeFlac()
          : await readFile(path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"));
      const input = Buffer.from(source);
      const output = await updateBuffer(input, completePatch);
      const parsed = await parseBuffer(output, { mimeType: `audio/${format === 'mp3' ? 'mpeg' : 'flac'}` });
      expect(parsed.common.title).toBe(fullCommon.title);
      expect(parsed.common.replayGainTrackGain).toEqual(fullCommon.replayGainTrackGain);
      expect(parsed.common.replayGainTrackPeak).toEqual(fullCommon.replayGainTrackPeak);
      expect(input).toEqual(Buffer.from(source));
      const audio = (data: Uint8Array) => {
        if (format === 'mp3') {
          const size = data.subarray(6, 10).reduce((n, b) => n * 128 + b, 0);
          return data.subarray(10 + size);
        }
        let offset = 4;
        for (;;) {
          const last = data[offset]! & 128;
          const size = data[offset + 1]! * 65536 + data[offset + 2]! * 256 + data[offset + 3]!;
          offset += 4 + size;
          if (last) {
            return data.subarray(offset);
          }
        }
      };
      expect(Buffer.from(audio(output))).toEqual(Buffer.from(audio(input)));
      const deleted = Object.fromEntries(Object.keys(completePatch).map(key => [key, null])) as TagPatch;
      const cleared = await updateBuffer(output, deleted);
      expect(Buffer.from(audio(cleared))).toEqual(Buffer.from(audio(input)));
      expect(
        (await parseBuffer(cleared, { mimeType: `audio/${format === 'mp3' ? 'mpeg' : 'flac'}` })).common.title
      ).toBeUndefined();
    });
  }
});

const nativeOverrides: Record<string, string> = {
  producers: 'TIPL',
  engineers: 'TIPL',
  arrangers: 'TIPL',
  mixers: 'TIPL',
  djMixers: 'TIPL',
  gapless: 'COMM',
  trackNumber: 'TRCK',
  trackTotal: 'TRCK',
  discNumber: 'TPOS',
  discTotal: 'TPOS',
  movementNumber: 'MVIN',
  movementTotal: 'MVIN',
  replayGainTrackGainRatio: 'TXXX:REPLAYGAIN_TRACK_GAIN',
  replayGainTrackPeakRatio: 'TXXX:REPLAYGAIN_TRACK_PEAK'
};

describe('every common field has an observable write effect', () => {
  for (const key of Object.keys(completePatch) as (keyof ICommonTagsResult)[]) {
    for (const format of ['flac', 'mp3', 'wav'] as const) {
      it(`${format}: ${key}`, async () => {
        const input =
          format === 'flac'
            ? makeFlac()
            : format === 'wav'
              ? smallWave()
              : Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);
        const output = await updateBuffer(input, { [key]: completePatch[key] });
        const parsed = await parseBuffer(output, {
          mimeType: format === 'flac' ? 'audio/flac' : format === 'wav' ? 'audio/wav' : 'audio/mpeg'
        });
        if (format !== 'flac') {
          const expected = nativeOverrides[key] ?? COMMON_FIELDS[key].id3;
          const id = expected.startsWith('PRIV:') ? 'PRIV' : expected;
          expect(
            parsed.native['ID3v2.4']?.some(tag => tag.id === id),
            key
          ).toBe(true);
        } else {
          if (key === 'picture') {
            expect(parsed.common.picture).toHaveLength(1);
          } else {
            const field =
              key === 'rating'
                ? 'RATING:listener@example.com'
                : key === 'replayGainTrackGainRatio'
                  ? 'REPLAYGAIN_TRACK_GAIN'
                  : key === 'replayGainTrackPeakRatio'
                    ? 'REPLAYGAIN_TRACK_PEAK'
                    : COMMON_FIELDS[key].vorbis;
            expect(
              parsed.native.vorbis?.some(tag => tag.id.toUpperCase() === field.toUpperCase()),
              key
            ).toBe(true);
          }
        }
      });
    }
  }
});

function pcmWave(): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(8000, 4);
  fmt.writeUInt32LE(16000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const body = Buffer.concat([
    Buffer.from('WAVE'),
    riffChunk('fmt ', fmt),
    riffChunk('JUNK', Buffer.from('unknown'), 127),
    riffChunk('data', Buffer.alloc(2 * 1024 * 1024, 42))
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body, Buffer.from('outside-riff')]);
}
function rawPreservedRegions(data: Uint8Array, format: 'mp3' | 'flac' | 'wav'): Buffer[] {
  const buffer = Buffer.from(data);
  if (format === 'mp3') {
    const offset =
      buffer.subarray(0, 3).toString() === 'ID3' ? 10 + buffer.subarray(6, 10).reduce((n, b) => n * 128 + b, 0) : 0;
    return [buffer.subarray(offset)];
  }
  if (format === 'flac') {
    let offset = 4;
    const regions: Buffer[] = [];
    for (;;) {
      const type = buffer[offset]! & 127;
      const last = buffer[offset]! & 128;
      const length = buffer.readUIntBE(offset + 1, 3);
      if (![1, 4, 6].includes(type)) {
        regions.push(buffer.subarray(offset + 4, offset + 4 + length));
      }
      offset += 4 + length;
      if (last) {
        return [...regions, buffer.subarray(offset)];
      }
    }
  }
  const end = buffer.readUInt32LE(4) + 8;
  const regions: Buffer[] = [];
  for (let offset = 12; offset < end; ) {
    const length = buffer.readUInt32LE(offset + 4);
    const next = offset + 8 + length + (length % 2);
    if (
      buffer
        .subarray(offset, offset + 4)
        .toString()
        .toLowerCase() !== 'id3 '
    ) {
      regions.push(buffer.subarray(offset, next));
    }
    offset = next;
  }
  return [...regions, buffer.subarray(end)];
}

function preservedRegions(data: Uint8Array, format: 'mp3' | 'flac' | 'wav'): string[] {
  return rawPreservedRegions(data, format).map(
    region => `${region.length}:${createHash('sha256').update(region).digest('hex')}`
  );
}

describe('file integrity across full common-tag rewrites', () => {
  for (const format of ['mp3', 'flac', 'wav'] as const) {
    for (const atomic of [true, false]) {
      it(`${format}, atomic=${atomic}: retains all audio and unrelated structures on growth, shrink and failure`, async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'common-integrity-'));
        try {
          const file = path.join(dir, `audio.${format}`);
          const payload =
            format === 'mp3'
              ? Buffer.concat(
                  Array.from({ length: 6000 }, () => Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]))
                )
              : Buffer.alloc(2 * 1024 * 1024, 42);
          const original =
            format === 'wav' ? pcmWave() : format === 'flac' ? Buffer.from(makeFlac({ audio: payload })) : payload;
          await writeFile(file, original);
          const expected = preservedRegions(original, format);
          await updateFile(file, completePatch, { atomic, padding: 0 });
          expect(preservedRegions(await readFile(file), format)).toEqual(expected);
          const failedBefore = await readFile(file);
          await expect(updateFile(file, { trackNumber: -1 }, { atomic })).rejects.toThrow();
          expect((await readFile(file)).equals(failedBefore)).toBe(true);
          const clear = Object.fromEntries(Object.keys(completePatch).map(key => [key, null])) as TagPatch;
          await updateFile(file, clear, { atomic, padding: 0 });
          expect(preservedRegions(await readFile(file), format)).toEqual(expected);
          const empty = await parseBuffer(await readFile(file), {
            mimeType: `audio/${format === 'mp3' ? 'mpeg' : format === 'wav' ? 'wav' : 'flac'}`
          });
          expect(empty.common.trackNumber).toBeUndefined();
          expect(empty.common.discNumber).toBeUndefined();
          expect(empty.common.picture).toBeUndefined();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  }
});

it('preserves repeated disc subtitle in order', async () => {
  const discSubtitle = ['Part one', 'Part two'];
  const updated = await updateBuffer(makeFlac(), { discSubtitle });
  expect((await parseBuffer(updated)).common.discSubtitle).toEqual(discSubtitle);
});

describe('lyrics patch semantics', () => {
  const mp3 = () => Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);
  const nativeTags = (metadata: Awaited<ReturnType<typeof parseBuffer>>, id: string) =>
    metadata.native['ID3v2.4']?.filter(tag => tag.id === id) ?? [];

  it('writes plain strings as USLT of an unknown language and replaces synchronized lyrics', async () => {
    const synchronized = await updateBuffer(mp3(), {
      lyrics: {
        language: 'zho',
        descriptor: '原文',
        contentType: 1,
        timeStampFormat: 2,
        lines: [{ text: '第一行', timestamp: 1250 }]
      }
    });
    expect(nativeTags(await parseBuffer(synchronized, { mimeType: 'audio/mpeg' }), 'SYLT')).toHaveLength(1);

    const output = await updateBuffer(synchronized, { lyrics: 'Plain lyrics' });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(nativeTags(metadata, 'USLT')).toEqual([{ id: 'USLT', value: { descriptor: '', text: 'Plain lyrics' } }]);
    expect(nativeTags(metadata, 'SYLT')).toHaveLength(0);
  });

  it('retains explicit languages and descriptors for multiple USLT entries', async () => {
    const output = await updateBuffer(mp3(), {
      lyrics: [
        { language: 'zho', descriptor: '原文', text: '第一行' },
        { language: 'eng', descriptor: 'Translation', text: 'First line' }
      ]
    });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(nativeTags(metadata, 'USLT').map(tag => tag.value)).toEqual([
      { language: 'zho', descriptor: '原文', text: '第一行' },
      { language: 'eng', descriptor: 'Translation', text: 'First line' }
    ]);
  });

  it('writes a text entry and a synchronized entry as a frame each, and replaces each form independently', async () => {
    const combined = {
      language: 'zho',
      descriptor: '原文',
      text: '第一行',
      contentType: 1,
      timeStampFormat: 2,
      lines: [{ text: '第一行', timestamp: 1250 }]
    } as const;
    const { text, ...timed } = combined;
    const both = await updateBuffer(mp3(), { lyrics: [{ language: 'zho', descriptor: '原文', text }, timed] });
    const bothMetadata = await parseBuffer(both, { mimeType: 'audio/mpeg' });
    expect(nativeTags(bothMetadata, 'USLT')).toHaveLength(1);
    expect(nativeTags(bothMetadata, 'SYLT')).toHaveLength(1);

    const textOnly = await updateBuffer(both, { lyrics: 'Text only' });
    const textMetadata = await parseBuffer(textOnly, { mimeType: 'audio/mpeg' });
    expect(nativeTags(textMetadata, 'USLT')).toHaveLength(1);
    expect(nativeTags(textMetadata, 'SYLT')).toHaveLength(0);

    const syncOnly = await updateBuffer(both, {
      lyrics: {
        language: 'eng',
        contentType: 1,
        timeStampFormat: 2,
        lines: [{ text: 'Synchronized only', timestamp: 500 }]
      }
    });
    const syncMetadata = await parseBuffer(syncOnly, { mimeType: 'audio/mpeg' });
    expect(nativeTags(syncMetadata, 'USLT')).toHaveLength(0);
    expect(nativeTags(syncMetadata, 'SYLT')).toHaveLength(1);
  });

  it('defaults optional ID3 synchronized lyrics headers', async () => {
    const output = await updateBuffer(mp3(), {
      lyrics: { lines: [{ text: 'Words', timestamp: 1000 }] }
    });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(nativeTags(metadata, 'SYLT')[0]?.value).toMatchObject({ contentType: 1, timeStampFormat: 2 });
  });

  it('treats an empty string, empty array and null as removal', async () => {
    const populated = await updateBuffer(mp3(), {
      lyrics: ['eng', 'zho'].map(language => ({
        language,
        text: 'Words',
        contentType: 1,
        timeStampFormat: 2,
        lines: [{ text: 'Words', timestamp: 0 }]
      }))
    });
    for (const value of ['', [], null] as const) {
      const output = await updateBuffer(populated, { lyrics: value });
      const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
      expect(nativeTags(metadata, 'USLT')).toHaveLength(0);
      expect(nativeTags(metadata, 'SYLT')).toHaveLength(0);
    }
  });

  it('writes repeated FLAC LYRICS values with text only', async () => {
    const output = await updateBuffer(makeFlac(), {
      lyrics: [
        { language: 'zho', descriptor: '原文', text: '第一行' },
        { language: 'eng', descriptor: 'Translation', text: 'First line' }
      ]
    });
    const metadata = await parseBuffer(output, { mimeType: 'audio/flac' });
    expect(metadata.native.vorbis?.filter(tag => tag.id === 'LYRICS').map(tag => tag.value)).toEqual([
      '第一行',
      'First line'
    ]);
    expect(metadata.common.lyrics?.map(lyrics => lyrics.text)).toEqual(['第一行', 'First line']);
    expect(metadata.common.lyrics?.[0]?.language).toBeUndefined();
    expect(metadata.common.lyrics?.[0]?.descriptor).toBeUndefined();
  });

  it('keeps a stored FLAC LRC text, and writes milliseconds when a time changes', async () => {
    const input = makeFlac({ comments: [{ key: 'LYRICS', value: '[00:01.25]First' }] });
    const before = await parseBuffer(input, { mimeType: 'audio/flac' });
    expect(before.native.vorbis).toContainEqual({ id: 'LYRICS', value: '[00:01.25]First' });
    expect(before.common.lyrics?.[0]?.lines).toEqual([{ text: 'First', timestamp: 1250 }]);

    const commonRoundTrip = await updateBuffer(input, { lyrics: before.common.lyrics ?? null });
    expect((await parseBuffer(commonRoundTrip, { mimeType: 'audio/flac' })).native.vorbis).toContainEqual({
      id: 'LYRICS',
      value: '[00:01.25]First'
    });

    const [entry] = before.common.lyrics!;
    const edited = await updateBuffer(input, {
      lyrics: [{ ...entry, text: undefined, lines: [{ text: 'First', timestamp: 1300 }] }]
    });
    expect((await parseBuffer(edited, { mimeType: 'audio/flac' })).native.vorbis).toContainEqual({
      id: 'LYRICS',
      value: '[00:01.300]First'
    });

    const nativeRoundTrip = await updateBuffer(input, { native: { LYRICS: '[00:01.25]First' } });
    expect((await parseBuffer(nativeRoundTrip, { mimeType: 'audio/flac' })).native.vorbis).toContainEqual({
      id: 'LYRICS',
      value: '[00:01.25]First'
    });
  });

  it('treats an empty string, empty array and null as FLAC removal while allowing explicit empty text', async () => {
    const populated = await updateBuffer(makeFlac(), { lyrics: { language: 'zho', text: '第一行' } });
    for (const value of ['', [], null] as const) {
      const output = await updateBuffer(populated, { lyrics: value });
      const metadata = await parseBuffer(output, { mimeType: 'audio/flac' });
      expect((metadata.native.vorbis ?? []).some(tag => tag.id === 'LYRICS')).toBe(false);
    }
    const explicitEmpty = await updateBuffer(makeFlac(), { lyrics: { text: '' } });
    expect((await parseBuffer(explicitEmpty, { mimeType: 'audio/flac' })).native.vorbis).toContainEqual({
      id: 'LYRICS',
      value: ''
    });
  });
});

it('reads fractional Discogs rating as numbers', async () => {
  const updated = await updateBuffer(makeFlac(), { discogsRating: 4.75 });
  expect((await parseBuffer(updated)).common.discogsRating).toBe(4.75);
});

describe('structured common values', () => {
  it('retains synchronized ID3 lyrics including descriptors, language and timestamps', async () => {
    const lyrics: NonNullable<ICommonTagsResult['lyrics']> = [
      {
        language: 'eng',
        descriptor: 'Timing',
        contentType: 1,
        timeStampFormat: 2,
        lines: [
          { text: 'First', timestamp: 1250 },
          { text: 'Second', timestamp: 62345 }
        ]
      }
    ];
    const source = Uint8Array.from([255, 251, 144, 196, ...new Uint8Array(413)]);
    const output = await updateBuffer(source, { lyrics });
    const parsed = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(parsed.common.lyrics).toEqual(lyrics);
    expect(
      (await parseBuffer(await updateBuffer(output, { lyrics: null }), { mimeType: 'audio/mpeg' })).common.lyrics
    ).toBeUndefined();
  });
  it('writes timed Vorbis lyrics as millisecond LRC and rejects frame timestamps without changing the input', async () => {
    const lyrics: NonNullable<ICommonTagsResult['lyrics']> = [
      {
        contentType: 1,
        timeStampFormat: 2,
        lines: [
          { text: 'First', timestamp: 1250 },
          { text: 'Second', timestamp: 62345 }
        ]
      }
    ];
    const source = makeFlac();
    const output = await updateBuffer(source, { lyrics });
    const parsed = await parseBuffer(output, { mimeType: 'audio/flac' });
    expect(parsed.native.vorbis).toContainEqual({ id: 'LYRICS', value: '[00:01.250]First\n[01:02.345]Second' });
    await expect(updateBuffer(source, { lyrics: [{ ...lyrics[0]!, timeStampFormat: 1 }] })).rejects.toThrow(
      'millisecond'
    );
  });
  it.each([
    ['\n', 0],
    ['\r', 0],
    ['\r\n', 0],
    ['\n', 1],
    ['\r', 1],
    ['\r\n', 1]
  ] as const)('rejects embedded %j in LRC entry %i without changing the buffer', async (newline, index) => {
    const source = makeFlac();
    const original = Uint8Array.from(source);
    const lines = [
      { text: 'First', timestamp: 0 },
      { text: 'Later', timestamp: 1000 }
    ];
    lines[index]!.text += `${newline}[00:02.000]Injected`;
    const result = updateBuffer(source, { lyrics: { timeStampFormat: 2, lines } });
    await expect(result).rejects.toBeInstanceOf(InvalidPatchError);
    await expect(result).rejects.toThrow('Vorbis synchronized lyrics line text must not contain CR or LF');
    expect(source).toEqual(original);
  });
  describe('lyrics with a time for each word, as read from ID3v2 SYLT', () => {
    const lrc = '[00:01.000]<00:01.000>One <00:01.500>two\n[00:04.000]<00:04.200>Three <00:04.500>four';

    async function readWordLyrics(): Promise<ILyricsTag> {
      const mp3 = await updateBuffer(await readFile(path.join(samplePath, 'mp3', 'id3v2.4.mp3')), {
        lyrics: [{ ...lrcToLyrics(lrc)!, text: undefined }]
      });
      const { common, native } = await parseBuffer(mp3, { mimeType: 'audio/mpeg' });
      const lyrics = common.lyrics?.find(entry => entry.lines.length > 0);
      // ID3 SYLT holds the words, and the line which starts before its first word
      expect(native['ID3v2.4'].find(tag => tag.id === 'SYLT')?.value).toMatchObject({
        syncText: [
          { text: 'One ', timestamp: 1000 },
          { text: 'two', timestamp: 1500 },
          { text: '\n', timestamp: 4000 },
          { text: 'Three ', timestamp: 4200 },
          { text: 'four', timestamp: 4500 }
        ]
      });
      expect(lyrics?.lines).toStrictEqual(lrcToLyrics(lrc)?.lines);
      return lyrics!;
    }

    it.each(['flac/flac.flac', 'ogg/generated-opus.opus'])('are written as enhanced LRC to %s', async sample => {
      const output = await updateBuffer(await readFile(path.join(samplePath, sample)), {
        lyrics: [await readWordLyrics()]
      });
      const { common, native } = await parseBuffer(output);
      expect(native.vorbis).toContainEqual({ id: 'LYRICS', value: lrc });
      expect(common.lyrics?.[0].lines).toStrictEqual(lrcToLyrics(lrc)?.lines);
    });

    it.each(['mp4/alac.m4a', 'ape/monkeysaudio.ape', 'asf/issue_57.wma'])(
      'are written as lines of text to %s',
      async sample => {
        const output = await updateBuffer(await readFile(path.join(samplePath, sample)), {
          lyrics: [await readWordLyrics()]
        });
        const { common } = await parseBuffer(output);
        expect(common.lyrics?.map(entry => entry.text)).toStrictEqual(['One two\nThree four']);
      }
    );
  });
  it('normalizes aliases and retains partial number pairs', async () => {
    const output = await updateBuffer(makeFlac(), {
      year: 2026,
      trackTotal: 12,
      discTotal: 2,
      replayGainTrackGainRatio: 0.5,
      replayGainTrackPeakRatio: 0.75
    });
    const parsed = await parseBuffer(output, { mimeType: 'audio/flac' });
    expect(parsed.common.year).toBe(2026);
    expect(parsed.common.trackTotal).toBe(12);
    expect(parsed.common.discTotal).toBe(2);
    expect(parsed.common.replayGainTrackGain?.ratio).toBe(0.5);
    expect(parsed.common.replayGainTrackPeak?.ratio).toBe(0.75);
  });
  it('clears ReplayGain track tags through the ratio aliases', async () => {
    const source = await updateBuffer(makeFlac(), {
      replayGainTrackGainRatio: 0.5,
      replayGainTrackPeakRatio: 0.75
    });
    const output = await updateBuffer(source, {
      replayGainTrackGainRatio: null,
      replayGainTrackPeakRatio: null
    });
    const { common } = await parseBuffer(output, { mimeType: 'audio/flac' });
    expect(common.replayGainTrackGain).toBeUndefined();
    expect(common.replayGainTrackPeak).toBeUndefined();
  });

  it('ignores invalid native track totals', async () => {
    const output = await updateBuffer(makeFlac(), { native: { TRACKTOTAL: 'unknown' } });
    const { common } = await parseBuffer(output, { mimeType: 'audio/flac' });
    expect(common.trackTotal).toBeUndefined();
  });
});

function smallWave(): Buffer {
  const source = pcmWave();
  const dataOffset = source.indexOf(Buffer.from('data'));
  const body = Buffer.concat([source.subarray(8, dataOffset), riffChunk('data', Buffer.alloc(1600, 42))]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
