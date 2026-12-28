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

  // APE_HEADER_OLD: https://github.com/fernandotcl/monkeys-audio/blob/master/src/MACLib/APEHeader.h
  describe('Files written before version 3.98', () => {
    interface OldFile {
      version: number;
      level?: number;
      flags?: number;
      frames?: number;
      wavHeaderBytes?: number;
    }

    /** An old file of 48 kHz with 1000 blocks in its last frame, followed by the APEv2 tag of the sample */
    async function oldFile({ version, level = 2000, flags = 0, frames = 3, wavHeaderBytes = 44 }: OldFile) {
      const sample = await readSample('ape/monkeysaudio.ape');
      const tag = sample.subarray([16, 20, 24, 32].reduce((sum, field) => sum + sample.readUInt32LE(field), 52 + 24));

      const header = Buffer.alloc(32);
      header.write('MAC ');
      header.writeUInt16LE(version, 4);
      header.writeUInt16LE(level, 6);
      header.writeUInt16LE(flags, 8);
      header.writeUInt16LE(2, 10); // nChannels
      header.writeUInt32LE(48000, 12); // nSampleRate
      header.writeUInt32LE(wavHeaderBytes, 16); // nHeaderBytes
      header.writeUInt32LE(6, 20); // nTerminatingBytes
      header.writeUInt32LE(frames, 24); // nTotalFrames
      header.writeUInt32LE(1000, 28); // nFinalFrameBlocks

      const peakLevel = Buffer.alloc(flags & 4 ? 4 : 0, 0x7f);
      const seekElements = Buffer.alloc(flags & 16 ? 4 : 0);
      if (seekElements.length > 0) {
        seekElements.writeUInt32LE(frames + 2);
      }
      const wavHeader = Buffer.alloc(flags & 32 ? 0 : wavHeaderBytes, 0x52);
      const seekTable = Buffer.alloc(4 * (seekElements.length > 0 ? frames + 2 : frames));
      const start = [header, peakLevel, seekElements, wavHeader, seekTable].reduce((sum, part) => sum + part.length, 0);
      for (let frame = 0; frame < frames; ++frame) {
        seekTable.writeUInt32LE(start + frame * 5000, frame * 4);
      }
      const audio = Buffer.alloc(frames * 5000 - 2000, 0x55);
      return Buffer.concat([header, peakLevel, seekElements, wavHeader, seekTable, audio, Buffer.alloc(6), tag]);
    }

    it.each([
      [3970, 2000, 73728 * 4],
      [3950, 1000, 73728 * 4],
      [3930, 2000, 73728],
      [3890, 4000, 73728],
      [3890, 3000, 9216],
      [3790, 4000, 9216]
    ])('version %i with compression level %i has %i blocks per frame', async (version, level, blocksPerFrame) => {
      const { format, common } = await mm.parseBuffer(await oldFile({ version, level }), 'audio/ape');
      expect(format.container).toBe("Monkey's Audio");
      expect(format.lossless).toBe(true);
      expect(format.sampleRate).toBe(48000);
      expect(format.numberOfChannels).toBe(2);
      expect(format.numberOfSamples).toBe(2 * blocksPerFrame + 1000);
      expect(format.duration).toBe((2 * blocksPerFrame + 1000) / 48000);
      expect(common.title).toBe('07. Shadow On The Sun');
    });

    it.each([
      ['no flags', 0, 16],
      ['8-bit', 1, 8],
      ['24-bit and a peak level', 8 + 4, 24],
      ['the number of seek elements', 16, 16],
      ['a peak level, the number of seek elements and no WAV header', 4 + 16 + 32, 16]
    ])('reads the header with %s', async (_name, flags, bitsPerSample) => {
      const { format, common } = await mm.parseBuffer(await oldFile({ version: 3970, flags }), 'audio/ape');
      expect(format.bitsPerSample).toBe(bitsPerSample);
      expect(format.numberOfSamples).toBe(2 * 73728 * 4 + 1000);
      expect(common.title).toBe('07. Shadow On The Sun');
    });

    it('buffers no more than the last frame to find the tag', async () => {
      const file = await oldFile({ version: 3970, frames: 20 });
      const { common } = await mm.parseBuffer(file, 'audio/ape', {
        maxMemoryAllocation: file.length - (32 + 44 + 4 * 20 + 19 * 5000)
      });
      expect(common.artist).toBe('Audioslave');
    });

    it('reads the tag of a file behind an ID3v2 tag', async () => {
      const id3v2 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 20, ...new Uint8Array(20)]);
      const file = Buffer.concat([id3v2, await oldFile({ version: 3970 })]);
      const { format, common } = await mm.parseBuffer(file, 'audio/ape');
      expect(format.numberOfSamples).toBe(2 * 73728 * 4 + 1000);
      expect(common.title).toBe('07. Shadow On The Sun');
    });
  });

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
