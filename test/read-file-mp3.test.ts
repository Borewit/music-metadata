import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromFile } from 'strtok3';
import { assert } from 'vitest';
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
          parse: async (_skip: () => void, filePath: string) => {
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
        it(`${kind} gain/peak values (${parser.description})`, async context => {
          const metadata = await parser.parse(
            () => context.skip(),
            path.join(mp3SamplePath, `replaygain-ape-${kind}.mp3`),
            'audio/mpeg',
            { duration: true }
          );
          const readsApe = 'randomRead' in parser && parser.randomRead === true;
          assert.equal(metadata.common.title, 'ReplayGain fallback tone');
          assert.equal(metadata.format.codec, 'MPEG 1 Layer 3');
          assert.equal(metadata.format.sampleRate, 44100);
          assert.equal(metadata.format.numberOfChannels, 2);
          assert.equal(metadata.format.numberOfSamples, 14976);
          for (const [index, id] of ids.entries()) {
            const expected =
              kind === 'invalid-only' ? undefined : kind === 'valid' && readsApe ? apeRatios[index] : id3Ratios[index];
            assert.deepEqual(metadata.common[commonIds[index]], expected, id);
            const id3 = metadata.native['ID3v2.4'].find(tag => tag.id === `TXXX:${id.toUpperCase()}`);
            if (kind === 'invalid-only') {
              assert.isUndefined(id3);
            } else {
              assert.equal(id3?.value, id3Values[index]);
            }
          }
          if (readsApe) {
            assert.deepEqual(
              metadata.native.APEv2,
              ids.map((id, index) => ({
                id: id.toUpperCase(),
                value: (kind === 'valid' ? validApeValues : invalidApeValues)[index]
              }))
            );
          } else {
            assert.isUndefined(metadata.native.APEv2);
          }
          assert.deepEqual(
            metadata.quality.warnings,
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
        it(`recovers after ${length} bytes following ID3 (${parser.description})`, async context => {
          const metadata = await parser.parse(
            () => context.skip(),
            path.join(mp3SamplePath, `leading-junk-${length}.mp3`),
            'audio/mpeg',
            { duration: true }
          );
          assert.equal(metadata.common.title, 'TagLib parity tone');
          assert.equal(metadata.format.container, 'MPEG');
          assert.equal(metadata.format.codec, 'MPEG 1 Layer 3');
          assert.equal(metadata.format.sampleRate, 44100);
          assert.equal(metadata.format.numberOfChannels, 2);
          assert.equal(metadata.format.bitrate, 128000);
          assert.equal(metadata.format.numberOfSamples, 14976);
          assert.equal(metadata.format.duration, 14976 / 44100);
          assert.isEmpty(metadata.quality.warnings);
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
        assert.equal(metadata.common.title, 'TagLib parity tone');
        assert.equal(metadata.format.codec, 'MPEG 1 Layer 3');
        assert.equal(metadata.format.numberOfSamples, 14976);
        assert.equal(metadata.format.duration, 14976 / 44100);
        assert.isEmpty(metadata.quality.warnings);
      } finally {
        stream.destroy();
      }
    });
  });

  it('should handle MP3 without any tags', async () => {
    const filePath = path.join(mp3SamplePath, 'notags.mp3');
    const { format, native } = await mm.parseFile(filePath, { includeChapters: true });
    assert.strictEqual(format.container, 'MPEG');
    assert.strictEqual(format.codec, 'MPEG 2 Layer 3');
    assert.strictEqual(Object.keys(native).length, 0, 'Should be empty');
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
        assert.strictEqual(format.container, 'MPEG', 'format.container');
        assert.strictEqual(format.codec, 'MPEG 1 Layer 1', `'${sample.filename}' format.codec`);
        assert.strictEqual(format.bitrate, sample.bitRate * 1000, `'${sample.filename}' format.bitrate`);
        assert.strictEqual(format.sampleRate, sample.sampleRate, `'${sample.filename}' format.sampleRate`);
        assert.strictEqual(format.numberOfChannels, sample.channels, `'${sample.filename}' format.channels`);
        assert.isTrue(format.hasAudio, 'format.hasAudio');
        assert.isFalse(format.hasVideo, 'format.hasVideo');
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
        assert.strictEqual(format.container, 'MPEG', 'format.container');
        assert.strictEqual(format.codec, 'MPEG 1 Layer 2', `'${sample.filename}' format.codec`);
        assert.strictEqual(format.bitrate, sample.bitRate * 1000, `'${sample.filename}' format.bitrate`);
        assert.strictEqual(format.sampleRate, sample.sampleRate, `'${sample.filename}' format.sampleRate`);
        assert.strictEqual(format.numberOfChannels, sample.channels, `'${sample.filename}' format.channels`);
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
        assert.strictEqual(format.container, 'MPEG', 'format.container');
        assert.strictEqual(format.codec, 'MPEG 1 Layer 3', `'${sample.filename}' format.codec`);
        if (sample.bitRate) {
          assert.strictEqual(format.bitrate, sample.bitRate * 1000, `'${sample.filename}' format.bitrate`);
        }
        assert.strictEqual(format.sampleRate, sample.sampleRate, `'${sample.filename}' format.sampleRate`);
        assert.strictEqual(format.numberOfChannels, sample.channels, `'${sample.filename}' format.channels`);
      }
    });
  });

  it('should handle audio-frame-header-bug', async () => {
    const filePath = path.join(samplePath, 'mp3/audio-frame-header-bug.mp3');

    const result = await mm.parseFile(filePath, { duration: true });
    assert.approximately(result.format.duration!, durationSleepAwayMp3, 1 / 10);
  });

  // The audio is preceded by junk, in which a few bytes read as an ADTS frame
  it.each(['Sleep Away.mp3', "07 - I'm Cool.mp3"])(
    'does not take the profile of a false ADTS sync for that of the MPEG audio: %s',
    async sample => {
      for (const options of [{}, { duration: true }]) {
        const { format } = await mm.parseFile(path.join(mp3SamplePath, sample), options);
        assert.strictEqual(format.codec, 'MPEG 1 Layer 3');
        assert.notInclude(format.codecProfile ?? '', 'AAC');
        assert.notInclude(format.trackInfo[0].codecProfile ?? '', 'AAC');
      }
    }
  );

  it('should be able to parse: Sleep Away.mp3', () => {
    const filePath = path.join(mp3SamplePath, 'Sleep Away.mp3');

    return mm.parseFile(filePath, { duration: true }).then(metadata => {
      const { format, common } = metadata;

      assert.deepEqual(format.container, 'MPEG', 'format.container');
      assert.deepEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
      assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
      assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');

      assert.strictEqual(common.title, 'Sleep Away');
      assert.strictEqual(common.artist, 'Bob Acri');
      assert.deepEqual(common.composers, ['Robert R. Acri']);
      assert.deepEqual(common.genres, ['Jazz']);

      assert.strictEqual(common.picture!.length, 1, 'should contain the cover');
      const picture = common.picture![0];
      assert.strictEqual(picture.description, 'thumbnail');
      assert.strictEqual(picture.format, 'image/jpeg');
      assert.strictEqual(picture.data.length, 27852);
    });
  });

  // https://github.com/Borewit/music-metadata/issues/381
  it('should be able to handle empty ID3v2 tag', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-381.mp3');

    const { format } = await mm.parseFile(filePath);

    assert.deepEqual(format.container, 'MPEG', 'format.container');
    assert.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.tagTypes');
  });

  // https://github.com/Borewit/music-metadata/issues/398
  it('Handle empty picture tag', async () => {
    const filePath = path.join(mp3SamplePath, 'empty-picture-tag.mp3');

    const { format, common, quality } = await mm.parseFile(filePath);
    assert.strictEqual(format.container, 'MPEG', 'format.container');
    assert.strictEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
    assert.strictEqual(common.title, 'Frankie And Johnny', 'common.title');
    assert.strictEqual(common.artist, 'Sam Cooke', 'common.artist');
    assert.strictEqual(common.album, 'Greatest Hits', 'common.album,');
    assert.deepEqual(common.trackNumber, 21, 'common.track,');
    assert.deepEqual(common.year, 1998, 'common.year,');
    assert.isUndefined(common.picture, 'common.picturh');
    assert.includeDeepMembers(
      quality.warnings,
      [{ message: 'Empty picture tag found' }],
      'quality.warnings includes Empty picture tag found'
    );
  });

  // https://github.com/Borewit/music-metadata/issues/979
  it('Handle odd number of octets for 16 bit unicide string', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-979.mp3'); // TLEN as invalid encode 16 bit unicode string

    const { format, common, quality } = await mm.parseFile(filePath, { duration: true });
    assert.strictEqual(format.container, 'MPEG', 'format.container');
    assert.strictEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');

    assert.strictEqual(common.title, 'Minnie & Me', 'common.title');
    assert.strictEqual(common.artist, 'Alexander Hacke', 'common.artist');
    assert.strictEqual(common.album, 'Sanctuary', 'common.album');
    assert.strictEqual(common.year, 2005, 'common.year');

    assert.includeDeepMembers(
      quality.warnings,
      [
        {
          message:
            'id3v2.3 type=TLEN header has invalid string value: Expected even number of octets for 16-bit unicode string'
        }
      ],
      'Warning on invalid TLEN field'
    );
  });

  // https://github.com/Borewit/music-metadata/issues/430
  it('Handle preceding ADTS frame with (invalid) frame length of 0 bytes', async () => {
    const filePath = path.join(mp3SamplePath, 'adts-0-frame.mp3');

    const { format, common } = await mm.parseFile(filePath, { duration: true });

    await mm.parseFile(filePath);

    assert.strictEqual(format.container, 'MPEG', 'format.container');
    assert.strictEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
    assert.strictEqual(format.codecProfile, 'V2', 'format.codecProfile');
    assert.strictEqual(format.tool, 'LAME 3.97b', 'format.tool');
    assert.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.tagTypes');

    assert.strictEqual(common.title, 'Jan Pillemann Otze', 'common.title');
    assert.strictEqual(common.artist, 'Mickie Krause', 'common.artist');
    assert.approximately(format.duration!, 217.86, 0.005, 'format.duration');
  });

  it('Able to handle corrupt LAME header', async () => {
    const filePath = path.join(mp3SamplePath, 'issue-554.mp3');

    const { format, quality } = await mm.parseFile(filePath, { duration: true });

    assert.strictEqual(format.container, 'MPEG', 'format.container');
    assert.strictEqual(format.codec, 'MPEG 2 Layer 3', 'format.codec');
    assert.approximately(format.duration!, 817.92, 1 / 200, 'format.duration');
    assert.strictEqual(format.sampleRate, 22050, 'format.sampleRate');

    assert.includeDeepMembers(
      quality.warnings,
      [{ message: 'Corrupt LAME header' }],
      "quality.warnings includes: 'Corrupt LAME header'"
    );
  });

  describe('should handle incomplete MP3 file', () => {
    const filePath = path.join(samplePath, 'mp3/incomplete.mp3');

    function checkFormat(format: mm.IFormat) {
      assert.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.tagTypes');
      assert.approximately(format.duration!, 61.73, 1 / 100, 'format.duration');
      assert.strictEqual(format.container, 'MPEG', 'format.container');
      assert.strictEqual(format.codec, 'MPEG 2 Layer 3', 'format.codec');
      assert.strictEqual(format.lossless, false, 'format.lossless');
      assert.strictEqual(format.sampleRate, 22050, 'format.sampleRate = 44.1 kHz');
      assert.strictEqual(format.bitrate, 64000, 'format.bitrate = 128 kbit/sec');
      assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels 2 (stereo)');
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
          Parsers.forEach(parser => {
            it(parser.description, async context => {
              const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg', { duration: false });
              assert.isUndefined(format.duration, "Don't expect a duration");
            });
          });
        });

        describe('duration=true', { timeout: 15000 }, () => {
          Parsers.forEach(parser => {
            it(parser.description, async context => {
              const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg', { duration: true });
              assert.approximately(format.duration!, durationSleepAwayMp3, 1 / 10, 'Expect a duration');
              assert.strictEqual(format.numberOfSamples, 8831232, 'format.numberOfSamples');
            });
          });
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

      Parsers.forEach(parser => {
        it(parser.description, async context => {
          const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg');
          const expectedTags = parser.randomRead ? ['ID3v2.3', 'APEv2'] : ['ID3v2.3'];
          assert.deepEqual(format.tagTypes, expectedTags, 'format.tagTypes');
          assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
          assert.strictEqual(format.duration, 16463232 / format.sampleRate, 'format.duration');
        });
      });

      it('_parseFile', async context => {
        const parser = Parsers[0];
        const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg');
        const expectedTags = parser.randomRead ? ['ID3v2.3', 'APEv2'] : ['ID3v2.3'];
        assert.deepEqual(format.tagTypes, expectedTags, 'format.tagTypes');
        assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
        assert.strictEqual(format.duration, 16463232 / format.sampleRate, 'format.duration');
      });

      it('debug single', async context => {
        const parser = Parsers[3];
        const { format } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg');
        const expectedTags = parser.randomRead ? ['ID3v2.3', 'APEv2'] : ['ID3v2.3'];
        assert.deepEqual(format.tagTypes, expectedTags, 'format.tagTypes');
        assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
        assert.strictEqual(format.duration, 16463232 / format.sampleRate, 'format.duration');
      });
    });

    describe('Duration from all MPEG frames', () => {
      it('should decode id3v2-duration-allframes', () => {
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
          assert.deepEqual(format.tagTypes, ['ID3v2.3'], 'format.tagTypes');
          assert.strictEqual(format.bitrate, 256000, 'format.bitrate');
          assert.strictEqual(format.numberOfChannels, 2, 'format.numberOfChannels');
          assert.strictEqual(format.sampleRate, 44100, 'format.sampleRate');
          assert.strictEqual(format.duration, (57 * 1152) / format.sampleRate, 'format.duration (test duration=true)');
          assert.strictEqual(format.container, 'MPEG', 'format.container');
          assert.strictEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
          assert.strictEqual(format.tool, 'LAME 3.98.4', 'format.tool');
        }

        function checkCommon(common) {
          assert.strictEqual(common.title, 'Turkish Rondo', 'common.album');
          assert.strictEqual(common.album, 'Piano Classics', 'common.title');
          assert.strictEqual(common.year, 0, 'common.year');
          assert.deepEqual(common.artist, 'Aubrey Hilliard', 'common.artist');
          assert.deepEqual(common.composers, ['Mozart'], 'common.composer');
          assert.deepEqual(common.trackNumber, 1, 'common.track');
          assert.deepEqual(common.genres, ['Classical'], 'common.genre');
          assert.isUndefined(common.discNumber, 'common.disk');
          assert.deepEqual(common.picture, undefined, 'common.picture');
        }

        return mm.parseFile(filePath, { duration: true }).then(result => {
          checkFormat(result.format);
          checkCommon(result.common);
        });
      });
    });
  });

  describe('MP3 with APEv2 footer header', () => {
    it('should retain APEv2 tags when tokenizer options are omitted', async () => {
      const tokenizer = await fromFile(path.join(mp3SamplePath, 'APEv2+Lyrics3v2.mp3'));
      try {
        const metadata = await mm.parseFromTokenizer(tokenizer);
        assert.include(metadata.format.tagTypes, 'APEv2');
        assert.deepEqual(mm.orderTags(metadata.native.APEv2).REPLAYGAIN_TRACK_GAIN, ['+0.540000 dB']);
        assert.closeTo(metadata.common.replayGainTrackGain!.dB, 0.54, 0.000001);
      } finally {
        await tokenizer.close();
      }
    });

    it('should be able to parse APEv2 header', async () => {
      const filePath = path.join(samplePath, 'mp3/issue_56.mp3');

      const metadata = await mm.parseFile(filePath);
      assert.strictEqual(metadata.format.container, 'MPEG');
      assert.deepEqual(metadata.format.tagTypes, ['ID3v2.3', 'APEv2', 'ID3v1']);
    });

    it('should be able to parse APEv1 header"', async () => {
      const filePath = path.join(mp3SamplePath, 'issue-362.apev1.mp3');

      const { format, common } = await mm.parseFile(filePath, { duration: true });

      assert.deepEqual(format.container, 'MPEG', 'format.container');

      assert.deepEqual(format.tagTypes, ['ID3v2.3', 'APEv2', 'ID3v1'], 'format.tagTypes');

      assert.strictEqual(common.title, "Do They Know It's Christmas?", 'common.artist');
      assert.strictEqual(common.artist, 'Band Aid', 'common.artist');
      assert.strictEqual(common.artist, 'Band Aid', 'common.artists');
      assert.isUndefined(common.artists, 'a display credit is not an artist list');
      assert.strictEqual(common.album, "Now That's What I Call Xmas", 'common.album');
      assert.strictEqual(common.year, 2006, 'common.year');
      assert.deepEqual(
        common.comments,
        [
          { text: 'TunNORM' },
          { text: ' 0000080E 00000AA9 00002328 000034F4 0002BF65 0002BF4E 000060AC 0000668F 0002BF4E 00033467' }
        ],
        'common.comment'
      );
      assert.deepEqual(common.genres, ['General Holiday'], 'common.genre');
      assert.deepEqual(common.trackNumber, 2, 'common.track.no');
    });

    it('should be able to parse APEv2 header followed by a Lyrics3v2 header', async () => {
      const filePath = path.join(mp3SamplePath, 'APEv2+Lyrics3v2.mp3');

      const metadata = await mm.parseFile(filePath);
      assert.strictEqual(metadata.format.container, 'MPEG');
      assert.deepEqual(metadata.format.tagTypes, ['ID3v2.3', 'APEv2', 'ID3v1']);

      const ape = mm.orderTags(metadata.native.APEv2);
      assert.deepEqual(ape.MP3GAIN_MINMAX, ['131,189']);
      assert.deepEqual(ape.REPLAYGAIN_TRACK_GAIN, ['+0.540000 dB']);
      assert.deepEqual(ape.REPLAYGAIN_TRACK_PEAK, ['0.497886']);
      assert.deepEqual(ape.MP3GAIN_UNDO, ['+004,+004,N']);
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
          Parsers.forEach(parser => {
            it(parser.description, async context => {
              const filePath = path.join(mp3SamplePath, `crc-${tag}.mp3`);
              const { format, quality } = await parser.parse(() => context.skip(), filePath, 'audio/mpeg');

              assert.strictEqual(format.codec, 'MPEG 1 Layer 3');
              assert.strictEqual(format.codecProfile, profile);
              assert.strictEqual(format.sampleRate, 44100);
              assert.strictEqual(format.numberOfChannels, 2);
              assert.strictEqual(format.tool, 'LAME 3.100');
              assert.strictEqual(format.duration, (5 * 1152) / 44100);
              assert.isEmpty(quality.warnings);
            });
          });
        });
      }
    });

    it('Handle Xing header, without LAME extension', async () => {
      const filePath = path.join(mp3SamplePath, 'Solace.mp3');
      const { format } = await mm.parseFile(filePath, { duration: true });
      assert.strictEqual(format.container, 'MPEG', 'format.container');
      assert.strictEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
      assert.deepEqual(format.tagTypes, ['ID3v2.3', 'ID3v1'], 'format.tagTypes');
    });

    describe('Lame extension', () => {
      it('track peak', async () => {
        const filePath = path.join(mp3SamplePath, 'lame-peak.mp3');
        const { format } = await mm.parseFile(filePath, { duration: true });

        assert.strictEqual(format.container, 'MPEG', 'format.container');
        assert.strictEqual(format.codec, 'MPEG 1 Layer 3', 'format.codec');
        assert.strictEqual(format.codecProfile, 'CBR', 'format.codecProfile');
        assert.strictEqual(format.tool, 'LAME 3.99r', 'format.tool');
        assert.approximately(format.trackPeakLevel!, 0.21857, 5 / 1000000, 'format.trackPeakLevel');
        assert.strictEqual(format.trackGain, 6.8, 'format.trackGain');
        assert.isUndefined(format.albumGain, 'format.albumGain');
      });
    });

    it('Handle invalid LAME version', async () => {
      const filePath = path.join(mp3SamplePath, 'issue-828.mp3');

      const { format } = await mm.parseFile(filePath);

      assert.strictEqual(format.container, 'MPEG');
      assert.strictEqual(format.codec, 'MPEG 1 Layer 3');
      assert.strictEqual(format.tool, 'LAME ZyK! ');
    });
  });

  describe('Expect format.numberOfSamples', async () => {
    [false, true].forEach(durationFlag => {
      it(`duration=${durationFlag}`, async () => {
        const filePath = path.join(mp3SamplePath, 'lame-peak.mp3');
        const { format } = await mm.parseFile(filePath, { duration: durationFlag });

        assert.strictEqual(format.container, 'MPEG');
        assert.strictEqual(format.codec, 'MPEG 1 Layer 3', '(format.codec');
        assert.strictEqual(format.numberOfSamples, 5760, 'format.numberOfSamples');
      });
    });
  });

  it('should parse id3v2 Chapters', async () => {
    const filePath = path.join(mp3SamplePath, 'chapters.mp3');

    const { format, common } = await mm.parseFile(filePath, { includeChapters: true });

    assert.strictEqual(format.container, 'MPEG');
    assert.strictEqual(format.codec, 'MPEG 2 Layer 3');
    assert.strictEqual(common.artist, 'Borewit', 'common.artist');

    assert.isDefined(format.chapters, 'format.chapters');
    assert.strictEqual(format.chapters.length, 3, 'format.chapters.length');
    assert.strictEqual(format.chapters[0].title, 'Introduction', 'format.chapters[0].title');
    assert.deepEqual(
      format.chapters[0].url,
      { url: 'https://github.com/Borewit/music-metadata', description: '' },
      'format.chapters[0].url'
    );
    assert.isDefined(format.chapters[0].image, 'format.chapters[0].image,');
    assert.strictEqual(format.chapters[0].image.data.length, 689, 'format.chapters[0].image.data.length');
    assert.strictEqual(format.chapters[0].start, 0, 'format.chapters[0].start');
    assert.strictEqual(format.chapters[0].end, 1.0, 'format.chapters[0].end');
    assert.isUndefined(format.chapters[0].sampleOffset, 'format.chapters[0].sampleOffset');
  });
});
