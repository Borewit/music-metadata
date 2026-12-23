import { Readable } from 'node:stream';
import { parseBuffer, parseStream, UnexpectedFileContentError } from '../lib/index.js';
import { BroadcastAudioExtensionChunk } from '../lib/wav/BwfChunk.js';
import { riffChunk as chunk } from './helpers/wav.js';

function wave(bext: Buffer): Buffer {
  return chunk(
    'RIFF',
    Buffer.concat([
      Buffer.from('WAVE'),
      chunk('bext', bext),
      chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Following title\0'))]))
    ])
  );
}

const fields = [
  'loudnessValue',
  'loudnessRange',
  'maxTruePeakLevel',
  'maxMomentaryLoudness',
  'maxShortTermLoudness'
] as const;

function header(version = 2, values = [-2300, 700, -100, -1800, -2000], length = 602): Buffer {
  const data = Buffer.alloc(length);
  data.writeUInt16LE(version, 346);
  if (length >= 422) {
    for (const [index, value] of values.entries()) {
      data.writeInt16LE(value, 412 + index * 2);
    }
  }
  return data;
}

describe('BWF loudness', () => {
  for (const streamed of [false, true]) {
    it(`decodes all five signed values and preserves the next chunk (stream=${streamed})`, async () => {
      const data = wave(header());
      const metadata = streamed
        ? await parseStream(Readable.from([data], { objectMode: false }), 'audio/wav')
        : await parseBuffer(data, 'audio/wav');
      const tags = Object.fromEntries(metadata.native.exif.map(tag => [tag.id, tag.value]));
      expect(fields.map(field => tags[`bext.${field}`])).toStrictEqual([-2300, 700, -100, -1800, -2000]);
      expect(metadata.common.title).toBe('Following title');
      expect(metadata.common.replayGainTrackGain).toBeUndefined();
    });
  }

  for (const version of [0, 1]) {
    it(`does not interpret reserved version ${version} bytes as loudness`, () => {
      const data = header(version);
      const result = new BroadcastAudioExtensionChunk(data.length).get(data, 0);
      for (const field of fields) {
        expect(result).not.toHaveProperty(field);
      }
    });
    it(`accepts a short historical version ${version} base header`, async () => {
      const metadata = await parseBuffer(wave(header(version, [], 348)), 'audio/wav');
      expect(metadata.common.title).toBe('Following title');
    });
  }

  for (const value of [32767, -32768, -10000, 10000]) {
    it(`omits out-of-range or unused loudness value ${value}`, () => {
      const data = header(2, new Array(5).fill(value));
      const result = new BroadcastAudioExtensionChunk(data.length).get(data, 0);
      for (const field of fields) {
        expect(result).not.toHaveProperty(field);
      }
    });
  }

  it('checks range independently and keeps valid boundary values', () => {
    const data = header(2, [-9999, -1, 9999, 0, -1]);
    const result = new BroadcastAudioExtensionChunk(data.length).get(data, 0);
    expect(result.loudnessValue).toBe(-9999);
    expect(result).not.toHaveProperty('loudnessRange');
    expect(result.maxTruePeakLevel).toBe(9999);
    expect(result.maxMomentaryLoudness).toBe(0);
    expect(result.maxShortTermLoudness).toBe(-1);
  });

  it('respects nonzero input and view offsets', () => {
    const data = Buffer.concat([Buffer.alloc(7), header(), Buffer.alloc(10)]).subarray(3);
    const result = new BroadcastAudioExtensionChunk(602).get(data, 4);
    expect(result.loudnessRange).toBe(700);
    expect(result.maxShortTermLoudness).toBe(-2000);
  });

  for (const length of [0, 347, 348, 412, 420, 421]) {
    it(`rejects a ${length}-byte v2 header without consuming the next chunk`, async () => {
      const data = length >= 348 ? header(2, [], length) : Buffer.alloc(length);
      await expect(parseBuffer(wave(data), 'audio/wav')).rejects.toThrow(UnexpectedFileContentError);
    });
  }
});

describe('BWF origination date', () => {
  it.each([
    ['2017-01-16', '2017-01-16'],
    ['2017:01:16', '2017-01-16'],
    ['2017/01/16', '2017-01-16'],
    ['0000-00-00', undefined],
    ['2017-13-16', undefined],
    ['16-01-2017', undefined],
    ['', undefined]
  ])('reads %j as recording date %j', async (stored, expected) => {
    const bext = header();
    bext.write(stored, 320, 'ascii');
    const { common, native } = await parseBuffer(wave(bext), 'audio/wav');
    expect(common.recordingDate).toBe(expected);
    expect(common.date).toBeUndefined();
    expect(native.exif).toContainEqual({ id: 'bext.originationDate', value: stored });
  });
});
