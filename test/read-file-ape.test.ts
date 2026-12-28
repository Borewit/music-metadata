import path from 'node:path';
import type { IPicture } from '../lib/index.js';
import * as mm from '../lib/index.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { readSample, samplePath } from './helpers/util.js';

describe("Parse APE (Monkey's Audio)", () => {
  function checkFormat(format: mm.IFormat) {
    expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
    expect(format.sampleRate, 'format.sampleRate = 44.1 [kHz]').toBe(44100);
    expect(format.numberOfChannels, 'format.numberOfChannels 2 (stereo)').toBe(2);
    expect(format.duration, 'duration [sec]').toBe(1.2134240362811792);
    expect(format.numberOfSamples, 'format.numberOfSamples').toBe(53512);
    expect(format.bitrate, '83688 bytes of frame data').toBe((83688 * 8) / 1.2134240362811792);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);
  }

  function checkCommon(common: mm.ICommonTagsResult) {
    expect(common.title, 'common.title').toBe('07. Shadow On The Sun');
    expect(common.artist, 'common.artist').toBe('Audioslave');
    expect(common.artists, 'common.artists').toStrictEqual(['Audioslave', 'Chris Cornell']);
    // Used to be ['Audioslave'], but 'APEv2/Album Artist'->'albumArtist' is not set in actual file!
    expect(common.albumArtist, 'common.albumartist').toStrictEqual(undefined);
    expect(common.album, 'common.album').toBe('Audioslave');
    expect(common.year, 'common.year').toBe(2002);
    expect(common.genres, 'common.genre').toStrictEqual(['Alternative']);
    expect(common.trackNumber, 'common.track').toStrictEqual(7);
    expect(common.discNumber, 'common.disk').toStrictEqual(3);
    expect(common.picture![0].format, 'common.picture 0 format').toBe('image/jpeg');
    expect(common.picture![0].data.length, 'common.picture 0 length').toBe(48658);
    expect(common.picture![1].format, 'common.picture 1 format').toBe('image/jpeg');
    expect(common.picture![1].data.length, 'common.picture 1 length').toBe(48658);
  }

  function checkNative(ape: mm.INativeTagDict) {
    expect(ape.ENSEMBLE).toStrictEqual(['Audioslave']);
    expect(ape.Artist).toStrictEqual(['Audioslave', 'Chris Cornell']);
    expect((ape['Cover Art (Front)'][0] as IPicture).data.length, 'raw cover art (front) length').toBe(48658);
    expect((ape['Cover Art (Back)'][0] as IPicture).data.length, 'raw cover art (front) length').toBe(48658);
  }

  for (const parser of Parsers) {
    it(parser.description, async () => {
      const { format, common, native } = await parser.parse(path.join(samplePath, 'ape/monkeysaudio.ape'), 'audio/ape');
      checkFormat(format);
      checkCommon(common);
      expect(native, 'metadata.native should be defined').toBeDefined();
      expect(native.APEv2, 'metadata.native.APEv2 should be defined').toBeDefined();
      checkNative(mm.orderTags(native.APEv2));
    });
  }

  it('gives no bitrate for a file without audio', async () => {
    const file = await readSample('ape/monkeysaudio.ape');
    file.writeUInt32LE(0, 60); // nFinalFrameBlocks
    file.writeUInt32LE(0, 64); // nTotalFrames
    const { format, common } = await mm.parseBuffer(file, 'audio/ape');
    expect(format.numberOfSamples).toBe(0);
    expect(format.duration).toBe(0);
    expect(format.bitrate).toBeUndefined();
    expect(common.title, 'the tag after the audio').toBe('07. Shadow On The Sun');
  });
});
