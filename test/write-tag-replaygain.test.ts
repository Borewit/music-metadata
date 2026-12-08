import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InvalidPatchError, parseBuffer, type TagPatch, updateBuffer } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const sample = (file: string) => readFile(path.join(samplePath, file)).then(data => new Uint8Array(data));

const fields = [
  'REPLAYGAIN_TRACK_GAIN',
  'REPLAYGAIN_TRACK_PEAK',
  'REPLAYGAIN_ALBUM_GAIN',
  'REPLAYGAIN_ALBUM_PEAK',
  'REPLAYGAIN_TRACK_RANGE',
  'REPLAYGAIN_REFERENCE_LOUDNESS'
];

/** The ReplayGain text values of a file, by field name in upper case. */
async function replayGain(data: Uint8Array): Promise<Record<string, string>> {
  const { native } = await parseBuffer(data);
  const values: Record<string, string> = {};
  for (const tags of Object.values(native)) {
    for (const { id, value } of tags) {
      const name = id.replace(/^(TXXX:|----:com\.apple\.iTunes:)/i, '').toUpperCase();
      if (fields.includes(name) && typeof value === 'string') {
        values[name] = value;
      }
    }
  }
  return values;
}

const patch: TagPatch = {
  replayGainTrackGain: { dB: -12, ratio: 10 ** (-12 / 10) },
  replayGainTrackPeak: { dB: 0, ratio: 1 },
  replayGainAlbumGain: { dB: -3.0103, ratio: 0.5 },
  replayGainAlbumPeak: { dB: -6, ratio: 0.25 },
  replayGainTrackRange: 6,
  replayGainReferenceLoudness: 89
};

const expected = {
  REPLAYGAIN_TRACK_GAIN: '-12.00 dB',
  REPLAYGAIN_TRACK_PEAK: '1.000000',
  // A more precise value is not rounded
  REPLAYGAIN_ALBUM_GAIN: '-3.0103 dB',
  REPLAYGAIN_ALBUM_PEAK: '0.250000',
  REPLAYGAIN_TRACK_RANGE: '6.00 dB',
  REPLAYGAIN_REFERENCE_LOUDNESS: '89.00 dB'
};

describe('ReplayGain values', () => {
  it.each([
    "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3",
    "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac",
    'mp4/aac-faststart.m4a',
    'ape/monkeysaudio-date.ape'
  ])('are written with two decimals and dB, and a peak with six decimals, to %s', async file => {
    const data = await updateBuffer(await sample(file), patch);
    expect(await replayGain(data)).toEqual(expected);
    const { common } = await parseBuffer(data);
    expect(common.replayGainAlbumGain?.dB).toBe(-3.0103);
    expect(common.replayGainReferenceLoudness).toBe(89);
  });

  it('are written from the ratios of a patch', async () => {
    const data = await updateBuffer(await sample('ape/monkeysaudio-date.ape'), {
      replayGainTrackGainRatio: 1,
      replayGainTrackPeakRatio: 0.5
    });
    expect(await replayGain(data)).toEqual({ REPLAYGAIN_TRACK_GAIN: '0.00 dB', REPLAYGAIN_TRACK_PEAK: '0.500000' });
  });

  it.each<[number, string]>([
    [1e-7, '0.0000001'],
    [1.5e-7, '0.00000015'],
    [2.5e21, '2500000000000000000000.000000']
  ])('write a peak of %d without an exponent', async (ratio, text) => {
    const data = await updateBuffer(await sample('ape/monkeysaudio-date.ape'), { replayGainTrackPeakRatio: ratio });
    expect(await replayGain(data)).toEqual({ REPLAYGAIN_TRACK_PEAK: text });
  });

  it.each<[string, TagPatch]>([
    ['a peak ratio which is not a number', { replayGainTrackPeakRatio: Number.NaN }],
    ['a negative peak ratio', { replayGainTrackPeakRatio: -1 }],
    ['a reference loudness which is not a number', { replayGainReferenceLoudness: Number.POSITIVE_INFINITY }]
  ])('reject %s', async (_name, invalid) => {
    await expect(updateBuffer(await sample('ape/monkeysaudio-date.ape'), invalid)).rejects.toThrow(InvalidPatchError);
  });

  it.each([
    [
      'mp3/replay-gain/id3v24-txxx-album.mp3',
      { REPLAYGAIN_ALBUM_GAIN: '-12.00 dB', REPLAYGAIN_ALBUM_PEAK: '1.000000' }
    ],
    ['mp3/Solace.mp3', { REPLAYGAIN_REFERENCE_LOUDNESS: '89.00 dB' }]
  ])('keep their form when the parsed common of %s is written back', async (file, values) => {
    const input = await sample(file);
    const { common } = await parseBuffer(input);
    const data = await updateBuffer(input, common, { replaceId3: true });
    expect(await replayGain(data)).toMatchObject(values);
  });
});
