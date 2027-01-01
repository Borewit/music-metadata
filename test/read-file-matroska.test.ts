import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import { EbmlIterator, getElementPath, ParseAction } from '../lib/ebml/EbmlIterator.js';
import type { IElementType } from '../lib/ebml/types.js';
import * as mm from '../lib/index.js';
import { parseBuffer, parseFromTokenizer, TrackType } from '../lib/index.js';
import { matroskaDtd } from '../lib/matroska/MatroskaDtd.js';
import type { IDecodedAttachedFile, IDecodedTrackEntry } from '../lib/matroska/types.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { sampleFile, samplePath } from './helpers/util.js';

describe('Matroska formats', () => {
  const matroskaSamplePath = path.join(samplePath, 'matroska');

  function verifyTrackSolidGround(common: mm.ICommonTagsResult) {
    // Common mapped EBML tags
    expect(common.title, 'common.title').toBe('Solid Ground');
    expect(common.artist, 'common.artist').toBe('Poxfil');
    expect(common.artistSort, 'common.artistsort').toBe('Poxfil');
    expect(common.recordingDate, 'common.recordingDate').toBe('2008');
    expect(common.originalDate, 'common.originalDate').toBeUndefined();
    expect(common.labels, 'common.label').toStrictEqual(['blocSonic']);
    expect(common.mbReleaseId, 'common.musicbrainz_albumid').toBe('abf39f57-0b01-4b51-9c1e-b21e8ada5091');
    expect(common.mbArtistId, 'common.musicbrainz_artistid').toStrictEqual(['ee315b01-df5e-451e-8cd6-90a9f1faaf51']);
    expect(common.mbRecordingId, 'common.musicbrainz_recordingid').toBe('209dbf50-509d-4ac3-aec5-e96da99dfdd9');
    expect(common.trackNumber, 'common.track').toStrictEqual(2);
  }

  describe('Matroska audio (.mka)', () => {
    it('parse: "alac-in-matroska-short.mka"', async () => {
      const mkaPath = path.join(matroskaSamplePath, 'alac-in-matroska-short.mka');

      const { format } = await mm.parseFile(mkaPath, { duration: false });

      // format chunk information
      expect(format.container, 'format.container').toBe('EBML/matroska');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('alac');
      expect(format.duration!, 'format.duration').closeTo(196608 / 41000, 1 / 100000);
      expect(format.sampleRate, 'format.sampleRate').toBe(41000);
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);
    });

    async function parsePoxfile(options?: mm.IOptions) {
      const mkaPath = path.join(matroskaSamplePath, '02 - Poxfil - Solid Ground (5 sec).mka');

      const { format, common } = await mm.parseFile(mkaPath, options);

      // format chunk information
      expect(format.container, 'format.container').toBe('EBML/matroska');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('aac');
      expect(format.duration!, 'format.duration').closeTo(221184 / 44100, 1 / 100000);
      expect(format.sampleRate, 'format.sampleRate').toBe(44100);
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      verifyTrackSolidGround(common);
    }

    it('parse: "02 - Poxfil - Solid Ground (5 sec).mka"', () => {
      return parsePoxfile();
    });

    it('parse: "02 - Poxfil - Solid Ground (5 sec).mka" with `mkvUseIndex` flag', () => {
      return parsePoxfile({ mkvUseIndex: true });
    });
  });

  describe('WebM', () => {
    it('parse: "big-buck-bunny_trailer-short.vp8.webm"', async () => {
      const webmPath = path.join(matroskaSamplePath, 'big-buck-bunny_trailer-short.vp8.webm');

      const { format, common } = await mm.parseFile(webmPath, { duration: false });

      // format chunk information
      expect(format.container, 'format.container').toBe('EBML/webm');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('vorbis');
      expect(format.duration!, 'format.duration').closeTo(7.143, 1 / 100000);
      expect(format.sampleRate, 'format.sampleRate').toBe(44100);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(true);

      // common metadata
      expect(common.title, 'common.title').toBe('Big Buck Bunny');
      expect(common.picture, 'common.picture').toBeDefined();
      expect(common.picture[0].format, 'common.picture[0].format').toBe('image/jpeg');
      expect(common.picture[0].description, 'common.picture[0].description').toBe('Poster');
      expect(common.picture[0].name, 'common.picture[0].name').toBe('Big buck bunny poster.jpg');
    });

    it('parse: "02 - Poxfil - Solid Ground (5 sec).opus.webm"', async () => {
      const webmPath = path.join(matroskaSamplePath, '02 - Poxfil - Solid Ground (5 sec).opus.webm');

      const { format, common } = await mm.parseFile(webmPath, { duration: false });

      // format chunk information
      expect(format.container, 'format.container').toBe('EBML/webm');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.duration!, 'format.duration').closeTo(5.006509896, 1 / 100000);
      expect(format.sampleRate, 'format.sampleRate').toBe(44100);
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      expect(common.title, 'common.title').toBe('Solid Ground');
      expect(common.artist, 'common.artist').toBe('Poxfil');
      expect(common.trackNumber, 'common.track').toStrictEqual(2);
      expect(common.encodedBy, 'common.encodersettings').toBe('Max 0.8b');
      expect(common.encoderSettings, 'common.encodersettings').toBe('--bitrate 96 --vbr');
    });

    it('parses "My Baby Boy.webm"', async () => {
      const filePath = path.join(matroskaSamplePath, 'My Baby Boy.webm');

      const { format, common } = await mm.parseFile(filePath);
      expect(format.container, 'format.container').toBe('EBML/webm');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.hasAudio, 'format.hasAudio').toBe(true);
      expect(format.hasVideo, 'format.hasVideo').toBe(false);

      expect(common.title, 'common.title').toBe('My Baby Boy');
      expect(common.artist, 'common.artist').toBe('theAngelcy');
      expect(common.albumArtist, 'common.albumartist').toBe('theAngelcy');
      expect(common.trackNumber, 'common.track').toStrictEqual(2);
      expect(common.discNumber, 'common.disk').toStrictEqual(1);
      expect(common.genres, 'common.genre').toStrictEqual(['Folk']);
      expect(common.recordingDate, 'common.recordingDate').toBe('2014');
      expect(common.encodedBy, 'common.encodersettings').toBe('opusenc from opus-tools 0.2');
      expect(common.encoderSettings, 'common.encodersettings').toBe('--bitrate 96 --vbr');
    });

    it('shoud ignore trailing null characters', async () => {
      const webmPath = path.join(matroskaSamplePath, 'fixture-null.webm');
      const { format } = await mm.parseFile(webmPath, { duration: false });
      expect(format.container, 'format.container').toBe('EBML/webm');
    });
  });

  describe('skipPostHeaders', () => {
    async function parse(sample: string, options: mm.IOptions) {
      const tokenizer = fromBuffer(await readFile(path.join(matroskaSamplePath, sample)));
      const readAt = vi.spyOn(tokenizer, 'readAt');
      const metadata = await parseFromTokenizer(tokenizer, options);
      const reads = readAt.mock.calls.map(([, { position }]) => position);
      return { ...metadata, position: tokenizer.position, reads };
    }

    it('goes from the first Cluster to the tags behind the Clusters, which the SeekHead lists', async () => {
      // 2 MB, with the tags behind the Clusters
      const sample = 'matroska-test-w1-test5-short.mkv';
      const all = await parse(sample, {});
      const { format, common, position, reads } = await parse(sample, { skipPostHeaders: true });

      // The header of the first Cluster ends at 6233, the second Cluster is at 1037102, the tags are at 2064057
      const inClusters = (offset: number) => offset >= 6233 && offset < 2064057;
      expect(all.reads.filter(inClusters), 'reads in the Clusters without the option').toContain(1037102);
      expect(reads.filter(inClusters), 'reads in the Clusters').toStrictEqual([]);
      expect(position, 'position: the end of the file, behind the tags').toBe(2068227);
      expect(format.container, 'format.container').toBe('EBML/matroska');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('aac');
      expect(format.duration, 'format.duration').toBe(all.format.duration);
      expect(format.hasVideo, 'format.hasVideo').toBe(true);
      expect(format.trackInfo, 'format.trackInfo').toHaveLength(11);
      expect(common, 'common').toStrictEqual(all.common);
      expect(common.title, 'common.title').toBe('Elephant Dreams');
      expect(format, 'format').toStrictEqual(all.format);
    });

    it.each([
      'My Baby Boy.webm',
      '02 - Poxfil - Solid Ground (5 sec).mka',
      '02 - Poxfil - Solid Ground (5 sec).opus.webm'
    ])('reads the tags behind the Clusters of %s', async sample => {
      const all = await parse(sample, {});
      const { common } = await parse(sample, { skipPostHeaders: true });
      expect(all.common.title, 'common.title without the option').toBeDefined();
      expect(common, 'common').toStrictEqual(all.common);
    });

    it('stops at the first Cluster when the source does not support random access', async () => {
      const sample = 'matroska-test-w1-test5-short.mkv';
      const data = await readFile(path.join(matroskaSamplePath, sample));
      const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
      const { common, format } = await parseFromTokenizer(tokenizer, { skipPostHeaders: true });
      await tokenizer.close();
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('aac');
      expect(common.title, 'common.title: the tags behind the Clusters are skipped').toBeUndefined();
    });

    it('stops at the first Cluster when the SeekHead does not list what is behind the Clusters', async () => {
      // The cover art is behind the Clusters; the first SeekHead only lists a second one
      const sample = 'big-buck-bunny_trailer-short.vp8.webm';
      const all = await parse(sample, {});
      const { common, position } = await parse(sample, { skipPostHeaders: true });
      expect(position, 'position: the start of the first Cluster').toBe(8600);
      expect(common.title, 'common.title').toBe('Big Buck Bunny');
      expect(all.common.picture, 'common.picture without the option').toHaveLength(1);
      expect(common.picture, 'common.picture').toBeUndefined();
    });

    it('reads the tags in front of the Clusters', async () => {
      const { common, position } = await parse('ffmpeg-flat-tags.webm', { skipPostHeaders: true });
      expect(position, 'position').toBe(585);
      expect(common.title, 'common.title').toBe('Song');
      expect(common.artist, 'common.artist').toBe('Band');
    });

    it('reads the Clusters when these are needed for the duration', async () => {
      const sample = 'no-duration.webm';
      const withoutDuration = await parse(sample, { skipPostHeaders: true });
      expect(withoutDuration.position, 'position without `duration`').toBe(158);
      expect(withoutDuration.format.duration, 'format.duration without `duration`').toBeUndefined();

      const all = await parse(sample, { duration: true });
      const withDuration = await parse(sample, { skipPostHeaders: true, duration: true });
      expect(withDuration.position, 'position with `duration`').toBe(163658);
      expect(withDuration.format.duration, 'format.duration with `duration`').toBeDefined();
      expect(withDuration.format.duration, 'format.duration with `duration`').toBe(all.format.duration);
    });
  });

  // https://github.com/Borewit/music-metadata/issues/384
  describe('Multiple audio tracks', () => {
    async function parse(options?: mm.IOptions) {
      const mkvPath = path.join(matroskaSamplePath, 'matroska-test-w1-test5-short.mkv');

      const { format, common } = await mm.parseFile(mkvPath, options);

      expect(format.container, 'format.container').toStrictEqual('EBML/matroska');
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['matroska']);

      expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('aac');
      expect(format.duration!, 'format.duration').closeTo(3.417, 1 / 100000);
      expect(format.sampleRate, 'format.sampleRate').toBe(48000);
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);

      expect(common.title, 'common.title').toStrictEqual('Elephant Dreams');
      expect(common.album, 'common.album').toStrictEqual('Matroska Test Files - Wave 1');
    }

    it('parse: "matroska-test-w1-test5-short.mkv"', () => {
      return parse();
    });

    it('parse: "matroska-test-w1-test5-short.mkv `mkvUseIndex` flag', () => {
      return parse({ mkvUseIndex: true });
    });

    it('keeps the tags which target a track with that track', async () => {
      const mkvPath = path.join(matroskaSamplePath, 'matroska-test-w1-test5-short.mkv');
      const { format, native } = await mm.parseFile(mkvPath);
      const bitrate = (tags?: mm.ITag[]) => tags?.find(tag => tag.id === 'album:BPS')?.value;

      // Each of the 11 tracks holds the statistics the muxer wrote for it
      expect(
        format.trackInfo.map(track => bitrate(track.tags)),
        'bitrate tag of each track'
      ).toStrictEqual(['8008580', '191776', '0', '109', '116', '113', '99', '106', '25515', '94', '4']);
      expect(format.trackInfo[0].type, 'type of the first track').toBe(mm.TrackType.video);
      // Of those, only the tags of the selected audio track are tags of the file
      expect(
        native.matroska.filter(tag => tag.id === 'album:BPS'),
        'bitrate tags of the file'
      ).toStrictEqual([{ id: 'album:BPS', value: '191776' }]);
    });
  });

  describe('Track defaults and selection', () => {
    function element(id: string, ...data: Uint8Array[]): Uint8Array {
      const payload = Buffer.concat(data);
      const size = new Uint8Array(2);
      new DataView(size.buffer).setUint16(0, 0x4000 | payload.length);
      return Buffer.concat([Buffer.from(id, 'hex'), size, payload]);
    }

    function uint(id: string, value: number): Uint8Array {
      return element(id, Uint8Array.from([value]));
    }

    function float(id: string, value: number): Uint8Array {
      const data = new Uint8Array(8);
      new DataView(data.buffer).setFloat64(0, value);
      return element(id, data);
    }

    function text(id: string, value: string): Uint8Array {
      return element(id, new TextEncoder().encode(value));
    }

    function track(id: number, type: mm.TrackType, ...properties: Uint8Array[]): Uint8Array {
      return element(
        'ae',
        uint('d7', id),
        uint('83', type),
        text('86', type === mm.TrackType.audio ? 'A_AAC' : type === mm.TrackType.video ? 'V_VP9' : 'S_TEXT/UTF8'),
        ...properties
      );
    }

    async function parse(...tracks: Uint8Array[]): Promise<mm.IFormat> {
      const header = element('1a45dfa3', text('4282', 'matroska'));
      const segment = element('18538067', element('1654ae6b', ...tracks));
      return (await mm.parseBuffer(Buffer.concat([header, segment]), { mimeType: 'video/x-matroska' })).format;
    }

    function statistics(uid: Uint8Array, tags: Record<string, string>): Uint8Array {
      return element(
        '7373',
        element('63c0', element('63c5', uid)),
        ...Object.entries(tags).map(([name, value]) => element('67c8', text('45a3', name), text('4487', value)))
      );
    }

    async function parseMetadata(...children: Uint8Array[]): Promise<mm.IAudioMetadata> {
      const data = Buffer.concat([element('1a45dfa3', text('4282', 'matroska')), element('18538067', ...children)]);
      return mm.parseBuffer(data, { mimeType: 'video/x-matroska' });
    }

    async function parseElements(...children: Uint8Array[]): Promise<mm.IFormat> {
      return (await parseMetadata(...children)).format;
    }

    describe('Spherical Video V2 metadata', () => {
      async function parseVideo(...projection: Uint8Array[]) {
        const video = element('e0', uint('b0', 160), uint('53b8', 1), element('7670', ...projection));
        const { trackInfo } = await parse(track(1, mm.TrackType.video, video));
        expect(trackInfo[0].video).toMatchObject({ pixelWidth: 160, stereoMode: 1 });
        expect(trackInfo[0].video).not.toHaveProperty('projection');
        return trackInfo[0].video;
      }

      it('reads the pose and the bounds of an equirectangular projection', async () => {
        const bounds = Buffer.alloc(20);
        bounds.writeUInt32BE(0x40000000, 4);
        bounds.writeUInt32BE(0x80000000, 16);
        const video = await parseVideo(
          uint('7671', 1),
          element('7672', bounds),
          float('7673', 90),
          float('7674', -45.5),
          float('7675', 0.5)
        );
        expect(video).toMatchObject({
          projectionType: 'equirectangular',
          projectionPose: { yaw: 90, pitch: -45.5, roll: 0.5 },
          projectionBounds: { top: 0.25, bottom: 0, left: 0, right: 0.5 }
        });
      });

      it('applies the defaults of absent elements', async () => {
        const pose = { yaw: 0, pitch: 0, roll: 0 };
        expect(await parseVideo(uint('7671', 1))).toMatchObject({
          projectionType: 'equirectangular',
          projectionPose: pose,
          projectionBounds: { top: 0, bottom: 0, left: 0, right: 0 }
        });
        const rectangular = await parseVideo();
        expect(rectangular).toMatchObject({ projectionType: 'rectangular', projectionPose: pose });
        expect(rectangular).not.toHaveProperty('projectionBounds');
      });

      it('does not read the mesh into memory', async () => {
        const mesh = element('7672', Buffer.alloc(4096));
        const video = element('e0', uint('b0', 160), element('7670', mesh, uint('7671', 3), float('7673', 90)));
        const data = Buffer.concat([
          element('1a45dfa3', text('4282', 'matroska')),
          element('18538067', element('1654ae6b', track(1, mm.TrackType.video, video)))
        ]);
        const { tracks } = await mm.parseBuffer(data, 'video/x-matroska', { maxMemoryAllocation: 1024 });
        expect(tracks[0].video).toMatchObject({
          projectionType: 'mesh',
          projectionPose: { yaw: 90, pitch: 0, roll: 0 }
        });
      });

      it('reads cubemap and mesh, and ignores an unknown projection', async () => {
        const types = [];
        for (const type of [2, 3, 4]) {
          types.push((await parseVideo(uint('7671', type), element('7672', Buffer.alloc(12))))?.projectionType);
        }
        expect(types).toStrictEqual(['cubemap', 'mesh', undefined]);
      });
    });

    for (const docType of ['matroska', 'webm']) {
      it(`reads Spherical Video V1 XML only on the targeted video track (${docType})`, async () => {
        const xml = '<rdf:SphericalVideo>360°</rdf:SphericalVideo>';
        const tracks = element(
          '1654ae6b',
          track(1, mm.TrackType.video, uint('73c5', 11), element('e0', uint('b0', 160), uint('ba', 90))),
          track(2, mm.TrackType.video, uint('73c5', 22)),
          track(3, mm.TrackType.audio, uint('73c5', 33))
        );
        const tags = element(
          '1254c367',
          statistics(Uint8Array.of(11), { [docType === 'webm' ? 'spherical-video' : 'SPHERICAL-VIDEO']: xml }),
          statistics(Uint8Array.of(33), { 'SPHERICAL-VIDEO': xml }),
          statistics(Uint8Array.of(0), { 'SPHERICAL-VIDEO': 'untargeted' })
        );
        const header = element('1a45dfa3', text('4282', docType));
        const segment = element('18538067', ...(docType === 'webm' ? [tags, tracks] : [tracks, tags]));
        const { format } = await mm.parseBuffer(
          Buffer.concat([header, segment]),
          docType === 'webm' ? 'video/webm' : 'video/x-matroska'
        );
        expect(format.trackInfo.map(t => t.video?.sphericalXml)).toStrictEqual([xml, undefined, undefined]);
        expect(format.trackInfo[0].video.pixelWidth).toBe(160);
      });
    }

    for (const tagsFirst of [true, false]) {
      it(`matches per-track statistics by full UID (tags first=${tagsFirst})`, async () => {
        const uid = Buffer.from('fedcba9876543210', 'hex');
        const tracks = element(
          '1654ae6b',
          track(1, mm.TrackType.video, element('73c5', uid), element('e0', uint('b0', 160), uint('ba', 90))),
          track(2, mm.TrackType.audio, element('73c5', Uint8Array.from([2])), element('e1'))
        );
        const tags = element(
          '1254c367',
          statistics(uid, { DURATION: '00:00:02.000', BPS: '800000', NUMBER_OF_FRAMES: '50' }),
          statistics(Uint8Array.from([0, 2]), {
            DURATION: '00:00:01.500',
            NUMBER_OF_BYTES: '12000',
            NUMBER_OF_FRAMES: '20'
          })
        );
        const info = element('1549a966', float('4489', 3000));
        const format = await parseElements(info, ...(tagsFirst ? [tags, tracks] : [tracks, tags]));
        expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 800000 });
        expect(format.trackInfo[0].video.frameRate).toBe(25);
        expect(format.trackInfo[1]).toMatchObject({ duration: 1.5, bitrate: 64000 });
        expect(format.trackInfo[1].audio.numberOfSamples).toBeUndefined();
        expect(format.containerDuration).toBe(3);
        expect(format.overallBitrate).toBeTypeOf('number');
      });
    }

    for (const tagsFirst of [true, false]) {
      it(`gives the name, comment and description of a track from its tags (tags first=${tagsFirst})`, async () => {
        const tracks = element(
          '1654ae6b',
          track(1, mm.TrackType.video, uint('73c5', 1), text('536e', 'Main picture'), text('22b59c', 'und')),
          track(2, mm.TrackType.audio, uint('73c5', 2), text('22b59c', 'fre')),
          track(3, mm.TrackType.subtitle, uint('73c5', 3))
        );
        const tags = element(
          '1254c367',
          statistics(Uint8Array.of(1), { TITLE: 'Ignored title', COMMENT: 'First comment', LANGUAGE: 'nld' }),
          statistics(Uint8Array.of(1), { COMMENT: 'Second comment' }),
          statistics(Uint8Array.of(2), { title: 'Commentary', DESCRIPTION: 'By the director', LANGUAGE: 'nld' })
        );
        const format = await parseElements(...(tagsFirst ? [tags, tracks] : [tracks, tags]));
        const neutral = format.trackInfo.map(({ name, comment, description, language }) => ({
          name,
          comment,
          description,
          language
        }));
        expect(neutral).toStrictEqual([
          // The name of the track itself is kept; an undetermined language is replaced
          { name: 'Main picture', comment: 'First comment', description: undefined, language: 'nld' },
          { name: 'Commentary', comment: undefined, description: 'By the director', language: 'fre' },
          // Without a language, Matroska defines English
          { name: undefined, comment: undefined, description: undefined, language: 'eng' }
        ]);
      });
    }

    for (const tagsFirst of [true, false]) {
      it(`maps the tags of each track to the common metadata of that track (tags first=${tagsFirst})`, async () => {
        const levelTags = (uid: number, level: number, values: Record<string, string | Uint8Array>) =>
          element(
            '7373',
            element('63c0', uint('68ca', level), uint('63c5', uid)),
            ...Object.entries(values).map(([name, value]) =>
              element(
                '67c8',
                text('45a3', name),
                typeof value === 'string' ? text('4487', value) : element('4485', value)
              )
            )
          );
        const tracks = element(
          '1654ae6b',
          track(1, mm.TrackType.audio, uint('73c5', 1)),
          track(2, mm.TrackType.audio, uint('73c5', 2)),
          track(3, mm.TrackType.video, uint('73c5', 3)),
          track(4, mm.TrackType.subtitle, uint('73c5', 4))
        );
        const tags = element(
          '1254c367',
          levelTags(1, 30, { TITLE: 'Song', ARTIST: 'Singer', COMMENT: 'Remark', LANGUAGE: 'eng' }),
          levelTags(1, 50, { TITLE: 'Album', ARTIST: 'Band', LANGUAGE: 'fre', DESCRIPTION: 'About the track' }),
          // Without tags at the track level, the album level describes the track
          levelTags(2, 50, { TITLE: 'Commentary', ARTIST: 'Director', PART_NUMBER: '2', TOTAL_PARTS: '9' }),
          levelTags(3, 30, { DESCRIPTION: Uint8Array.of(1), TITLE: Uint8Array.of(2) }),
          levelTags(4, 30, { LANGUAGE: Uint8Array.of(1), TITLE: '' }),
          levelTags(4, 50, { LANGUAGE: 'nld', TITLE: 'Subtitles' }),
          // Also when the empty tag follows
          levelTags(4, 30, { LANGUAGE: '', TITLE: '' })
        );
        const metadata = await parseMetadata(...(tagsFirst ? [tags, tracks] : [tracks, tags]));
        expect(metadata.tracks.map(({ common }) => common)).toEqual([
          {
            title: 'Song',
            artist: 'Singer',
            comments: [{ text: 'Remark' }],
            language: 'eng',
            description: ['About the track']
          },
          { title: 'Commentary', artist: 'Director' },
          {},
          { language: 'nld', title: 'Subtitles' }
        ]);
        expect(metadata.tracks.map(({ native }) => native.matroska?.length)).toStrictEqual([8, 4, 2, 6]);
        expect(metadata.tracks[1].native.matroska[0]).toStrictEqual({ id: 'album:TITLE', value: 'Commentary' });
      });
    }

    describe('tags in front of the tracks', () => {
      const untargeted = (tags: Record<string, string>) => statistics(Uint8Array.of(0), tags);
      const audio = (id: number) => track(id, mm.TrackType.audio, uint('73c5', id));
      const allTags = element(
        '1254c367',
        statistics(Uint8Array.of(1), { TITLE: 'First', ALBUM: 'First album', COMMENT: 'First comment' }),
        statistics(Uint8Array.of(2), { TITLE: 'Second', ALBUM: 'Second album', COMMENT: 'Second comment' }),
        untargeted({ GENRE: 'Rock' })
      );

      it('gives the same tags of the file as with the tracks first', async () => {
        const tracks = element('1654ae6b', audio(1), audio(2));
        const tagsFirst = await parseMetadata(allTags, tracks);
        const tracksFirst = await parseMetadata(tracks, allTags);
        expect(tagsFirst.common).toEqual({
          title: 'First',
          album: 'First album',
          comments: [{ text: 'First comment' }],
          genres: ['Rock']
        });
        expect(tagsFirst.common).toEqual(tracksFirst.common);
        expect(tagsFirst.native).toStrictEqual(tracksFirst.native);
        expect(tagsFirst.tracks).toEqual(tracksFirst.tracks);
        expect(tagsFirst.tracks[1].common.title).toBe('Second');
      });

      it('keeps the order of the tags', async () => {
        const tags = element(
          '1254c367',
          untargeted({ TITLE: 'Before' }),
          statistics(Uint8Array.of(1), { TITLE: 'Track' }),
          untargeted({ TITLE: 'After' })
        );
        const { common, native } = await parseMetadata(tags, element('1654ae6b', audio(1)));
        expect(native.matroska.map(({ value }) => value)).toStrictEqual(['Before', 'Track', 'After']);
        expect(common.title).toBe('After');
      });

      it('does not take the tags of a video track as those of the file', async () => {
        const video = element('1654ae6b', track(1, mm.TrackType.video, uint('73c5', 1)));
        const { common, tracks } = await parseMetadata(allTags, video);
        expect(common).toEqual({ genres: ['Rock'] });
        expect(tracks[0].common.title).toBe('First');
      });

      it('takes all tags as those of the file without any track', async () => {
        const { common, native } = await parseMetadata(allTags);
        expect(common).toMatchObject({ title: 'Second', album: 'Second album', genres: ['Rock'] });
        expect(native.matroska).toHaveLength(7);
      });

      it('limits the number of tags held until the tracks are read', async () => {
        const tag = element('67c8', text('45a3', 'A'), text('4487', 'b'));
        const block = element('1254c367', element('7373', ...new Array<Uint8Array>(1000).fill(tag)));
        const blocks = new Array<Uint8Array>(101).fill(block);
        const targeted = element('1254c367', statistics(Uint8Array.of(1), { TITLE: 'First' }));
        const data = Buffer.concat([
          element('1a45dfa3', text('4282', 'matroska')),
          Buffer.from('1853806701ffffffffffffff', 'hex'), // Segment of unknown length
          targeted,
          ...blocks
        ]);
        await expect(mm.parseBuffer(data, { mimeType: 'video/x-matroska' })).rejects.toThrow(
          'Number of tags in front of the tracks exceeds limit 100000'
        );
      });
    });

    it('keeps a binary tag of the file as a native tag only', async () => {
      const binaryTag = (name: string) => element('67c8', text('45a3', name), element('4485', Uint8Array.of(1)));
      const { common, native } = await parseMetadata(
        element('1254c367', element('7373', binaryTag('TITLE'), binaryTag('ALBUM')))
      );
      expect(common).toEqual({});
      expect(native.matroska).toStrictEqual([
        { id: 'track:TITLE', value: Uint8Array.of(1) },
        { id: 'track:ALBUM', value: Uint8Array.of(1) }
      ]);
    });

    it('ignores invalid statistics and leaves absent track timing unknown', async () => {
      const format = await parseElements(
        element(
          '1654ae6b',
          track(1, mm.TrackType.video, uint('73c5', 1), element('e0')),
          track(2, mm.TrackType.audio, uint('73c5', 2), element('e1'))
        ),
        element(
          '1254c367',
          statistics(Uint8Array.from([1]), {
            DURATION: '00:99:01',
            BPS: '-1',
            NUMBER_OF_BYTES: '9007199254740992',
            NUMBER_OF_FRAMES: 'NaN'
          })
        )
      );
      for (const track of format.trackInfo) {
        expect(track.duration).toBeUndefined();
        expect(track.bitrate).toBeUndefined();
      }
      expect(format.overallBitrate).toBeUndefined();
    });

    describe('PCM bitrate', () => {
      it('separates uncompressed audio from the video in an FFmpeg Matroska file', async () => {
        const { format } = await mm.parseFile(sampleFile('matroska/pcm-s24le.mkv'));
        expect(format.bitrate).toBe(48_000 * 2 * 24);
        expect(format.trackInfo[1].bitrate).toBe(format.bitrate);
        expect(format.trackInfo[0].bitrate).toBeUndefined();
        expect(format.overallBitrate).toBeGreaterThan(48_000 * 2 * 24);
      });

      const pcm = (codec: string, depth: number, ...extra: Uint8Array[]) =>
        element(
          'ae',
          uint('d7', 1),
          uint('73c5', 1),
          uint('83', mm.TrackType.audio),
          text('86', codec),
          element('e1', float('b5', 44_100), uint('6264', depth)),
          ...extra
        );

      it.each([
        ['A_PCM/INT/BIG', 16],
        ['A_PCM/FLOAT/IEEE', 32]
      ] as const)('reads the bitrate of %s without a duration', async (codec, depth) => {
        const format = await parse(pcm(codec, depth));
        expect(format.bitrate).toBe(44_100 * depth);
      });

      it('uses the default sample rate and channel count when both are omitted', async () => {
        const format = await parse(
          element(
            'ae',
            uint('d7', 1),
            uint('83', mm.TrackType.audio),
            text('86', 'A_PCM/INT/LIT'),
            element('e1', uint('6264', 16))
          )
        );
        expect(format.bitrate).toBe(8000 * 1 * 16);
      });

      it('keeps the bitrate reported by the muxer', async () => {
        const format = await parseElements(
          element('1654ae6b', pcm('A_PCM/INT/LIT', 16)),
          element('1254c367', statistics(Uint8Array.of(1), { BPS: '705000' }))
        );
        expect(format.bitrate).toBe(705_000);
      });

      it('does not assume a stored sample size for compressed or non-byte-aligned PCM', async () => {
        const encodings = element('6d80', element('6240', element('5034', uint('4254', 0))));
        expect((await parse(pcm('A_PCM/INT/LIT', 16, encodings))).bitrate).toBeUndefined();
        expect((await parse(pcm('A_PCM/INT/LIT', 20))).bitrate).toBeUndefined();
      });
    });

    describe('bitrate without statistics', () => {
      const audio = (id: number) => track(id, mm.TrackType.audio, element('e1'));
      const info = element('1549a966', float('4489', 2000));
      const cluster = element('1f43b675', element('a3', new Uint8Array(997)));

      it('follows from the size of the clusters', async () => {
        const format = await parseElements(info, element('1654ae6b', audio(1)), cluster, cluster);
        // The payload of two clusters, in 2 seconds
        const bitrate = element('a3', new Uint8Array(997)).length * 8;
        expect(format.bitrate).toBe(bitrate);
        expect(format.trackInfo[0].bitrate).toBe(bitrate);
      });

      it('is unknown when the clusters hold several tracks', async () => {
        const format = await parseElements(info, element('1654ae6b', audio(1), audio(2)), cluster);
        expect(format.bitrate).toBeUndefined();
        expect(format.trackInfo[0].bitrate).toBeUndefined();
      });

      it('is unknown when a track is ignored', async () => {
        const incomplete = element('ae', uint('d7', 2), uint('83', mm.TrackType.video));
        const format = await parseElements(info, element('1654ae6b', audio(1), incomplete), cluster);
        expect(format.trackInfo).toHaveLength(1);
        expect(format.bitrate).toBeUndefined();
      });

      it('is unknown when the file ends between two clusters', async () => {
        const segment = element('18538067', info, element('1654ae6b', audio(1)), cluster, cluster);
        const data = Buffer.concat([element('1a45dfa3', text('4282', 'matroska')), segment]);
        const { format } = await mm.parseBuffer(data.subarray(0, -cluster.length), 'video/x-matroska');
        expect(format.duration).toBe(2);
        expect(format.bitrate).toBeUndefined();
      });

      it('replaces a bitrate of zero from the statistics', async () => {
        const uid = Uint8Array.from([1]);
        const format = await parseElements(
          info,
          element('1654ae6b', track(1, mm.TrackType.audio, element('73c5', uid), element('e1'))),
          element('1254c367', statistics(uid, { DURATION: '00:00:02.000', NUMBER_OF_BYTES: '0' })),
          cluster
        );
        expect(format.bitrate!).toBeGreaterThan(0);
        expect(format.trackInfo[0].bitrate).toBe(format.bitrate);
      });

      it('is unknown when a cluster is cut off', async () => {
        const format = await parseElements(info, element('1654ae6b', audio(1)), cluster.subarray(0, -10));
        expect(format.bitrate).toBeUndefined();
      });
    });

    it('ignores statistics targeting all tracks or an unknown track UID', async () => {
      const format = await parseElements(
        element('1654ae6b', track(1, mm.TrackType.video, uint('73c5', 1), element('e0'))),
        element(
          '1254c367',
          statistics(Uint8Array.from([0, 0]), { DURATION: '00:00:02.000', BPS: '800000' }),
          statistics(Uint8Array.from([2]), { DURATION: '00:00:03.000', BPS: '900000' })
        )
      );
      expect(format.trackInfo).toHaveLength(1);
      expect(format.trackInfo[0].duration).toBeUndefined();
      expect(format.trackInfo[0].bitrate).toBeUndefined();
      expect(format.containerDuration).toBeUndefined();
      expect(format.overallBitrate).toBeUndefined();
    });

    it('merges separate statistics tags for the same UID without overriding default frame rate', async () => {
      const uid = Uint8Array.from([1]);
      const duration = new Uint8Array(4);
      new DataView(duration.buffer).setUint32(0, 40000000);
      const format = await parseElements(
        element(
          '1654ae6b',
          track(1, mm.TrackType.video, element('73c5', uid), element('23e383', duration), element('e0'))
        ),
        element(
          '1254c367',
          statistics(uid, { duration: '00:00:02.000' }),
          statistics(uid, { number_of_bytes: '200000', number_of_frames: '60' })
        )
      );
      expect(format.trackInfo[0]).toMatchObject({ duration: 2, bitrate: 800000 });
      expect(format.trackInfo[0].video.frameRate).toBe(25);
      expect(format.containerDuration).toBe(2);
    });

    it('applies audio defaults when optional elements are absent', async () => {
      const format = await parse(track(1, mm.TrackType.audio, element('e1')));
      expect(format.trackInfo).toHaveLength(1);
      expect(format.trackInfo[0]).toMatchObject({
        id: 1,
        type: mm.TrackType.audio,
        language: 'eng',
        flagEnabled: true,
        flagDefault: true,
        flagLacing: true,
        flagForced: false
      });
      expect(format.trackInfo[0].audio).toStrictEqual({ samplingFrequency: 8000, channels: 1 });
      expect(format.sampleRate).toBe(8000);
      expect(format.numberOfChannels).toBe(1);
    });

    it('prefers IETF language tags and retains forced subtitle flags', async () => {
      const format = await parse(
        track(3, mm.TrackType.subtitle, text('22b59c', 'eng'), text('22b59d', 'en-GB'), uint('55aa', 1), uint('88', 0))
      );
      expect(format.trackInfo[0]).toMatchObject({
        type: mm.TrackType.subtitle,
        language: 'en-GB',
        flagForced: true,
        flagDefault: false
      });
      expect(format.trackInfo[0].audio).toBeUndefined();
      expect(format.hasAudio).toBe(false);
    });

    it('prefers enabled default audio over a lower-numbered non-default track', async () => {
      const format = await parse(
        track(
          5,
          mm.TrackType.audio,
          element('e1', float('b5', 22050), float('78b5', 48000), uint('9f', 3), uint('6264', 24))
        ),
        track(1, mm.TrackType.audio, uint('88', 0), element('e1', uint('9f', 2))),
        track(2, mm.TrackType.audio, uint('b9', 0), element('e1', uint('9f', 6)))
      );
      expect(format.trackInfo).toHaveLength(3);
      expect(format.sampleRate).toBe(48000);
      expect(format.numberOfChannels).toBe(3);
      expect(format.bitsPerSample).toBe(24);
      expect(format.trackInfo[0].audio).toStrictEqual({
        samplingFrequency: 22050,
        outputSamplingFrequency: 48000,
        channels: 3,
        bitDepth: 24
      });
      expect(format.trackInfo[1].flagDefault).toBe(false);
      expect(format.trackInfo[2].flagEnabled).toBe(false);
    });
  });

  // https://www.matroska.org/technical/streaming.html
  // https://github.com/Borewit/music-metadata/issues/765
  describe('Parse Matroska Stream', () => {
    const mkvPath = path.join(matroskaSamplePath, 'stream.weba');

    it('parses a stream', async () => {
      const { format } = await mm.parseFile(mkvPath);
      expect(format.container, 'format.container').toBe('EBML/webm');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(1);
    });

    it('parses a stream with the `mkvUseIndex` flag', async () => {
      const { format } = await mm.parseFile(mkvPath, { mkvUseIndex: true });
      expect(format.container, 'format.container').toBe('EBML/webm');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.numberOfChannels, 'format.numberOfChannels').toBe(1);
    });
  });

  describe('Corrupt Matroska file', () => {
    const mkvPath = path.join(matroskaSamplePath, 'corrupt.mkv');

    // Ensure similar issue (CVE-2022-36313) as found in file-type, does not occur here
    // https://nvd.nist.gov/vuln/detail/CVE-2022-36313
    it('rejects the CVE-2022-36313 sample', async () => {
      await expect(mm.parseFile(mkvPath)).rejects.toThrowError(mm.UnexpectedFileContentError);
    });
  });

  // https://github.com/Borewit/music-metadata/issues/1463
  describe('physical EOF while skipping a final cluster', () => {
    const filePath = path.join(matroskaSamplePath, 'no-duration.webm');
    for (const mkvUseIndex of [false, true]) {
      for (const parser of Parsers) {
        it(`recovers duration consistently across inputs (${parser.description}, index=${mkvUseIndex})`, async () => {
          const expected = await mm.parseFile(filePath, { mkvUseIndex, duration: true });
          const actual = await parser.parse(filePath, 'audio/webm', {
            mkvUseIndex,
            duration: true
          });
          expect(actual.format.container).toBe(expected.format.container);
          expect(actual.format.trackInfo).toStrictEqual(expected.format.trackInfo);
          expect(actual.common).toStrictEqual(expected.common);
          expect(actual.format.duration).toBeTypeOf('number');
          expect(actual.format.duration).closeTo(25.5, 0.1);
        });
      }
    }
    it('propagates non-EOF errors while skipping', async () => {
      const data = await readFile(filePath);
      const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
      const failure = new Error('skip failed');
      tokenizer.ignore = async () => {
        throw failure;
      };
      try {
        await expect(mm.parseFromTokenizer(tokenizer)).rejects.toThrowError('skip failed');
      } finally {
        await tokenizer.close();
      }
    });
    it('accepts a short skip from a caller-owned tokenizer', async () => {
      const data = await readFile(filePath);
      const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
      const ignore = tokenizer.ignore.bind(tokenizer);
      tokenizer.ignore = async length => {
        const position = tokenizer.position;
        try {
          return await ignore(length);
        } catch (error) {
          if (error instanceof EndOfStreamError) {
            return tokenizer.position - position;
          }
          throw error;
        }
      };
      const close = tokenizer.close.bind(tokenizer);
      tokenizer.close = async () => expect.fail('parser must not close caller-owned input');
      try {
        const result = await mm.parseFromTokenizer(tokenizer);
        expect(result.format.container).toBe('EBML/webm');
        expect(result.format.duration).toBeUndefined();
      } finally {
        await close();
      }
    });
  });

  it('handles a Matroska file without duration', async () => {
    const filePath = path.join(matroskaSamplePath, 'no-duration.webm');
    const { format } = await mm.parseFile(filePath);
    expect(format.container, 'format.container').toBe('EBML/webm');
    expect(format.duration, 'format.duration').toBeUndefined();
  });

  describe('Indexed streams', () => {
    function element(id: string, ...parts: Uint8Array[]): Buffer {
      const payload = Buffer.concat(parts);
      const size = Buffer.alloc(2);
      size.writeUInt16BE(0x4000 | payload.length);
      return Buffer.concat([Buffer.from(id, 'hex'), size, payload]);
    }

    function tags(name: string, value: string): Buffer {
      return element(
        '1254c367',
        element('7373', element('67c8', element('45a3', Buffer.from(name)), element('4487', Buffer.from(value))))
      );
    }

    function indexedSample(withIndex = true, withPrefix = false) {
      const header = element('1a45dfa3', element('4282', Buffer.from('matroska')));
      const clusterPayload = new Uint8Array([1, 2, 3]);
      const cluster = element('1f43b675', clusterPayload);
      const unindexedTags = tags('TITLE', 'Unindexed title');
      const indexedTags = tags('ARTIST', 'Indexed artist');
      const seekHead = (position: number): Buffer => {
        const offset = Buffer.alloc(2);
        offset.writeUInt16BE(position);
        return element(
          '114d9b74',
          element('4dbb', element('53ab', Buffer.from('1254c367', 'hex')), element('53ac', offset))
        );
      };
      // SeekPosition is relative to the segment payload; a fixed-width value keeps the head size stable.
      const prefix = withPrefix ? element('ec', new Uint8Array(17)) : new Uint8Array();
      const seek = withIndex
        ? seekHead(prefix.length + seekHead(0).length + cluster.length + unindexedTags.length)
        : new Uint8Array();
      const data = Buffer.concat([header, element('18538067', prefix, seek, cluster, unindexedTags, indexedTags)]);
      const skipEnd = data.length - indexedTags.length;
      return { data, skipStart: skipEnd - unindexedTags.length - clusterPayload.length, skipEnd };
    }

    async function streamSample(withIndex = true, withPrefix = false) {
      const sample = indexedSample(withIndex, withPrefix);
      const tokenizer = await fromStream(Readable.from([sample.data], { objectMode: false }), {
        fileInfo: { mimeType: 'video/x-matroska' }
      });
      return { ...sample, tokenizer };
    }

    it('goes to the nearest indexed element when the Seek entries are not in file order', async () => {
      const header = element('1a45dfa3', element('4282', Buffer.from('matroska')));
      const cluster = element('1f43b675', new Uint8Array([1, 2, 3]));
      const tracks = element(
        '1654ae6b',
        element(
          'ae',
          element('d7', new Uint8Array([1])),
          element('83', new Uint8Array([1])),
          element('86', Buffer.from('V_VP8'))
        )
      );
      const cues = element('1c53bb6b');
      const seek = (id: string, position: number): Buffer => {
        const offset = Buffer.alloc(2);
        offset.writeUInt16BE(position);
        return element('4dbb', element('53ab', Buffer.from(id, 'hex')), element('53ac', offset));
      };
      // Cues is listed before Tracks, although Tracks comes first in the file; an entry without a position is ignored.
      const seekHead = (tracksAt: number, cuesAt: number) =>
        element(
          '114d9b74',
          element('4dbb', element('53ab', Buffer.from('1549a966', 'hex'))),
          seek('1c53bb6b', cuesAt),
          seek('1654ae6b', tracksAt)
        );
      const tracksAt = seekHead(0, 0).length + cluster.length;
      const segment = element('18538067', seekHead(tracksAt, tracksAt + tracks.length), cluster, tracks, cues);
      const { format } = await parseFromTokenizer(fromBuffer(Buffer.concat([header, segment])), { mkvUseIndex: true });
      expect(format.hasVideo, 'format.hasVideo').toBe(true);
    });

    it('combines the entries of two SeekHead elements', async () => {
      const header = element('1a45dfa3', element('4282', Buffer.from('matroska')));
      const cluster = element('1f43b675', new Uint8Array([1, 2, 3]));
      const tracks = element(
        '1654ae6b',
        element(
          'ae',
          element('d7', new Uint8Array([1])),
          element('83', new Uint8Array([1])),
          element('86', Buffer.from('V_VP8'))
        )
      );
      const seekHead = (...entries: [id: string, position: number][]): Buffer =>
        element(
          '114d9b74',
          ...entries.map(([id, position]) => {
            const offset = Buffer.alloc(2);
            offset.writeUInt16BE(position);
            return element('4dbb', element('53ab', Buffer.from(id, 'hex')), element('53ac', offset));
          })
        );
      // RFC 9559, section 6.3: the first SeekHead refers to the second one, which only lists Clusters.
      const first = (secondAt: number, tracksAt: number) => seekHead(['114d9b74', secondAt], ['1654ae6b', tracksAt]);
      const second = (clusterAt: number) => seekHead(['1f43b675', clusterAt]);
      const secondAt = first(0, 0).length;
      const tracksAt = secondAt + second(0).length + cluster.length;
      const segment = element(
        '18538067',
        first(secondAt, tracksAt),
        second(tracksAt + tracks.length),
        cluster,
        tracks,
        cluster
      );
      const { format } = await parseFromTokenizer(fromBuffer(Buffer.concat([header, segment])), { mkvUseIndex: true });
      expect(format.hasVideo, 'format.hasVideo').toBe(true);
    });

    it('ignores SeekHead elements beyond the maximum of two', async () => {
      const header = element('1a45dfa3', element('4282', Buffer.from('matroska')));
      const empty = element('114d9b74');
      const cluster = element('1f43b675', new Uint8Array([1, 2, 3]));
      const unindexedTags = tags('TITLE', 'Unindexed title');
      const seekHead = (tagsAt: number): Buffer => {
        const offset = Buffer.alloc(2);
        offset.writeUInt16BE(tagsAt);
        return element(
          '114d9b74',
          element('4dbb', element('53ab', Buffer.from('1254c367', 'hex')), element('53ac', offset))
        );
      };
      // Using the third SeekHead would skip the unindexed tags.
      const third = seekHead(2 * empty.length + seekHead(0).length + cluster.length + unindexedTags.length);
      const segment = element(
        '18538067',
        empty,
        empty,
        third,
        cluster,
        unindexedTags,
        tags('ARTIST', 'Indexed artist')
      );
      const { common } = await parseFromTokenizer(fromBuffer(Buffer.concat([header, segment])), { mkvUseIndex: true });
      expect(common.title).toBe('Unindexed title');
      expect(common.artist).toBe('Indexed artist');
    });

    it('resolves index positions relative to the Segment when SeekHead is not its first child', async () => {
      const { tokenizer } = await streamSample(true, true);
      try {
        const { common } = await parseFromTokenizer(tokenizer, { mkvUseIndex: true });
        expect(common.artist).toBe('Indexed artist');
        expect(common.title).toBeUndefined();
      } finally {
        await tokenizer.close();
      }
    });

    it('waits for a delayed indexed skip before reading the next header', async () => {
      const { tokenizer, skipStart, skipEnd } = await streamSample();
      const ignore = tokenizer.ignore.bind(tokenizer);
      const peekNumber = tokenizer.peekNumber.bind(tokenizer);
      let skipStarted = false;
      let skipFinished = false;
      tokenizer.ignore = async length => {
        if (tokenizer.position === skipStart && length === skipEnd - skipStart) {
          skipStarted = true;
          await nextTurn();
          const ignored = await ignore(length);
          skipFinished = true;
          return ignored;
        }
        return ignore(length);
      };
      tokenizer.peekNumber = token => {
        expect(skipStarted && !skipFinished, 'must finish the indexed skip before reading another header').toBe(false);
        return peekNumber(token);
      };
      try {
        const { common } = await parseFromTokenizer(tokenizer, { mkvUseIndex: true });
        expect(skipFinished, 'must exercise the indexed skip').toBe(true);
        expect(common.artist).toBe('Indexed artist');
        expect(common.title, 'unindexed metadata remains skipped').toBeUndefined();
      } finally {
        await tokenizer.close();
      }
    });

    for (const error of [new Error('Indexed skip failed'), new EndOfStreamError()]) {
      it(`propagates indexed skip rejection (${error.name})`, async () => {
        const { tokenizer, skipStart, skipEnd } = await streamSample();
        const ignore = tokenizer.ignore.bind(tokenizer);
        let skipAttempted = false;
        tokenizer.ignore = async length => {
          if (tokenizer.position === skipStart && length === skipEnd - skipStart) {
            skipAttempted = true;
            await nextTurn();
            throw error;
          }
          return ignore(length);
        };
        try {
          await expect(parseFromTokenizer(tokenizer, { mkvUseIndex: true })).rejects.toThrowError(error);
          expect(skipAttempted, 'must exercise the indexed skip').toBe(true);
        } finally {
          await tokenizer.close();
        }
      });
    }

    for (const [withIndex, mkvUseIndex] of [
      [true, false],
      [false, true]
    ]) {
      it(`preserves unindexed metadata with SeekHead=${withIndex}, mkvUseIndex=${mkvUseIndex}`, async () => {
        const { tokenizer } = await streamSample(withIndex);
        try {
          const { common } = await parseFromTokenizer(tokenizer, { mkvUseIndex });
          expect(common.artist).toBe('Indexed artist');
          expect(common.title).toBe('Unindexed title');
        } finally {
          await tokenizer.close();
        }
      });
    }
  });

  describe('Schema and selective collection', () => {
    function element(id: string, ...parts: Uint8Array[]): Buffer {
      const payload = Buffer.concat(parts);
      const size = Buffer.alloc(3);
      size.writeUIntBE(0x200000 | payload.length, 0, 3);
      return Buffer.concat([Buffer.from(id, 'hex'), size, payload]);
    }

    function text(id: string, value: string): Buffer {
      return element(id, Buffer.from(value));
    }

    function uint(id: string, value: number): Buffer {
      return element(id, Uint8Array.of(value));
    }

    function document(...parts: Uint8Array[]): Buffer {
      return Buffer.concat([element('1a45dfa3', text('4282', 'matroska')), element('18538067', ...parts)]);
    }

    function freezeSchema(schema: IElementType): void {
      for (const child of Object.values(schema.container ?? {})) {
        freezeSchema(child);
      }
      if (schema.container) {
        Object.freeze(schema.container);
      }
      Object.freeze(schema);
    }

    // These checks fail compilation if the literal schema widens or decoded fields become required.
    const absentTrack: IDecodedTrackEntry = {};
    const absentFile: IDecodedAttachedFile = {};
    const typedTrack: IDecodedTrackEntry = { codecDecodeAll: true, trackOverlay: [1, 2] };
    const typedFile: IDecodedAttachedFile = { uid: Uint8Array.of(1) };
    // @ts-expect-error CodecDecodeAll is a flag, not a string.
    const wrongTrack: IDecodedTrackEntry = { codecDecodeAll: 'true' };
    // @ts-expect-error FileUID is preserved as bytes, not a lossy number or string.
    const wrongFile: IDecodedAttachedFile = { uid: '1' };
    void [absentTrack, absentFile, typedTrack, typedFile, wrongTrack, wrongFile];

    describe('Literal schema', () => {
      it('decodes flags, repeated scalar values, byte UIDs and distinct encoding children', async () => {
        const data = document(
          element(
            '1654ae6b',
            element(
              'ae',
              uint('aa', 1),
              uint('6df8', 5),
              uint('6fab', 3),
              uint('6fab', 4),
              text('3b4040', 'first'),
              text('3b4040', 'second'),
              element(
                '6d80',
                element('6240', uint('5032', 3), element('5034', uint('4254', 2)), element('5035', uint('47e5', 1)))
              )
            )
          ),
          element('1941a469', element('61a7', element('46ae', Buffer.from('fedcba9876543210', 'hex'))))
        );
        const tree = await new EbmlIterator(fromBuffer(data)).iterate(matroskaDtd, data.length, {
          startNext: () => ParseAction.ReadNext,
          onElement: async event => {
            if (event.id === 0xaa) {
              const value: boolean = event.value;
              expect(value).toBe(true);
            }
          }
        });
        const entry = tree.segment.tracks.entries[0];
        expect(entry.codecDecodeAll).toBe(true);
        expect(entry.maxCache).toBe(5);
        expect(entry.trackOverlay).toStrictEqual([3, 4]);
        expect(entry.codecInfoUrl).toStrictEqual(['first', 'second']);
        expect(entry.contentEncodings.contentEncoding).toStrictEqual([
          { scope: 3, contentCompression: { contentCompAlgo: 2 }, contentEncryption: { contentSigAlgo: 1 } }
        ]);
        expect(Buffer.from(tree.segment.attachments.attachedFiles[0].uid)).toStrictEqual(
          Buffer.from('fedcba9876543210', 'hex')
        );
      });

      it('decodes chapter display siblings, cue cardinality and signed DateUTC', async () => {
        const data = document(
          element('1549a966', element('4461', Uint8Array.of(0xff))),
          element(
            '1043a770',
            element(
              '45b9',
              element(
                'b6',
                uint('92', 2),
                uint('4598', 1),
                element('8f', uint('89', 3), uint('89', 4)),
                element('80', text('85', 'First'), text('437c', 'eng'), text('437c', 'nld')),
                element('80', text('85', 'Second'))
              )
            )
          ),
          element(
            '1c53bb6b',
            element('bb', uint('b3', 5), element('b7', uint('f7', 1)), element('b7', uint('f7', 2))),
            element('bb', uint('b3', 6))
          )
        );
        const tree = await new EbmlIterator(fromBuffer(data)).iterate(matroskaDtd, data.length, {
          startNext: () => ParseAction.ReadNext
        });
        expect(tree.segment.info.dateUTC).toBe(-1);
        const chapter = tree.segment.chapters.editionEntry[0].chapterAtom[0];
        expect(chapter.timeEnd).toBe(2);
        expect(chapter.enabled).toBe(true);
        expect(chapter.display).toStrictEqual([{ string: 'First', language: ['eng', 'nld'] }, { string: 'Second' }]);
        expect(chapter.track.trackUID).toHaveLength(2);
        expect(tree.segment.cues.cuePoint).toStrictEqual([
          { cueTime: 5, positions: [{ track: 1 }, { track: 2 }] },
          { cueTime: 6 }
        ]);
      });

      it('allows concurrent and repeated parses of a deeply frozen shared schema', async () => {
        freezeSchema(matroskaDtd);
        const before = JSON.stringify(matroskaDtd);
        const data = document(element('1549a966', text('7ba9', 'Title without duration')));
        const parse = async () => {
          const paths: string[] = [];
          const tree = await new EbmlIterator(fromBuffer(data)).iterate(matroskaDtd, data.length, {
            startNext: context => {
              paths.push(getElementPath(context));
              return ParseAction.ReadNext;
            }
          });
          expect(tree.segment.info.title).toBe('Title without duration');
          expect(paths).toContain('segment/info/title');
        };
        await Promise.all([parse(), parse()]);
        await parse();
        expect(JSON.stringify(matroskaDtd)).toBe(before);
        const metadata = await parseBuffer(data, { mimeType: 'video/x-matroska' });
        expect(metadata.common.title).toBe('Title without duration');
      });

      it('ignores incomplete domain objects and accepts empty containers', async () => {
        const data = document(
          element('1654ae6b', element('ae'), element('ae', uint('d7', 1), text('86', 'A_AAC'))),
          element('1254c367'),
          element('1941a469', element('61a7'))
        );
        const { format, common, quality } = await parseBuffer(data, { mimeType: 'video/x-matroska' });
        expect(format.trackInfo).toHaveLength(0);
        expect(common.picture).toBeUndefined();
        expect(quality.warnings).toHaveLength(2);
      });
    });

    function attachment(mimeFirst: boolean, mimeType = 'image/png', payload = Uint8Array.of(1, 2, 3)): Buffer {
      const mime = text('4660', mimeType);
      const data = element('465c', payload);
      return element(
        '61a7',
        text('466e', 'cover.png'),
        uint('46ae', 1),
        ...(mimeFirst ? [mime, data] : [data, mime]),
        text('467e', 'Cover')
      );
    }

    function titleTag(title: string): Buffer {
      return element('1254c367', element('7373', element('67c8', text('45a3', 'TITLE'), text('4487', title))));
    }

    describe('Selective collection', () => {
      it('emits one attachment at a time without retaining attachments or the document tree', async () => {
        const data = document(element('1941a469', attachment(true), attachment(false)));
        let files = 0;
        const tree = await new EbmlIterator(fromBuffer(data)).iterate(matroskaDtd, data.length, {
          startNext: () => ParseAction.ReadNext,
          collect: element => element.id === 0x61a7,
          onElement: async event => {
            if (event.id === 0x61a7) {
              files++;
              expect(event.value.name).toBe('cover.png');
              expect(event.value.data).toStrictEqual(Uint8Array.of(1, 2, 3));
            } else if (event.id === 0x1941a469 || event.id === 0x18538067) {
              expect(event.value, 'ancestors must not retain completed subtrees').toStrictEqual({});
            }
          }
        });
        expect(files).toBe(2);
        expect(tree).toStrictEqual({});
      });

      for (const stream of [false, true]) {
        for (const mimeFirst of [false, true]) {
          it(`preserves pictures, tags and tracks (stream=${stream}, MIME first=${mimeFirst})`, async () => {
            const payload = Uint8Array.of(1, 2, 3);
            const data = document(
              element('1941a469', attachment(mimeFirst, 'image/png', payload)),
              titleTag('After attachments'),
              element('1654ae6b', element('ae', uint('d7', 1), uint('83', 2), text('86', 'A_AAC')))
            );
            const tokenizer = stream
              ? await fromStream(Readable.from([data], { objectMode: false }))
              : fromBuffer(data);
            tokenizer.fileInfo.mimeType = 'video/x-matroska';
            try {
              const { common, format } = await parseFromTokenizer(tokenizer);
              expect(common.title).toBe('After attachments');
              expect(format.audioCodec?.name).toBe('aac');
              expect(common.picture).toHaveLength(1);
              expect(common.picture[0]).toMatchObject({
                name: 'cover.png',
                format: 'image/png',
                description: 'Cover'
              });
              expect(common.picture[0].data).toStrictEqual(payload);
            } finally {
              await tokenizer.close();
            }
          });

          it(`skips large attachment payloads before allocation with skipCovers (stream=${stream}, MIME first=${mimeFirst})`, async () => {
            const payload = new Uint8Array(4096).fill(0xab);
            const data = document(
              element('1941a469', attachment(mimeFirst, 'image/png', payload)),
              titleTag('Still readable'),
              element('ec', new Uint8Array(256))
            );
            const start = data.indexOf(payload);
            const tokenizer = stream
              ? await fromStream(Readable.from([data], { objectMode: false }))
              : fromBuffer(data);
            tokenizer.fileInfo.mimeType = 'video/x-matroska';
            const read = tokenizer.readBuffer.bind(tokenizer);
            const ignore = tokenizer.ignore.bind(tokenizer);
            let draining = false;
            let skippedPayload = false;
            tokenizer.ignore = async length => {
              skippedPayload ||= tokenizer.position <= start && tokenizer.position + length >= start + payload.length;
              draining = true;
              try {
                return await ignore(length);
              } finally {
                draining = false;
              }
            };
            tokenizer.readBuffer = (buffer, options) => {
              const position = options?.position ?? tokenizer.position;
              expect(
                !draining && position < start + payload.length && position + (options?.length ?? buffer.length) > start,
                'must not decode FileData (stream draining is allowed)'
              ).toBe(false);
              return read(buffer, options);
            };
            try {
              const { common, native } = await parseFromTokenizer(tokenizer, {
                skipCovers: true,
                maxMemoryAllocation: 64
              });
              expect(skippedPayload).toBe(true);
              expect(common.title).toBe('Still readable');
              expect(common.picture).toBeUndefined();
              expect(native.matroska.some(tag => tag.id === 'picture')).toBe(false);
            } finally {
              await tokenizer.close();
            }
          });
        }

        it(`skips a known non-image payload before allocation (stream=${stream})`, async () => {
          const data = document(
            element('1941a469', attachment(true, 'application/octet-stream', new Uint8Array(4096))),
            titleTag('After non-image')
          );
          const tokenizer = stream ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
          tokenizer.fileInfo.mimeType = 'video/x-matroska';
          try {
            const { common } = await parseFromTokenizer(tokenizer, { maxMemoryAllocation: 64 });
            expect(common.title).toBe('After non-image');
            expect(common.picture).toBeUndefined();
          } finally {
            await tokenizer.close();
          }
        });

        it(`bounds buffering when MIME follows data (stream=${stream})`, async () => {
          const data = document(
            element('1941a469', attachment(false, 'application/octet-stream', new Uint8Array(4096)))
          );
          const tokenizer = stream ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
          tokenizer.fileInfo.mimeType = 'video/x-matroska';
          try {
            await expect(parseFromTokenizer(tokenizer, { maxMemoryAllocation: 64 })).rejects.toThrowError(
              'allocation limit'
            );
          } finally {
            await tokenizer.close();
          }
        });
      }

      it('keeps MIME classification local to each attachment and validates required fields', async () => {
        const data = document(
          element(
            '1941a469',
            attachment(true, 'application/octet-stream'),
            attachment(false),
            element('61a7', text('4660', 'image/png'), element('465c', Uint8Array.of(1)))
          )
        );
        const { common, quality } = await parseBuffer(data, { mimeType: 'video/x-matroska' });
        expect(common.picture).toHaveLength(1);
        expect(common.picture[0].data).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(quality.warnings.map(warning => warning.message)).toContain(
          'Ignoring incomplete Matroska image attachment'
        );
      });

      for (const [encoded, expected] of [
        [0, undefined],
        [1, true],
        [2, false]
      ] as const) {
        it(`normalizes the Matroska interlacing enum (${encoded}) to optional domain flags`, async () => {
          const data = document(
            element(
              '1654ae6b',
              element(
                'ae',
                uint('d7', 1),
                uint('83', 1),
                text('86', 'V_VP9'),
                element(
                  'e0',
                  uint('9a', encoded),
                  uint('b0', 100),
                  uint('ba', 50),
                  element('2eb524', Uint8Array.of(1, 2, 3, 4))
                )
              )
            )
          );
          const { format } = await parseBuffer(data, { mimeType: 'video/x-matroska' });
          const video = format.trackInfo[0].video;
          expect(video.flagInterlaced).toBe(expected);
          if (expected === undefined) {
            expect(video).not.toHaveProperty('flagInterlaced');
          }
          expect(video.colourSpace).toStrictEqual(Uint8Array.of(1, 2, 3, 4));
        });
      }

      it('applies statistics to every repeated target UID and preserves separate Tags elements', async () => {
        const data = document(
          element(
            '1654ae6b',
            ...[1, 2].map(id => element('ae', uint('d7', id), uint('73c5', id), uint('83', 2), text('86', 'A_AAC')))
          ),
          element(
            '1254c367',
            element(
              '7373',
              element('63c0', uint('63c5', 1), uint('63c5', 2)),
              element('67c8', text('45a3', 'BPS'), text('4487', '128000'))
            )
          ),
          titleTag('Second Tags')
        );
        const { common, format } = await parseBuffer(data, { mimeType: 'video/x-matroska' });
        expect(common.title).toBe('Second Tags');
        expect(format.trackInfo.map(track => track.bitrate)).toStrictEqual([128000, 128000]);
      });
    });
  });

  it('maps the flat tag names written by ffmpeg', async () => {
    const { common } = await mm.parseFile(path.join(matroskaSamplePath, 'ffmpeg-flat-tags.webm'), { duration: false });

    expect(common.album, 'common.album').toBe('Album');
    expect(common.albumArtist, 'common.albumartist').toBe('Various');
    expect(common.date, 'common.date').toBe('2021-03-04');
    expect(common.composers, 'common.composer').toStrictEqual(['Writer']);
    expect(common.discNumber, 'common.disk.no').toBe(2);
  });

  describe('Cluster timing duration recovery', () => {
    function vint(value: number, width = 1): Buffer {
      while (value >= 2 ** (7 * width) - 1) {
        ++width;
      }
      const data = Buffer.alloc(width);
      let rest = value;
      for (let i = width - 1; i >= 0; --i) {
        data[i] = rest % 256;
        rest = Math.floor(rest / 256);
      }
      data[0] |= 0x80 >> (width - 1);
      return data;
    }

    function element(id: string, ...parts: Uint8Array[]): Buffer {
      const payload = Buffer.concat(parts);
      return Buffer.concat([Buffer.from(id, 'hex'), vint(payload.length), payload]);
    }

    function uint(id: string, value: number): Buffer {
      const payload = Buffer.alloc(8);
      payload.writeBigUInt64BE(BigInt(value));
      const first = payload.findIndex(byte => byte !== 0);
      return element(id, payload.subarray(first < 0 ? 7 : first));
    }

    function float(id: string, value: number): Buffer {
      const payload = Buffer.alloc(8);
      payload.writeDoubleBE(value);
      return element(id, payload);
    }

    function text(id: string, value: string): Buffer {
      return element(id, Buffer.from(value));
    }

    function track(id = 1, ...properties: Uint8Array[]): Buffer {
      return element('ae', uint('d7', id), uint('83', 2), text('86', 'A_OPUS'), ...properties);
    }

    function block(id: number, timestamp: number, flags = 0x80, data = Buffer.from([0])): Buffer {
      const time = Buffer.alloc(2);
      time.writeInt16BE(timestamp);
      return Buffer.concat([vint(id), time, Buffer.from([flags]), data]);
    }

    function simple(timestamp: number, id = 1): Buffer {
      return element('a3', block(id, timestamp));
    }

    function group(timestamp: number, duration?: number, ...properties: Uint8Array[]): Buffer {
      return element(
        'a0',
        element('a1', block(1, timestamp)),
        ...(duration === undefined ? [] : [uint('9b', duration)]),
        ...properties
      );
    }

    function cluster(timestamp: number, ...blocks: Uint8Array[]): Buffer {
      return element('1f43b675', uint('e7', timestamp), ...blocks);
    }

    function unknownCluster(timestamp: number, ...blocks: Uint8Array[]): Buffer {
      return Buffer.concat([Buffer.from('1f43b675ff', 'hex'), uint('e7', timestamp), ...blocks]);
    }

    function document(...parts: Uint8Array[]): Buffer {
      return Buffer.concat([element('1a45dfa3', text('4282', 'webm')), element('18538067', ...parts)]);
    }

    function sample(...blocks: Uint8Array[]): Buffer {
      return document(element('1654ae6b', track()), cluster(0, ...blocks));
    }

    function statistics(duration: string): Buffer {
      return element(
        '1254c367',
        element(
          '7373',
          element('63c0', uint('63c5', 1)),
          element('67c8', text('45a3', 'DURATION'), text('4487', duration))
        )
      );
    }

    async function parse(data: Buffer, options: mm.IOptions = { duration: true }): Promise<mm.IFormat> {
      return (await mm.parseBuffer(data, { mimeType: 'audio/webm' }, options)).format;
    }

    it('uses the real BlockDuration ID and handles its position before or after Block', async () => {
      for (const durationFirst of [true, false]) {
        const children = [element('a1', block(1, 0)), uint('9b', 20000)];
        const format = await parse(sample(element('a0', ...(durationFirst ? children.reverse() : children))));
        expect(format.duration).toBe(20);
        expect(format.trackInfo[0].duration).toBe(20);
      }
    });

    it('does not scan by default or when duration is explicitly disabled', async () => {
      for (const options of [{}, { duration: false }]) {
        const format = await parse(sample(group(0, 20000)), options);
        expect(format.duration).toBeUndefined();
        expect(format.trackInfo[0].duration).toBeUndefined();
      }
    });

    it('leaves duration unknown without blocks or without a final-frame estimate', async () => {
      for (const data of [sample(), sample(simple(0)), sample(simple(1000))]) {
        expect((await parse(data)).duration).toBeUndefined();
      }
    });

    it('estimates the final block duration from timestamp deltas, including BlockGroups', async () => {
      const format = await parse(sample(simple(0), group(20), simple(40)));
      expect(format.duration).toBe(0.06);
    });

    it('applies the final minimum delta rather than retaining an early overestimate', async () => {
      const format = await parse(sample(simple(0), simple(1000), simple(1020)));
      expect(format.duration).toBe(1.04);
    });

    it('handles signed relative timestamps and resets timing for each Cluster', async () => {
      const format = await parse(
        document(element('1654ae6b', track()), cluster(1000, group(-20, 20)), cluster(2000, group(-20, 20)))
      );
      expect(format.duration).toBe(2);
      expect(
        (await parse(document(element('1654ae6b', track()), cluster(1000), element('1f43b675', group(0, 20))))).duration
      ).toBeUndefined();
    });

    it('keeps DefaultDuration in nanoseconds with a non-default TimestampScale', async () => {
      const format = await parse(
        document(
          element('1549a966', uint('2ad7b1', 2000000)),
          element('1654ae6b', track(1, uint('23e383', 20000000))),
          cluster(0, simple(10))
        )
      );
      expect(format.duration).toBe(0.04);
    });

    it('prefers explicit whole-block duration to the track frame duration', async () => {
      const format = await parse(
        document(element('1654ae6b', track(1, uint('23e383', 20000000))), cluster(0, group(10, 100)))
      );
      expect(format.duration).toBe(0.11);
    });

    for (const [name, flags, laceData] of [
      ['Xiph', 0x82, Buffer.from([2, 1, 1, 0, 0, 0])],
      ['fixed', 0x84, Buffer.from([2, 0, 0, 0])],
      ['EBML', 0x86, Buffer.from([2, 0x81, 0xbf, 0, 0, 0])]
    ] as const) {
      it(`counts frames for ${name} lacing without multiplying BlockDuration`, async () => {
        const header = element('1654ae6b', track(1, uint('23e383', 20000000)));
        const payload = element('a1', block(1, 0, flags, laceData));
        const estimated = await parse(document(header, cluster(0, element('a3', block(1, 0, flags, laceData)))));
        expect(estimated.duration).toBe(0.06);
        const explicit = await parse(document(header, cluster(0, element('a0', payload, uint('9b', 50)))));
        expect(explicit.duration).toBe(0.05);
      });
    }

    it('supports multibyte and wide TrackNumber VINTs without 32-bit truncation', async () => {
      for (const id of [128, 0x100000001, Number.MAX_SAFE_INTEGER]) {
        const format = await parse(
          document(element('1654ae6b', track(id, uint('23e383', 20000000))), cluster(0, simple(0, id), simple(20, id)))
        );
        expect(format.duration).toBe(0.04);
      }
    });

    it('recovers timing without TrackUID and selects the enabled default audio track', async () => {
      const format = await parse(
        document(
          element('1654ae6b', track(1, uint('88', 0)), track(2), track(3, uint('b9', 0))),
          cluster(0, simple(0, 1), simple(1000, 1), simple(0, 2), simple(20, 2), simple(0, 3), simple(2000, 3))
        )
      );
      expect(format.duration).toBe(0.04);
      expect(format.trackInfo[0].duration).toBe(2);
      expect(format.containerDuration).toBe(4);
    });

    it('does not replace Segment Info or selected-track statistics duration', async () => {
      const tracks = element('1654ae6b', track(1, uint('73c5', 1)));
      const blocks = cluster(0, group(0, 20));
      const known = await parse(document(element('1549a966', float('4489', 5000)), tracks, blocks));
      expect(known.duration).toBe(5);
      expect(known.trackInfo[0].duration).toBeUndefined();
      for (const tagsFirst of [true, false]) {
        const tags = statistics('00:00:03.000');
        const format = await parse(document(tracks, ...(tagsFirst ? [tags, blocks] : [blocks, tags])));
        expect(format.duration).toBe(3);
        expect(format.trackInfo[0].duration).toBe(3);
      }
    });

    it('uses the default TimestampScale for Info Duration and skips invalid Cluster payloads', async () => {
      // The TagLib reference parser requires an explicit scale here, although
      // Matroska defaults TimestampScale to 1,000,000 ns.
      const format = await parse(
        document(
          element('1549a966', float('4489', 1120)),
          element('1654ae6b', track()),
          element('1f43b675', Buffer.from([0]))
        )
      );
      expect(format.duration).toBe(1.12);
      expect(format.trackInfo[0].duration).toBeUndefined();
    });

    it('bounds deferred timing and distinct nanosecond endpoint adjustments', async () => {
      const blocks = Array.from({ length: 5 }, (_, i) => group(i * 20, 20));
      const variedPadding = blocks.map((_, i) => {
        const padding = Buffer.alloc(4);
        padding.writeInt32BE(i);
        return group(i * 20, 20, element('75a2', padding));
      });
      for (const data of [
        document(cluster(0, ...blocks), element('1654ae6b', track())),
        document(element('1654ae6b', track()), element('1f43b675', ...blocks, uint('e7', 0))),
        sample(...variedPadding)
      ]) {
        await expect(parse(data, { duration: true, maxMetadataEntries: 4 })).rejects.toThrow(
          'Matroska timing entry count exceeds entry limit'
        );
      }
    });

    it('does not reuse a missing Cluster timestamp or publish a partial duration', async () => {
      const format = await parse(
        document(element('1654ae6b', track()), cluster(1000, group(0, 20)), element('1f43b675', group(0, 20)))
      );
      expect(format.duration).toBeUndefined();
      expect(format.trackInfo[0].duration).toBeUndefined();
    });

    for (const input of ['buffer', 'known-size stream', 'unknown-size stream']) {
      it(`does not publish a partial scan when a known-size Cluster ends before its declared boundary (${input})`, async () => {
        const lastBlock = simple(1000);
        const data = sample(group(0, 20), lastBlock);
        const truncated = data.subarray(0, data.length - lastBlock.length);
        const tokenizer =
          input === 'buffer'
            ? fromBuffer(truncated)
            : await fromStream(Readable.from([truncated], { objectMode: false }), {
                fileInfo: { size: input === 'known-size stream' ? truncated.length : undefined }
              });
        tokenizer.fileInfo.mimeType = 'audio/webm';
        try {
          const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true });
          expect(format.duration).toBeUndefined();
          expect(format.trackInfo[0].duration).toBeUndefined();
        } finally {
          await tokenizer.close();
        }
      });
    }

    for (const stream of [false, true]) {
      for (const trailing of ['', 'a3', 'a340', '40']) {
        it(`recovers duration only at clean EOF in unknown-size containers (stream=${stream}, trailing=${trailing})`, async () => {
          const data = Buffer.concat([
            element('1a45dfa3', text('4282', 'webm')),
            Buffer.from('18538067ff', 'hex'),
            element('1654ae6b', track()),
            unknownCluster(0, group(0, 20), Buffer.from(trailing, 'hex'))
          ]);
          const tokenizer = stream ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
          tokenizer.fileInfo.mimeType = 'audio/webm';
          try {
            const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true });
            expect(format.duration).toBe(trailing === '' ? 0.02 : undefined);
            expect(format.trackInfo[0].duration).toBe(trailing === '' ? 0.02 : undefined);
          } finally {
            await tokenizer.close();
          }
        });
      }
    }

    for (const id of ['a1', 'a3']) {
      for (const stream of [false, true]) {
        it(`skips a block extending beyond the known file size without publishing partial timing (id=${id}, stream=${stream})`, async () => {
          const lastBlock = element(id, block(1, 1000, 0x80, Buffer.alloc(64)));
          const data = sample(group(0, 20), id === 'a1' ? element('a0', lastBlock) : lastBlock);
          const truncated = data.subarray(0, data.length - 56);
          const tokenizer = stream
            ? await fromStream(Readable.from([truncated], { objectMode: false }), {
                fileInfo: { size: truncated.length }
              })
            : fromBuffer(truncated);
          tokenizer.fileInfo.mimeType = 'audio/webm';
          try {
            const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true });
            expect(format.duration).toBeUndefined();
            expect(format.trackInfo[0].duration).toBeUndefined();
          } finally {
            await tokenizer.close();
          }
        });
      }
    }

    for (const id of ['a1', 'a3']) {
      for (const available of [0, 4, 11]) {
        for (const advertisedSize of [false, true]) {
          it(`returns available metadata when a block prefix is incomplete (id=${id}, available=${available}, advertised size=${advertisedSize})`, async () => {
            const payload = block(1, 1000, 0x80, Buffer.alloc(64));
            const lastBlock = element(id, payload);
            const data = document(
              element('1549a966', text('7ba9', 'Before truncated block')),
              element('1654ae6b', track()),
              cluster(0, group(0, 20), id === 'a1' ? element('a0', lastBlock) : lastBlock)
            );
            const truncated = data.subarray(0, data.length - payload.length + available);
            const tokenizer = await fromStream(Readable.from([truncated], { objectMode: false }), {
              fileInfo: { mimeType: 'audio/webm', size: advertisedSize ? data.length : undefined }
            });
            try {
              const { format, common } = await mm.parseFromTokenizer(tokenizer, { duration: true });
              expect(common.title).toBe('Before truncated block');
              expect(format.audioCodec?.name).toBe('opus');
              expect(format.trackInfo).toHaveLength(1);
              expect(format.duration).toBeUndefined();
              expect(format.trackInfo[0].duration).toBeUndefined();
            } finally {
              await tokenizer.close();
            }
          });
        }
      }
    }

    it('does not publish a partial scan when a stream ends after a block prefix', async () => {
      const data = sample(group(0, 20), element('a3', block(1, 1000, 0x80, Buffer.alloc(64))));
      // Leave all 12 prefix bytes intact but truncate the skipped frame data.
      for (const size of [undefined, data.length]) {
        const tokenizer = await fromStream(Readable.from([data.subarray(0, data.length - 56)], { objectMode: false }), {
          fileInfo: { mimeType: 'audio/webm', size }
        });
        try {
          const { format } = await mm.parseFromTokenizer(tokenizer, { duration: true });
          expect(format.duration).toBeUndefined();
          expect(format.trackInfo[0].duration).toBeUndefined();
        } finally {
          await tokenizer.close();
        }
      }
    });

    it('ignores invalid duration statistics instead of suppressing the fallback', async () => {
      const format = await parse(
        document(element('1654ae6b', track(1, uint('73c5', 1))), statistics('00:99:01'), cluster(0, group(0, 20)))
      );
      expect(format.duration).toBe(0.02);
    });

    it('applies TrackTimestampScale, CodecDelay and positive DiscardPadding', async () => {
      const padding = Buffer.alloc(4);
      padding.writeInt32BE(5000000);
      const format = await parse(
        document(
          element('1654ae6b', track(1, float('23314f', 2), uint('56aa', 10000000))),
          cluster(100, group(0, 20, element('75a2', padding)))
        )
      );
      expect(format.duration).toBe(0.125);
    });

    it('ignores negative DiscardPadding at the start instead of extending the end', async () => {
      const padding = Buffer.alloc(4);
      padding.writeInt32BE(-5000000);
      expect((await parse(sample(group(0, 20, element('75a2', padding))))).duration).toBe(0.02);
    });

    it('ignores malformed, truncated and unknown-track block headers', async () => {
      const invalid = [
        Buffer.alloc(0),
        Buffer.from([0, 0, 0, 0]),
        Buffer.from([0x80, 0, 0, 0]),
        Buffer.from([0x40, 1, 0, 0]),
        Buffer.from([0x81, 0, 0, 4]),
        block(2, 1000),
        Buffer.from([1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0])
      ];
      const format = await parse(sample(...invalid.map(payload => element('a3', payload)), group(0, 20)));
      expect(format.duration).toBe(0.02);
    });

    for (const stream of [false, true]) {
      async function parseInput(data: Buffer, options: mm.IOptions = { duration: true }) {
        const tokenizer = stream ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
        tokenizer.fileInfo.mimeType = 'audio/webm';
        try {
          return await mm.parseFromTokenizer(tokenizer, options);
        } finally {
          await tokenizer.close();
        }
      }

      it(`uses final track and Segment timing metadata regardless of element order (stream=${stream})`, async () => {
        const info = element('1549a966', uint('2ad7b1', 2000000));
        const tracks = element('1654ae6b', track(1, float('23314f', 2), uint('56aa', 5000000)));
        for (const tracksFirst of [false, true]) {
          for (const infoFirst of [false, true]) {
            for (const timestampFirst of [false, true]) {
              const blocks = element(
                '1f43b675',
                ...(timestampFirst ? [uint('e7', 100), group(10, 20)] : [group(10, 20), uint('e7', 100)])
              );
              const { format } = await parseInput(
                document(
                  ...(tracksFirst ? [tracks] : []),
                  ...(infoFirst ? [info] : []),
                  blocks,
                  ...(tracksFirst ? [] : [tracks]),
                  ...(infoFirst ? [] : [info])
                )
              );
              expect(format.duration).toBe(0.315);
              expect(format.trackInfo[0].duration).toBe(0.315);
            }
          }
        }
      });

      it(`uses late DefaultDuration for laced blocks and the final TimestampScale for estimates (stream=${stream})`, async () => {
        const laced = element('a3', block(1, 10, 0x84, Buffer.from([2, 0, 0, 0])));
        const { format } = await parseInput(
          document(
            cluster(100, laced),
            element('1654ae6b', track(1, uint('23e383', 20000000))),
            element('1549a966', uint('2ad7b1', 2000000))
          )
        );
        expect(format.duration).toBe(0.28);
        const estimated = await parseInput(
          document(
            element('1654ae6b', track()),
            cluster(100, simple(-10), simple(0), simple(10)),
            element('1549a966', uint('2ad7b1', 2000000))
          )
        );
        expect(estimated.format.duration).toBe(0.24);
      });

      it(`re-evaluates endpoints with nanosecond padding when TimestampScale arrives late (stream=${stream})`, async () => {
        const padding = Buffer.alloc(4);
        padding.writeInt32BE(15000000);
        const { format } = await parseInput(
          document(
            element('1654ae6b', track()),
            cluster(0, group(0, 20), group(0, 30, element('75a2', padding))),
            element('1549a966', uint('2ad7b1', 2000000))
          )
        );
        expect(format.duration).toBe(0.045);
      });

      it(`does not publish partial scans after late authoritative duration metadata (stream=${stream})`, async () => {
        const tracks = element('1654ae6b', track(1, uint('73c5', 1)), track(2));
        for (const metadata of [element('1549a966', float('4489', 5000)), statistics('00:00:05.000')]) {
          const { format } = await parseInput(
            document(
              tracks,
              cluster(0, group(0, 20), simple(0, 2), simple(20, 2)),
              metadata,
              cluster(1000, group(0, 20))
            )
          );
          expect(format.duration).toBe(5);
          expect(format.trackInfo[1].duration).toBeUndefined();
        }
      });

      it(`handles eight-byte unknown Segment and Cluster sizes and trailing metadata (stream=${stream})`, async () => {
        const unknownSize = Buffer.from('01ffffffffffffff', 'hex');
        const data = Buffer.concat([
          element('1a45dfa3', text('4282', 'webm')),
          Buffer.from('18538067', 'hex'),
          unknownSize,
          element('1654ae6b', track()),
          Buffer.from('1f43b675', 'hex'),
          unknownSize,
          uint('e7', 0),
          simple(0),
          simple(20),
          unknownCluster(40, simple(0)),
          element('1254c367', element('7373', element('67c8', text('45a3', 'TITLE'), text('4487', 'After clusters'))))
        ]);
        for (const duration of [false, true]) {
          const result = await parseInput(data, { duration });
          expect(result.format.duration).toBe(duration ? 0.06 : undefined);
          expect(result.common.title).toBe('After clusters');
        }
      });

      it(`handles successive unknown-size Clusters and trailing tags (stream=${stream})`, async () => {
        const data = document(
          element('1654ae6b', track()),
          unknownCluster(0, simple(0), simple(20)),
          unknownCluster(40, simple(0)),
          element('1254c367', element('7373', element('67c8', text('45a3', 'TITLE'), text('4487', 'After clusters'))))
        );
        const tokenizer = stream ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
        tokenizer.fileInfo.mimeType = 'audio/webm';
        try {
          const result = await mm.parseFromTokenizer(tokenizer, { duration: true, mkvUseIndex: true });
          expect(result.format.duration).toBe(0.06);
          expect(result.common.title).toBe('After clusters');
        } finally {
          await tokenizer.close();
        }
      });

      it(`skips encoded payloads and does not retain a whole Cluster (stream=${stream})`, async () => {
        const data = sample(
          ...Array.from({ length: 20 }, (_, i) => element('a3', block(1, i * 20, 0x80, Buffer.alloc(4096, 0xee))))
        );
        const tokenizer = stream
          ? await fromStream(Readable.from([data], { objectMode: false }), { maxBufferSize: 64 })
          : fromBuffer(data);
        tokenizer.fileInfo.mimeType = 'audio/webm';
        const read = tokenizer.readBuffer.bind(tokenizer);
        const ignore = tokenizer.ignore.bind(tokenizer);
        let draining = false;
        let skipped = 0;
        tokenizer.readBuffer = (buffer, options) => {
          if (!draining) {
            expect(options?.length ?? buffer.length, 'no encoded block allocation').toBeLessThanOrEqual(64);
          }
          return read(buffer, options);
        };
        tokenizer.ignore = async length => {
          if (length > 4000) {
            ++skipped;
          }
          draining = true;
          try {
            return await ignore(length);
          } finally {
            draining = false;
          }
        };
        try {
          const result = await mm.parseFromTokenizer(tokenizer, {
            duration: true,
            maxMemoryAllocation: 64,
            maxMetadataEntries: 4
          });
          expect(result.format.duration).toBe(0.4);
          expect(skipped).toBe(20);
        } finally {
          await tokenizer.close();
        }
      });
    }
  });
});

/** `audioCodec` is a codec ID, or the elements of the audio track which tell its codec */
function makeEbmlTimingFixture(docType: string, audioCodec: string | Buffer = 'A_OPUS'): Buffer {
  function element(id: string, ...parts: Buffer[]): Buffer {
    const payload = Buffer.concat(parts);
    // All elements in this fixture fit in a one-byte EBML size.
    expect(payload.length).toBeLessThan(127);
    return Buffer.concat([Buffer.from(id, 'hex'), Buffer.of(0x80 | payload.length), payload]);
  }

  function track(number: number, type: TrackType, codec: string | Buffer): Buffer {
    return element(
      'ae',
      element('d7', Buffer.of(number)),
      element('83', Buffer.of(type)),
      typeof codec === 'string' ? element('86', Buffer.from(codec)) : codec
    );
  }

  function blockGroup(trackNumber: number, durationMs: number): Buffer {
    const block = Buffer.of(0x80 | trackNumber, 0, 0, 0, 0);
    return element('a0', element('a1', block), element('9b', Buffer.of(durationMs)));
  }

  const header = element('1a45dfa3', element('4282', Buffer.from(docType)));
  const tracks = element('1654ae6b', track(1, TrackType.audio, audioCodec), track(2, TrackType.video, 'V_VP9'));
  // Omit Segment Duration so the parser derives both timelines from the blocks.
  const cluster = element('1f43b675', element('e7', Buffer.of(0)), blockGroup(1, 40), blockGroup(2, 100));
  return Buffer.concat([header, element('18538067', tracks, cluster)]);
}

describe('lossless', () => {
  it.each([
    ['A_FLAC', true],
    ['A_ALAC', true],
    ['A_PCM/INT/LIT', true],
    ['A_PCM/FLOAT/IEEE', true],
    ['A_TRUEHD', true],
    ['A_DTS/LOSSLESS', true],
    ['A_OPUS', false],
    ['A_VORBIS', false],
    ['A_AAC', false],
    ['A_AAC/MPEG4/LC/SBR', false],
    ['A_AC3/BSID9', false],
    ['A_MPEG/L3', false],
    ['A_DTS', undefined],
    ['A_WAVPACK4', undefined],
    ['A_MS/ACM', undefined]
  ])('%s: %s', async (codec, lossless) => {
    const { format } = await parseBuffer(makeEbmlTimingFixture('matroska', codec), { mimeType: 'video/x-matroska' });

    expect(format.lossless).toBe(lossless);
    expect(format.trackInfo.map(track => track.lossless)).toStrictEqual([lossless, undefined]);
  });

  it.each([
    ['A_DTS', undefined],
    ['A_DTS/EXPRESS', 'DTS Express'],
    ['A_DTS/LOSSLESS', 'DTS-HD MA'],
    ['A_AAC', undefined],
    ['A_AAC/MPEG4/LC', 'LC'],
    ['A_AAC/MPEG4/LC/SBR', 'HE-AAC'],
    ['A_AAC/MPEG2/MAIN', 'Main'],
    // Not a profile which objects inherit
    ['toString', undefined]
  ])('profile of %s: %s', async (codec, profile) => {
    const { format } = await parseBuffer(makeEbmlTimingFixture('matroska', codec), { mimeType: 'video/x-matroska' });

    expect(format.audioCodec).toEqual({
      ...(codec.startsWith('A_DTS') ? { name: 'dts' } : codec.startsWith('A_AAC') ? { name: 'aac' } : {}),
      id: codec,
      ...(profile ? { profile } : {})
    });
  });

  it('names the codecs of "windows-codecs.mkv" by the Windows headers in CodecPrivate', async () => {
    // ffmpeg -bitexact -f lavfi -t 0.04 -i color=size=16x16:rate=25 -f lavfi -t 0.01 -i sine=sample_rate=8000 -map 0 -map 1 -map 1 -c:v msmpeg4v2 -c:a:0 adpcm_ms -c:a:1 pcm_s64le windows-codecs.mkv
    const { format } = await mm.parseFile(path.join(samplePath, 'matroska', 'windows-codecs.mkv'));

    expect(format.trackInfo.map(({ codec }) => codec)).toEqual([
      { id: 'V_MS/VFW/FOURCC', name: 'msmpeg4v2' },
      { id: 'A_MS/ACM', name: 'adpcm_ms' },
      { id: 'A_MS/ACM', name: 'pcm_s64le' }
    ]);
  });

  // CodecID, and the WAVEFORMATEX of MP3 for CodecPrivate
  const acm = `8688${Buffer.from('A_MS/ACM').toString('hex')}`;
  const mp3 = '5500010044ac0000803e000001000000';

  it.each([
    ['after CodecID', `${acm}63a290${mp3}`, 'mp3'],
    ['before CodecID', `63a290${mp3}${acm}`, 'mp3'],
    ['with a size beyond its track', `${acm}63a2a0${mp3}`, 'mp3'],
    ['of unknown size', `${acm}63a2ff${mp3}`, undefined],
    ['too short for a header', `${acm}63a2825500`, undefined]
  ])('reads the tracks with a CodecPrivate %s', async (_, elements, name) => {
    const data = makeEbmlTimingFixture('matroska', Buffer.from(elements, 'hex'));
    const { format } = await parseBuffer(data, { mimeType: 'video/x-matroska' });

    expect(format.trackInfo.map(({ codec }) => codec)).toEqual([
      { id: 'A_MS/ACM', name },
      { id: 'V_VP9', name: 'vp9' }
    ]);
  });

  it('reads the tracks with a CodecPrivate larger than maxMemoryAllocation', async () => {
    const data = makeEbmlTimingFixture('matroska', Buffer.from(`${acm}63a292${mp3}0000`, 'hex'));
    const stream = Readable.from([data], { objectMode: false });
    const { format } = await mm.parseStream(stream, 'video/x-matroska', { maxMemoryAllocation: 16 });

    expect(format.trackInfo.map(({ codec }) => codec?.name)).toEqual(['mp3', 'vp9']);
  });

  it.each([
    ['big-buck-bunny_trailer-short.vp8.webm', 5000, ['V_VP8', 'A_VORBIS']],
    ['windows-codecs.mkv', 410, ['V_MS/VFW/FOURCC']]
  ])('reads the tracks of "%s" when it ends in CodecPrivate', async (file, size, codecs) => {
    const data = (await readFile(path.join(samplePath, 'matroska', file))).subarray(0, size);
    for (const tokenizer of [fromBuffer(data), await fromStream(Readable.from([data], { objectMode: false }))]) {
      const { format } = await parseFromTokenizer(tokenizer);

      expect(format.trackInfo.map(({ codec }) => codec?.id)).toEqual(codecs);
    }
  });
});

describe('OpenClaw integration: Matrix EBML duration', () => {
  it.each([
    { docType: 'matroska', mimeType: 'video/x-matroska', fileName: 'clip.mkv' },
    { docType: 'webm', mimeType: 'video/webm', fileName: 'clip.webm' }
  ])('reports separate audio and presentation durations for $docType', async ({ docType, mimeType, fileName }) => {
    const buffer = makeEbmlTimingFixture(docType);
    const { format } = await parseBuffer(
      buffer,
      { mimeType, size: buffer.byteLength, path: fileName },
      { duration: true, skipCovers: true }
    );
    expect(format.container).toBe(`EBML/${docType}`);
    expect(format.duration).toBe(0.04);
    expect(format.containerDuration).toBe(0.1);
  });
});
