import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromFile } from 'strtok3';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

/**
 * Duration in seconds of
 * Audecity 3:20.568
 * FooBar: 3:20.556 (8.844.527 samples); 44100 Hz => 200.5561678004535 seconds
 *
 * t.strictEqual(result.format.duration, 200.59591666666665); // previous
 * t.strictEqual(result.format.duration, 200.5561678004535); // FooBar
 *
 *  If MPEG Layer II is accepted, it will give back third frame with a different frame length;
 *  therefore it start counting actual parsable frames ending up on ~66.86
 *  Changed to 200.25469387755103 after `MpegParser.frameLength` was correctly set
 *
 */
const durationSleepAwayMp3 = 200.3;

describe('Parse MP3 files', () => {
  const mp3SamplePath = path.join(samplePath, 'mp3');

  describe('APEv2 ReplayGain fallback', () => {
    const ids = [
      'replaygain_track_gain',
      'replaygain_album_gain',
      'replaygain_track_peak',
      'replaygain_album_peak'
    ] as const;
    const commonIds = [
      'replayGainTrackGain',
      'replayGainAlbumGain',
      'replayGainTrackPeak',
      'replayGainAlbumPeak'
    ] as const;
    const id3Values = ['-6.00 dB', '-3.00 dB', '0.75', '0.5'];
    const validApeValues = ['-3.00 dB', '0 dB', '0', '1.25'];
    const invalidApeValues = ['', 'not-a-number', 'Infinity', '-1'];
    const ratios = (values: number[]) =>
      values.map((value, index) =>
        index < 2 ? { dB: value, ratio: 10 ** (value / 10) } : { dB: 10 * Math.log10(value), ratio: value }
      );
    const id3Ratios = ratios([-6, -3, 0.75, 0.5]);
    const apeRatios = ratios([-3, 0, 0, 1.25]);

    for (const kind of ['invalid', 'invalid-only', 'valid'] as const) {
      // Trailing APE tags remain unavailable to sequential streams, even with a known size.
      const readers = [
        ...Parsers,
        {
          description: 'parseStream (Node.js, known size)',
          parse: async (filePath: string) => {
            const data = await readFile(filePath);
            const stream = Readable.from([data], { objectMode: false });
            try {
              return await mm.parseStream(stream, { mimeType: 'audio/mpeg', size: data.length }, { duration: true });
            } finally {
              stream.destroy();
            }
          }
        }
      ];
      for (const parser of readers) {
        it(`${kind} gain/peak values (${parser.description})`, async () => {
          const metadata = await parser.parse(path.join(mp3SamplePath, `replaygain-ape-${kind}.mp3`), 'audio/mpeg', {
            duration: true
          });
          const readsApe = 'randomRead' in parser && parser.randomRead === true;
          expect(metadata.common.title).toBe('ReplayGain fallback tone');
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.format.sampleRate).toBe(44100);
          expect(metadata.format.numberOfChannels).toBe(2);
          expect(metadata.format.numberOfSamples).toBe(14976);
          for (const [index, id] of ids.entries()) {
            const expected =
              kind === 'invalid-only' ? undefined : kind === 'valid' && readsApe ? apeRatios[index] : id3Ratios[index];
            expect(metadata.common[commonIds[index]], id).toStrictEqual(expected);
            const id3 = metadata.native['ID3v2.4'].find(tag => tag.id === `TXXX:${id.toUpperCase()}`);
            if (kind === 'invalid-only') {
              expect(id3).toBeUndefined();
            } else {
              expect(id3?.value).toBe(id3Values[index]);
            }
          }
          if (readsApe) {
            expect(metadata.native.APEv2).toStrictEqual(
              ids.map((id, index) => ({
                id: id.toUpperCase(),
                value: (kind === 'valid' ? validApeValues : invalidApeValues)[index]
              }))
            );
          } else {
            expect(metadata.native.APEv2).toBeUndefined();
          }
          expect(metadata.quality.warnings).toStrictEqual(
            readsApe && kind !== 'valid'
              ? ids.map((_id, index) => ({ message: `Invalid ReplayGain value for APEv2.${commonIds[index]}` }))
              : []
          );
        });
      }
    }
  });

  describe('MPEG sync after leading non-audio bytes', () => {
    for (const length of [1024, 65535]) {
      for (const parser of Parsers) {
        it(`recovers after ${length} bytes following ID3 (${parser.description})`, async () => {
          const metadata = await parser.parse(path.join(mp3SamplePath, `leading-junk-${length}.mp3`), 'audio/mpeg', {
            duration: true
          });
          expect(metadata.common.title).toBe('TagLib parity tone');
          expect(metadata.format.container).toBe('MPEG');
          expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
          expect(metadata.format.sampleRate).toBe(44100);
          expect(metadata.format.numberOfChannels).toBe(2);
          expect(metadata.format.bitrate).toBe(128000);
          expect(metadata.format.numberOfSamples).toBe(14976);
          expect(metadata.format.duration).toBe(14976 / 44100);
          expect(metadata.quality.warnings).toHaveLength(0);
        });
      }
    }

    it('recovers a sync word split across tiny unknown-size stream chunks', async () => {
      const data = await readFile(path.join(mp3SamplePath, 'leading-junk-65535.mp3'));
      const stream = Readable.from(
        (function* () {
          // The first sync byte is at offset 65574: the last byte of a 25-byte chunk.
          for (let offset = 0; offset < data.length; offset += 25) {
            yield data.subarray(offset, offset + 25);
          }
        })(),
        { objectMode: false }
      );
      try {
        const metadata = await mm.parseStream(stream, 'audio/mpeg', { duration: true });
        expect(metadata.common.title).toBe('TagLib parity tone');
        expect(metadata.format.codec).toBe('MPEG 1 Layer 3');
        expect(metadata.format.numberOfSamples).toBe(14976);
        expect(metadata.format.duration).toBe(14976 / 44100);
        expect(metadata.quality.warnings).toHaveLength(0);
      } finally {
        stream.destroy();
      }
    });
  });

  it('should handle MP3 without any tags', async () => {
    const filePath = path.join(mp3SamplePath, 'notags.mp3');
    const { format, native } = await mm.parseFile(filePath, { includeChapters: true });
    expect(format.container).toBe('MPEG');
    expect(format.codec).toBe('MPEG 2 Layer 3');
    expect(Object.keys(native).length, 'Should be empty').toBe(0);
  });

  describe('Test patterns for ISO/MPEG ', () => {
    it('ISO/MPEG 1 Layer 1', async () => {
      // http://mpgedit.org/mpgedit/mpgedit/testdata/mpegdata.html#ISO_m1l1
      const samples = [
        { filename: 'fl1.mp1', bitRate: 384, sampleRate: 32000, channels: 2 },
        { filename: 'fl2.mp1', bitRate: 384, sampleRate: 44100, channels: 2 },
        { filename: 'fl3.mp1', bitRate: 384, sampleRate: 48000, channels: 2 },
        { filename: 'fl4.mp1', bitRate: 32, sampleRate: 32000, channels: 1 },
        { filename: 'fl5.mp1', bitRate: 448, sampleRate: 48000, channels: 2 },
        { filename: 'fl6.mp1', bitRate: 384, sampleRate: 44100, channels: 2 },
        { filename: 'fl7.mp1', bitRate: 384, sampleRate: 44100, channels: 2 },
        { filename: 'fl8.mp1', bitRate: 384, sampleRate: 44100, channels: 2 }
      ];

      for (const sample of samples) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, 'layer1', sample.filename), { duration: true });
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, `'${sample.filename}' format.codec`).toBe('MPEG 1 Layer 1');
        expect(format.bitrate, `'${sample.filename}' format.bitrate`).toBe(sample.bitRate * 1000);
        expect(format.sampleRate, `'${sample.filename}' format.sampleRate`).toBe(sample.sampleRate);
        expect(format.numberOfChannels, `'${sample.filename}' format.channels`).toBe(sample.channels);
        expect(format.hasAudio, 'format.hasAudio').toBe(true);
        expect(format.hasVideo, 'format.hasVideo').toBe(false);
      }
    });

    it('ISO/MPEG 1 Layer 2', async () => {
      // http://mpgedit.org/mpgedit/mpgedit/testdata/mpegdata.html#ISO_m1l2
      const samples = [
        { filename: 'fl10.mp2', bitRate: 192, sampleRate: 32000, channels: 2 },
        { filename: 'fl11.mp2', bitRate: 192, sampleRate: 44100, channels: 2 },
        { filename: 'fl12.mp2', bitRate: 192, sampleRate: 48000, channels: 2 },
        { filename: 'fl13.mp2', bitRate: 32, sampleRate: 32000, channels: 1 },
        { filename: 'fl14.mp2', bitRate: 384, sampleRate: 48000, channels: 2 },
        { filename: 'fl15.mp2', bitRate: 384, sampleRate: 48000, channels: 2 },
        { filename: 'fl16.mp2', bitRate: 256, sampleRate: 48000, channels: 2 }
      ];

      for (const sample of samples) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, 'layer2', sample.filename), { duration: true });
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, `'${sample.filename}' format.codec`).toBe('MPEG 1 Layer 2');
        expect(format.bitrate, `'${sample.filename}' format.bitrate`).toBe(sample.bitRate * 1000);
        expect(format.sampleRate, `'${sample.filename}' format.sampleRate`).toBe(sample.sampleRate);
        expect(format.numberOfChannels, `'${sample.filename}' format.channels`).toBe(sample.channels);
      }
    });

    // http://mpgedit.org/mpgedit/mpgedit/testdata/mpegdata.html#ISO_m1l2
    it('ISO/MPEG 1 Layer 3', async () => {
      const samples = [
        { filename: 'compl.mp3', bitRate: 64, sampleRate: 48000, channels: 1 },
        { filename: 'he_32khz.mp3', sampleRate: 32000, channels: 1 },
        { filename: 'he_44khz.mp3', sampleRate: 44100, channels: 1 },
        { filename: 'he_48khz.mp3', sampleRate: 48000, channels: 1 },
        { filename: 'he_mode.mp3', sampleRate: 44100, channels: 1 },
        { filename: 'hecommon.mp3', bitRate: 128, sampleRate: 44100, channels: 2 },
        { filename: 'si.mp3', bitRate: 64, sampleRate: 44100, channels: 1 },
        { filename: 'si.mp3', bitRate: 64, sampleRate: 44100, channels: 1 },
        { filename: 'si_huff.mp3', bitRate: 64, sampleRate: 44100, channels: 1 },
        { filename: 'sin1k0db.mp3', bitRate: 128, sampleRate: 44100, channels: 2 }
      ];

      for (const sample of samples) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, 'layer3', sample.filename), { duration: true });
        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, `'${sample.filename}' format.codec`).toBe('MPEG 1 Layer 3');
        if (sample.bitRate) {
          expect(format.bitrate, `'${sample.filename}' format.bitrate`).toBe(sample.bitRate * 1000);
        }
        expect(format.sampleRate, `'${sample.filename}' format.sampleRate`).toBe(sample.sampleRate);
        expect(format.numberOfChannels, `'${sample.filename}' format.channels`).toBe(sample.channels);
      }
    });
  });

  it('should handle audio-frame-header-bug', async () => {
    const filePath = path.join(samplePath, 'mp3/audio-frame-header-bug.mp3');

    const result = await mm.parseFile(filePath, { duration: true });
    expect(result.format.duration!).closeTo(durationSleepAwayMp3, 1 / 10);
  });

  // The audio is preceded by junk, in which a few bytes read as an ADTS frame
  it.each(['Sleep Away.mp3', "07 - I'm Cool.mp3"])(
    'does not take the profile of a false ADTS sync for that of the MPEG audio: %s',
    async sample => {
      for (const options of [{}, { duration: true }]) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, sample), options);
        expect(format.codec).toBe('MPEG 1 Layer 3');
        expect(format.codecProfile ?? '').not.toContain('AAC');
        expect(format.trackInfo[0].codecProfile ?? '').not.toContain('AAC');
      }
    }
  );

  it('should be able to parse: Sleep Away.mp3', async () => {
    const filePath = path.join(mp3SamplePath, 'Sleep Away.mp3');

    const metadata = await mm.parseFile(filePath, { duration: true });
    const { format, common } = metadata;

    expect(format.container, 'format.container').toStrictEqual('MPEG');
    expect(format.codec, 'format.codec').toStrictEqual('MPEG 1 Layer 3');
    expect(format.sampleRate, 'format.sampleRate').toBe(44100);
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);

    expect(common.title).toBe('Sleep Away');
    expect(common.artist).toBe('Bob Acri');
    expect(common.composers).toStrictEqual(['Robert R. Acri']);
    expect(common.genres).toStrictEqual(['Jazz']);

    expect(common.picture!.length, 'should contain the cover').toBe(1);
    const picture = common.picture![0];
    expect(picture.description).toBe('thumbnail');
    expect(picture.format).toBe('image/jpeg');
    expect(picture.data.length).toBe(27852);
  });

  // https://github.com/Borewit/music-metadata/issues/381
  it('should be able to handle empty ID3v2 tag', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-381.mp3');

    const { format } = await mm.parseFile(filePath);

    expect(format.container, 'format.container').toStrictEqual('MPEG');
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
  });

  // https://github.com/Borewit/music-metadata/issues/398
  it('Handle empty picture tag', async () => {
    const filePath = path.join(mp3SamplePath, 'empty-picture-tag.mp3');

    const { format, common, quality } = await mm.parseFile(filePath);
    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
    expect(common.title, 'common.title').toBe('Frankie And Johnny');
    expect(common.artist, 'common.artist').toBe('Sam Cooke');
    expect(common.album, 'common.album,').toBe('Greatest Hits');
    expect(common.trackNumber, 'common.track,').toStrictEqual(21);
    expect(common.year, 'common.year,').toStrictEqual(1998);
    expect(common.picture, 'common.picturh').toBeUndefined();
    expect(quality.warnings, 'quality.warnings includes Empty picture tag found').toEqual(
      expect.arrayContaining([{ message: 'Empty picture tag found' }])
    );
  });

  // https://github.com/Borewit/music-metadata/issues/979
  it('Handle odd number of octets for 16 bit unicide string', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-979.mp3'); // TLEN as invalid encode 16 bit unicode string

    const { format, common, quality } = await mm.parseFile(filePath, { duration: true });
    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');

    expect(common.title, 'common.title').toBe('Minnie & Me');
    expect(common.artist, 'common.artist').toBe('Alexander Hacke');
    expect(common.album, 'common.album').toBe('Sanctuary');
    expect(common.year, 'common.year').toBe(2005);

    expect(quality.warnings, 'Warning on invalid TLEN field').toEqual(
      expect.arrayContaining([
        {
          message:
            'id3v2.3 type=TLEN header has invalid string value: Expected even number of octets for 16-bit unicode string'
        }
      ])
    );
  });

  // https://github.com/Borewit/music-metadata/issues/430
  it('Handle preceding ADTS frame with (invalid) frame length of 0 bytes', async () => {
    const filePath = path.join(mp3SamplePath, 'adts-0-frame.mp3');

    const { format, common } = await mm.parseFile(filePath, { duration: true });

    await mm.parseFile(filePath);

    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
    expect(format.codecProfile, 'format.codecProfile').toBe('V2');
    expect(format.tool, 'format.tool').toBe('LAME 3.97b');
    expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);

    expect(common.title, 'common.title').toBe('Jan Pillemann Otze');
    expect(common.artist, 'common.artist').toBe('Mickie Krause');
    expect(format.duration!, 'format.duration').closeTo(217.86, 0.005);
  });

  it('Able to handle corrupt LAME header', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-554.mp3');

    const { format, quality } = await mm.parseFile(filePath, { duration: true });

    expect(format.container, 'format.container').toBe('MPEG');
    expect(format.codec, 'format.codec').toBe('MPEG 2 Layer 3');
    expect(format.duration!, 'format.duration').closeTo(817.92, 1 / 200);
    expect(format.sampleRate, 'format.sampleRate').toBe(22050);

    expect(quality.warnings, "quality.warnings includes: 'Corrupt LAME header'").toEqual(
      expect.arrayContaining([{ message: 'Corrupt LAME header' }])
    );
  });

  describe('should handle incomplete MP3 file', () => {
    const filePath = path.join(samplePath, 'mp3/incomplete.mp3');

    function checkFormat(format: mm.IFormat) {
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
      expect(format.duration!, 'format.duration').closeTo(61.73, 1 / 100);
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 2 Layer 3');
      expect(format.lossless, 'format.lossless').toBe(false);
      expect(format.sampleRate, 'format.sampleRate = 44.1 kHz').toBe(22050);
      expect(format.bitrate, 'format.bitrate = 128 kbit/sec').toBe(64000);
      expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    }

    it('should decode from a file', async () => {
      const metadata = await mm.parseFile(filePath);
      checkFormat(metadata.format);
    });
  });

  describe('Duration', () => {
    describe('Duration flag behaviour', () => {
      describe('MP3/CBR without Xing header', () => {
        const filePath = path.join(mp3SamplePath, 'Sleep Away.mp3');

        describe('duration=false', () => {
          for (const parser of Parsers) {
            it(parser.description, async () => {
              const { format } = await parser.parse(filePath, 'audio/mpeg', { duration: false });
              expect(format.duration, "Don't expect a duration").toBeUndefined();
            });
          }
        });

        describe('duration=true', { timeout: 15000 }, () => {
          for (const parser of Parsers) {
            it(parser.description, async () => {
              const { format } = await parser.parse(filePath, 'audio/mpeg', { duration: true });
              expect(format.duration!, 'Expect a duration').closeTo(durationSleepAwayMp3, 1 / 10);
              expect(format.numberOfSamples, 'format.numberOfSamples').toBe(8831232);
            });
          }
        });
      });
    });

    describe('CBR with ID3v2 and APEv2 tags (GH-56)', () => {
      /* --------------------------------------------------------
       TAG headers:
        - ID3v2.3 at position 0, length is 191 bytes
        - APE v2.0 at position 5973245, length is 206 bytes

       MPEG-length:	   5973054
       Sample-rate:	     44100
       frame_size:	       417
       Samples per frame	1152

       No errors found in file.

       Summary:
       ===============
       Total number of frames: 14291, unpadded: 584, padded: 13707
       File is CBR. Bitrate of each frame is 128 kbps.
       Exact length: 06:13

       Audacity:   16463232
       Previous single-frame-size estimate: 16462080
       --------------------------------------------------------*/

      const filePath = path.join(samplePath, 'mp3/regress-GH-56.mp3');

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const { format } = await parser.parse(filePath, 'audio/mpeg');
          const expectedTags = parser.randomRead ? ['ID3v2.3', 'APEv2'] : ['ID3v2.3'];
          expect(format.tagTypes, 'format.tagTypes').toStrictEqual(expectedTags);
          expect(format.sampleRate, 'format.sampleRate').toBe(44100);
          expect(format.duration, 'format.duration').toBe(16463232 / format.sampleRate);
        });
      }
    });

    describe('Duration from all MPEG frames', () => {
      it('should decode id3v2-duration-allframes', async () => {
        /**
         * Audacity:         64512 samples (counts 56 frames??)
         * ---------------------------
         * MPEG-length:	     47647
         * Sample-rate:	     44100
         * frame_size:	       835
         * Samples per frame	1152
         *
         * Summary:
         * ===============
         * Total number of frames: 57, unpadded: 5, padded: 52
         * File is CBR. Bitrate of each frame is 256 kbps.
         * Exact length: 00:01
         */
        const filePath = path.join(samplePath, 'mp3/id3v2-duration-allframes.mp3');

        function checkFormat(format) {
          expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3']);
          expect(format.bitrate, 'format.bitrate').toBe(256000);
          expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
          expect(format.sampleRate, 'format.sampleRate').toBe(44100);
          expect(format.duration, 'format.duration (test duration=true)').toBe((57 * 1152) / format.sampleRate);
          expect(format.container, 'format.container').toBe('MPEG');
          expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
          expect(format.tool, 'format.tool').toBe('LAME 3.98.4');
        }

        function checkCommon(common) {
          expect(common.title, 'common.album').toBe('Turkish Rondo');
          expect(common.album, 'common.title').toBe('Piano Classics');
          expect(common.year, 'common.year').toBe(0);
          expect(common.artist, 'common.artist').toStrictEqual('Aubrey Hilliard');
          expect(common.composers, 'common.composer').toStrictEqual(['Mozart']);
          expect(common.trackNumber, 'common.track').toStrictEqual(1);
          expect(common.genres, 'common.genre').toStrictEqual(['Classical']);
          expect(common.discNumber, 'common.disk').toBeUndefined();
          expect(common.picture, 'common.picture').toStrictEqual(undefined);
        }

        const result = await mm.parseFile(filePath, { duration: true });
        checkFormat(result.format);
        checkCommon(result.common);
      });
    });
  });

  describe('MP3 with APEv2 footer header', () => {
    it('should retain APEv2 tags when tokenizer options are omitted', async () => {
      const tokenizer = await fromFile(path.join(mp3SamplePath, 'APEv2+Lyrics3v2.mp3'));
      try {
        const metadata = await mm.parseFromTokenizer(tokenizer);
        expect(metadata.format.tagTypes).toContain('APEv2');
        expect(mm.orderTags(metadata.native.APEv2).REPLAYGAIN_TRACK_GAIN).toStrictEqual(['+0.540000 dB']);
        expect(metadata.common.replayGainTrackGain!.dB).closeTo(0.54, 0.000001);
      } finally {
        await tokenizer.close();
      }
    });

    it('should be able to parse APEv2 header', async () => {
      const filePath = path.join(samplePath, 'mp3/issue_56.mp3');

      const metadata = await mm.parseFile(filePath);
      expect(metadata.format.container).toBe('MPEG');
      expect(metadata.format.tagTypes).toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']);
    });

    it('should be able to parse APEv1 header"', async () => {
      const filePath = path.join(mp3SamplePath, 'issue-362.apev1.mp3');

      const { format, common } = await mm.parseFile(filePath, { duration: true });

      expect(format.container, 'format.container').toStrictEqual('MPEG');

      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']);

      expect(common.title, 'common.artist').toBe("Do They Know It's Christmas?");
      expect(common.artist, 'common.artist').toBe('Band Aid');
      expect(common.artist, 'common.artists').toBe('Band Aid');
      expect(common.artists, 'a display credit is not an artist list').toBeUndefined();
      expect(common.album, 'common.album').toBe("Now That's What I Call Xmas");
      expect(common.year, 'common.year').toBe(2006);
      expect(common.comments, 'common.comment').toStrictEqual([
        { text: 'TunNORM' },
        { text: ' 0000080E 00000AA9 00002328 000034F4 0002BF65 0002BF4E 000060AC 0000668F 0002BF4E 00033467' }
      ]);
      expect(common.genres, 'common.genre').toStrictEqual(['General Holiday']);
      expect(common.trackNumber, 'common.track.no').toStrictEqual(2);
    });

    it('should be able to parse APEv2 header followed by a Lyrics3v2 header', async () => {
      const filePath = path.join(mp3SamplePath, 'APEv2+Lyrics3v2.mp3');

      const metadata = await mm.parseFile(filePath);
      expect(metadata.format.container).toBe('MPEG');
      expect(metadata.format.tagTypes).toStrictEqual(['ID3v2.3', 'APEv2', 'ID3v1']);

      const ape = mm.orderTags(metadata.native.APEv2);
      expect(ape.MP3GAIN_MINMAX).toStrictEqual(['131,189']);
      expect(ape.REPLAYGAIN_TRACK_GAIN).toStrictEqual(['+0.540000 dB']);
      expect(ape.REPLAYGAIN_TRACK_PEAK).toStrictEqual(['0.497886']);
      expect(ape.MP3GAIN_UNDO).toStrictEqual(['+004,+004,N']);
    });
  });

  describe('Handle Xing header', () => {
    describe('CRC-protected first frame', () => {
      // Encoded with libmp3lame 3.100: 0.1 seconds of 440 Hz stereo audio at 44.1 kHz.
      // Xing/Info remains at byte 36, including when the first frame has a two-byte CRC.
      for (const [tag, profile] of [
        ['info', 'CBR'],
        ['xing', 'V4']
      ]) {
        describe(`${tag} header`, () => {
          for (const parser of Parsers) {
            it(parser.description, async () => {
              const filePath = path.join(mp3SamplePath, `crc-${tag}.mp3`);
              const { format, quality } = await parser.parse(filePath, 'audio/mpeg');

              expect(format.codec).toBe('MPEG 1 Layer 3');
              expect(format.codecProfile).toBe(profile);
              expect(format.sampleRate).toBe(44100);
              expect(format.numberOfChannels).toBe(2);
              expect(format.tool).toBe('LAME 3.100');
              expect(format.duration).toBe((5 * 1152) / 44100);
              expect(quality.warnings).toHaveLength(0);
            });
          }
        });
      }
    });

    it('Handle Xing header, without LAME extension', async () => {
      const filePath = path.join(mp3SamplePath, 'Solace.mp3');
      const { format } = await mm.parseFile(filePath, { duration: true });
      expect(format.container, 'format.container').toBe('MPEG');
      expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual(['ID3v2.3', 'ID3v1']);
    });

    describe('Lame extension', () => {
      it('track peak', async () => {
        const filePath = path.join(mp3SamplePath, 'lame-peak.mp3');
        const { format } = await mm.parseFile(filePath, { duration: true });

        expect(format.container, 'format.container').toBe('MPEG');
        expect(format.codec, 'format.codec').toBe('MPEG 1 Layer 3');
        expect(format.codecProfile, 'format.codecProfile').toBe('CBR');
        expect(format.tool, 'format.tool').toBe('LAME 3.99r');
        expect(format.trackPeakLevel!, 'format.trackPeakLevel').closeTo(0.21857, 5 / 1000000);
        expect(format.trackGain, 'format.trackGain').toBe(6.8);
        expect(format.albumGain, 'format.albumGain').toBeUndefined();
      });
    });

    it('Handle invalid LAME version', async () => {
      const filePath = path.join(mp3SamplePath, 'issue-828.mp3');

      const { format } = await mm.parseFile(filePath);

      expect(format.container).toBe('MPEG');
      expect(format.codec).toBe('MPEG 1 Layer 3');
      expect(format.tool).toBe('LAME ZyK! ');
    });
  });

  describe('Expect format.numberOfSamples', async () => {
    for (const durationFlag of [false, true]) {
      it(`duration=${durationFlag}`, async () => {
        const filePath = path.join(mp3SamplePath, 'lame-peak.mp3');
        const { format } = await mm.parseFile(filePath, { duration: durationFlag });

        expect(format.container).toBe('MPEG');
        expect(format.codec, '(format.codec').toBe('MPEG 1 Layer 3');
        expect(format.numberOfSamples, 'format.numberOfSamples').toBe(5760);
      });
    }
  });

  it('should parse id3v2 Chapters', async () => {
    const filePath = path.join(mp3SamplePath, 'chapters.mp3');

    const { format, common } = await mm.parseFile(filePath, { includeChapters: true });

    expect(format.container).toBe('MPEG');
    expect(format.codec).toBe('MPEG 2 Layer 3');
    expect(common.artist, 'common.artist').toBe('Borewit');

    expect(format.chapters, 'format.chapters').toBeDefined();
    expect(format.chapters.length, 'format.chapters.length').toBe(3);
    expect(format.chapters[0].title, 'format.chapters[0].title').toBe('Introduction');
    expect(format.chapters[0].url, 'format.chapters[0].url').toStrictEqual({
      url: 'https://github.com/Borewit/music-metadata',
      description: ''
    });
    expect(format.chapters[0].image, 'format.chapters[0].image,').toBeDefined();
    expect(format.chapters[0].image.data.length, 'format.chapters[0].image.data.length').toBe(689);
    expect(format.chapters[0].start, 'format.chapters[0].start').toBe(0);
    expect(format.chapters[0].end, 'format.chapters[0].end').toBe(1.0);
    expect(format.chapters[0].sampleOffset, 'format.chapters[0].sampleOffset').toBeUndefined();
  });
});
