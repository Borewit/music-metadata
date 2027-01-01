import fs from 'node:fs';
import path from 'node:path';
import { fromBuffer } from 'strtok3';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

const mp4Samples = path.join(samplePath, 'mp4');

describe('Fragmented MPEG-4', () => {
  it('handles a fragmented duration', async () => {
    const filePath = path.join(mp4Samples, 'fragmented-duration.mp4');
    const { format } = await mm.parseFile(filePath, { duration: true });

    expect(format.container, 'format.container').toBe('isom/iso6/iso2/avc1/mp41');
    expect(format.codec, 'format.codec').toBe('MPEG-4/AAC');
    expect(format.duration!, 'format.duration').closeTo(96.98331065759638, 1 / 1000000);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(true);
    expect(format.bitrate!, 'format.bitrate').closeTo(127947, 1 / 2);
  });

  describe('fragment random access index (mfra)', () => {
    const fragmentedDuration = path.join(mp4Samples, 'fragmented-duration.mp4');
    const durations = ({ format }: mm.IAudioMetadata) => ({
      duration: format.duration,
      containerDuration: format.containerDuration,
      tracks: format.trackInfo.map(track => track.duration)
    });

    describe.each([
      'frag_bunny.mp4',
      'fragmented-duration.mp4',
      'fragmented-empty-moov.mp4',
      'fragmented-moov-samples.mp4',
      'fragmented-base-data-offset.m4a',
      'fragmented-sidx.m4a'
    ])('gives the durations of %s, as visiting every fragment does', fileName => {
      const filePath = path.join(mp4Samples, fileName);

      for (const parser of Parsers) {
        it(parser.description, async () => {
          const expected = await mm.parseFile(filePath, { duration: true });
          const actual = await parser.parse(filePath, 'video/mp4');
          expect(actual.format.duration).toBeTypeOf('number');
          expect(durations(actual)).toStrictEqual(durations(expected));
        });
      }
    });

    for (const parser of Parsers) {
      it(`skips fragments only when the input can be read at any position: ${parser.description}`, async () => {
        const { format } = await parser.parse(fragmentedDuration, 'video/mp4');
        const video = format.trackInfo.find(track => track.type === mm.TrackType.video);
        if (parser.randomRead) {
          // The sizes and the number of samples of the skipped fragments are not known
          expect(format.bitrate, 'format.bitrate').toBeUndefined();
          expect(video?.bitrate, 'bitrate of the video track').toBeUndefined();
          expect(video?.video?.frameRate, 'frame rate').toBeUndefined();
        } else {
          expect(format.bitrate as number, 'format.bitrate').closeTo(127947, 1);
          expect(video?.bitrate as number, 'bitrate of the video track').closeTo(1323242, 1);
          expect(video?.video?.frameRate, 'frame rate').toBe(25);
        }
        expect(format.overallBitrate as number, 'format.overallBitrate').closeTo(1453278, 1);
      });
    }

    it('reads a fraction of the movie fragments', async () => {
      const data = fs.readFileSync(path.join(mp4Samples, 'frag_bunny.mp4'));
      const countFragments = async (options: mm.IOptions) => {
        let fragments = 0;
        const tokenizer = fromBuffer(data);
        // The buffer tokenizer also routes readBuffer through peekBuffer.
        const peekBuffer = tokenizer.peekBuffer.bind(tokenizer);
        tokenizer.peekBuffer = async (buffer, readOptions) => {
          const bytesRead = await peekBuffer(buffer, readOptions);
          if (bytesRead === 8 && Buffer.from(buffer.subarray(4, 8)).toString('latin1') === 'moof') {
            ++fragments;
          }
          return bytesRead;
        };
        await mm.parseFromTokenizer(tokenizer, options);
        return fragments;
      };
      expect(await countFragments({ duration: true }), 'every fragment').toBe(93);
      expect(await countFragments({}), 'the first and the last fragments').toBeLessThanOrEqual(12);
      expect(
        await countFragments({ duration: true, estimateDuration: true }),
        'with an estimate asked for'
      ).toBeLessThanOrEqual(12);
    });

    it('visits the skipped fragments when a track does not appear after them', async () => {
      // The audio track of this file is in the first fragment only
      const { format } = await mm.parseFile(path.join(mp4Samples, 'fragmented-moov-samples.mp4'));
      expect(format.bitrate as number, 'format.bitrate').closeTo(33730, 1);
      expect(format.duration as number, 'format.duration').closeTo(2.046484, 1e-5);
      expect(format.containerDuration as number, 'format.containerDuration').closeTo(2.046484, 1e-5);
    });

    describe('visits every fragment when a fragment after the skipped ones has no decode time', () => {
      // Such a fragment continues the timing of the fragment before
      it.each(['frag_bunny.mp4', 'fragmented-duration.mp4', 'fragmented-moov-samples.mp4'])('%s', async fileName => {
        const data = fs.readFileSync(path.join(mp4Samples, fileName));
        const lastFragment = data.lastIndexOf('moof') - 4;
        const end = lastFragment + data.readUInt32BE(lastFragment);
        for (let offset = data.indexOf('tfdt', lastFragment); offset !== -1 && offset < end; ) {
          data.write('free', offset, 'latin1');
          offset = data.indexOf('tfdt', offset + 4);
        }
        const expected = await mm.parseBuffer(data, 'video/mp4', { duration: true });
        const actual = await mm.parseBuffer(data, 'video/mp4');
        expect(actual.format.duration).toBeTypeOf('number');
        expect(durations(actual)).toStrictEqual(durations(expected));
        expect(actual.format.bitrate, 'format.bitrate').toBe(expected.format.bitrate);
      });
    });

    describe('visits every fragment when the index cannot be used', () => {
      const original = fs.readFileSync(fragmentedDuration);
      const indexOffset = original.length - original.readUInt32BE(original.length - 4);

      const cases: [name: string, change: (data: Buffer) => void][] = [
        ['the size in mfro does not lead to mfra', data => data.writeUInt32BE(100, data.length - 4)],
        ['mfro is missing', data => data.write('free', data.length - 12, 'latin1')],
        [
          'mfra holds no tfra',
          data => {
            for (
              let offset = data.indexOf('tfra', indexOffset);
              offset !== -1;
              offset = data.indexOf('tfra', offset + 4)
            ) {
              data.write('free', offset, 'latin1');
            }
          }
        ],
        [
          'an entry does not point to a movie fragment',
          data => {
            // The last entry of the last tfra, version 1: time and moof offset of 8 bytes, 3 numbers of 1 byte
            const entry = data.length - 16 - 19;
            data.writeBigUInt64BE(2000000n, entry + 8); // Within the media data
          }
        ],
        [
          'an entry points to what looks like a movie fragment, within the media data after the first fragment',
          data => {
            const firstFragment = data.indexOf('moof') - 4;
            const target = firstFragment + data.readUInt32BE(firstFragment) + 16;
            data.writeUInt32BE(4, target);
            data.write('moof', target + 4, 'latin1');
            data.writeBigUInt64BE(BigInt(target), data.length - 16 - 19 + 8);
          }
        ],
        [
          'an entry points to what looks like a movie fragment, within the media data after the second fragment',
          data => {
            const firstFragment = data.indexOf('moof') - 4;
            const mediaData = firstFragment + data.readUInt32BE(firstFragment);
            const secondFragment = mediaData + data.readUInt32BE(mediaData);
            expect(data.toString('latin1', secondFragment + 4, secondFragment + 8)).toBe('moof');
            const target = secondFragment + data.readUInt32BE(secondFragment) + 16;
            data.writeUInt32BE(4, target);
            data.write('moof', target + 4, 'latin1');
            data.writeBigUInt64BE(BigInt(target), data.length - 16 - 19 + 8);
          }
        ]
      ];

      it.each(cases)('%s', async (_name, change) => {
        const data = Buffer.from(original);
        change(data);
        const { format } = await mm.parseBuffer(data, 'video/mp4');
        expect(format.bitrate as number, 'format.bitrate').closeTo(127947, 1);
        expect(format.duration as number, 'format.duration').closeTo(96.98331065759638, 1e-6);
      });
    });
  });

  describe('returns video metadata and overall bitrate for fragmented-duration.mp4 (#2701)', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(path.join(mp4Samples, 'fragmented-duration.mp4'), 'video/mp4', {
          duration: true
        });
        const video = format.trackInfo.find(track => track.type === mm.TrackType.video);
        expect(video.duration).closeTo(96.88, 1e-6);
        expect(video.bitrate).closeTo(1323242, 1);
        expect(video.video).toStrictEqual({
          pixelWidth: 720,
          pixelHeight: 1280,
          displayWidth: 720,
          displayHeight: 1280,
          frameRate: 25
        });
        expect(format.containerDuration).closeTo(96.98331065759638, 1e-6);
        expect(format.overallBitrate).closeTo(1453278, 1);
        expect(format.bitrate, 'Audio summary bitrate').closeTo(127947, 1);
      });
    }
  });

  describe('duration of a fragmented file includes the fragments', () => {
    // 2 s of video and 1 s of audio; the movie header covers only the samples in the movie box
    for (const fileName of ['fragmented-moov-samples.mp4', 'fragmented-empty-moov.mp4']) {
      for (const parser of Parsers) {
        it(`${fileName}: ${parser.description}`, async () => {
          const { format } = await parser.parse(path.join(mp4Samples, fileName), 'video/mp4');
          expect(format.duration, 'format.duration').closeTo(2.046484, 1e-5);
          expect(format.containerDuration, 'format.containerDuration').closeTo(2.046484, 1e-5);
        });
      }
    }
  });

  describe('duration of a stream which is joined after its start', () => {
    // The last second of a DASH stream of 2 s: the first fragment starts at 1.02 s
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format } = await parser.parse(path.join(mp4Samples, 'fragmented-starts-at-1.mp4'), 'audio/mp4');
        expect(format.duration, 'format.duration').closeTo(1.024762, 1e-5);
        expect(format.containerDuration, 'format.containerDuration').closeTo(2.04644, 1e-5);
        expect(format.trackInfo[0].duration, 'the duration of the track').closeTo(1.024762, 1e-5);
      });
    }
  });
});
