import path from 'node:path';

import * as mm from '../lib/index.js';
import { MusepackContentError } from '../lib/musepack/MusepackConentError.js';
import * as SV7 from '../lib/musepack/sv7/StreamVersion7.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { readSample, samplePath } from './helpers/util.js';

describe('Parse Musepack (.mpc)', () => {
  const mpcSamplePath = path.join(samplePath, 'mpc');

  it('rejects an unterminated SV8 variable-size field after nine bytes', async () => {
    const file = Buffer.concat([Buffer.from('MPCKZZ'), Buffer.alloc(9, 0x80)]);
    await expect(mm.parseBuffer(file)).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof MusepackContentError &&
        expect.stringContaining('Variable-size integer exceeds 9 bytes').asymmetricMatch(error.message)
    });
  });

  it('rejects an SV8 packet size smaller than its header', async () => {
    const file = Buffer.concat([Buffer.from('MPCKZZ'), Buffer.from([2]), Buffer.alloc(3)]);
    await expect(mm.parseBuffer(file)).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof MusepackContentError &&
        expect.stringContaining('Invalid packet size: 2').asymmetricMatch(error.message)
    });
  });

  it('rejects an SV8 variable-size integer outside the safe integer range', async () => {
    // Base-128 encoding of 2 ** 53, one above the largest safe integer.
    const file = Buffer.concat([Buffer.from('MPCKZZ'), Buffer.from([0x90, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0])]);
    await expect(mm.parseBuffer(file)).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof MusepackContentError &&
        expect
          .stringContaining('Variable-size integer exceeds JavaScript safe integer range')
          .asymmetricMatch(error.message)
    });
  });

  describe('Parse Musepack, SV7 with APEv2 header', () => {
    const filePath = path.join(mpcSamplePath, 'apev2.sv7.mpc');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(filePath, 'audio/musepac');
        // Check format
        expect(format.container).toStrictEqual('Musepack, SV7');
        expect(format.lossless).toBe(false);
        expect(format.sampleRate).toBe(44100);
        expect(format.numberOfSamples).toBe(11940);
        expect(format.numberOfChannels).toBe(2);
        expect(format.duration!).closeTo(11940 / 44100, 1e-6);
        expect(format.bitrate!).closeTo(269649, 1);
        expect(format.audioCodec?.name).toBe('musepack7');
        expect(format.tool).toBe('Musepack 1.15');
        expect(format.hasAudio, 'format.hasAudio').toBe(true);
        expect(format.hasVideo, 'format.hasVideo').toBe(false);

        // Check generic metadata
        expect(common.title).toBe('God Inside');
        expect(common.artist).toBe('Faze Action');
        expect(common.album).toBe('Broad Souls');
        expect(common.date).toBe('2004-05-03');
        expect(common.barcode).toBe('802085273528');
        expect(common.catalogNumber).toStrictEqual(['LUNECD35']);
        expect(common.media).toBe('CD');
        expect(common.releaseCountry).toBe('GB');
        expect(common.trackNumber).toStrictEqual(9);
      });
    }
  });

  describe('APEv1 TAG header (no header, only footer)', () => {
    /**
     * In this sample the APEv2 header is not present, only the APEv2 footer
     */
    const filePath = path.join(mpcSamplePath, 'apev2-no-header.sv7.mpc');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(filePath, 'audio/musepac');
        // Check format
        expect(format.container).toStrictEqual('Musepack, SV7');
        expect(format.sampleRate).toBe(44100);
        expect(format.numberOfSamples).toBe(11940);
        expect(format.numberOfChannels).toBe(2);
        expect(format.duration!).closeTo(11940 / 44100, 1e-6);
        expect(format.bitrate!).closeTo(269649, 1);
        expect(format.audioCodec?.name).toBe('musepack7');
        expect(format.tool).toBe('Musepack 1.15');

        // Check generic metadata
        expect(common.title).toBe('God Inside');
        expect(common.artist).toBe('Faze Action');
        expect(common.album).toBe('Broad Souls');
        expect(common.date).toBe('2004');
        expect(common.trackNumber).toStrictEqual(9);
      });
    }
  });

  // Word 2 of the header: http://trac.musepack.net/musepack/wiki/SV7Specification
  describe('SV7 stream header', () => {
    const sampleRates = [44100, 48000, 37800, 32000];

    /** An SV7 file of 11940 samples, with the two bytes at offset 10 of the header replaced */
    async function sv7File(profileLinkFrequency: number, stereoMaxBand: number): Promise<Buffer> {
      const file = await readSample('mpc/apev2-no-header.sv7.mpc');
      file[10] = profileLinkFrequency;
      file[11] = stereoMaxBand;
      return file;
    }

    it.each([
      ['Telephone', 7],
      ['Standard', 10],
      ['Insane', 12]
    ])('reads the sample rate with the %s profile', async (_name, profile) => {
      for (const [index, sampleRate] of sampleRates.entries()) {
        const { format } = await mm.parseBuffer(await sv7File((profile << 4) | index, 0x5c), 'audio/musepack');
        expect(format.sampleRate).toBe(sampleRate);
        expect(format.duration!).closeTo(11940 / sampleRate, 1e-6);
      }
    });

    it.each([
      ['no stereo flag', 0x1c],
      ['mid/side stereo', 0x5c],
      ['intensity stereo', 0x9c]
    ])('reports two channels with %s', async (_name, stereoMaxBand) => {
      const { format } = await mm.parseBuffer(await sv7File(0xa0, stereoMaxBand), 'audio/musepack');
      expect(format.numberOfChannels).toBe(2);
    });

    it.each([
      ['a last frame of 420 samples', 0x80000000 + (420 << 20), 10 * 1152 + 420],
      ['a complete last frame', 0x80000000, 11 * 1152],
      ['no true gapless, less the delay of the decoder', 0, 11 * 1152 - 481]
    ])('counts the samples with %s', async (_name, word5, numberOfSamples) => {
      const file = await readSample('mpc/apev2-no-header.sv7.mpc');
      file.writeUInt32LE(word5, 20);
      const { format } = await mm.parseBuffer(file, 'audio/musepack');
      expect(format.numberOfSamples).toBe(numberOfSamples);
      expect(format.duration!).closeTo(numberOfSamples / 44100, 1e-6);
    });

    it.each([0, 0x80000000])('reads a file without frames (word 5: %i)', async word5 => {
      const file = await readSample('mpc/apev2-no-header.sv7.mpc');
      file.writeUInt32LE(0, 4);
      file.writeUInt32LE(word5, 20);
      const { format } = await mm.parseBuffer(file, 'audio/musepack');
      expect(format.numberOfSamples).toBe(0);
      expect(format.duration).toBe(0);
      expect(format.bitrate).toBeUndefined();
    });

    it('reads each field of word 2', async () => {
      const header = SV7.Header.get(await sv7File(0xa9, 0x5c), 0);
      expect(header).toMatchObject({
        profile: 10,
        link: 2,
        sampleFrequency: 48000,
        intensityStereo: false,
        midSideStereo: true,
        maxBand: 28
      });
    });
  });

  it('leaves the beginning silence out of the SV8 sample count', async () => {
    const file = await readSample('mpc/bach-goldberg-variatians-05.sv8.mpc');
    expect(file.subarray(12, 16)).toStrictEqual(Buffer.from([0x81, 0xbb, 0x40, 0])); // 24000 samples, no silence
    file[15] = 100;
    const { format } = await mm.parseBuffer(file, 'audio/musepack');
    expect(format.numberOfSamples).toBe(23900);
    expect(format.duration).toBe(23900 / 48000);
  });

  describe('SV8 packets with an unknown key', () => {
    /** The SV8 sample with a packet of 8 bytes behind its stream header */
    async function withPacket(key: string): Promise<Buffer> {
      const file = await readSample('mpc/bach-goldberg-variatians-05.sv8.mpc');
      return Buffer.concat([
        file.subarray(0, 18),
        Buffer.from(key),
        Buffer.from([8, 1, 2, 3, 4, 5]),
        file.subarray(18)
      ]);
    }

    it('skips a packet with a key of two capital letters', async () => {
      const { format, common } = await mm.parseBuffer(await withPacket('XY'), 'audio/musepack');
      expect(format.numberOfSamples).toBe(24000);
      expect(format.bitrate!).closeTo(32368, 1);
      expect(common.title).toBe('Goldberg Variations, BWV 988: Variatio 4 a 1 Clav.');
    });

    it.each(['Xy', 'X1', '\0\0'])('rejects the key %j', async key => {
      await expect(mm.parseBuffer(await withPacket(key), 'audio/musepack')).rejects.toThrowError(MusepackContentError);
    });
  });

  describe('Parse Musepack, SV8 with APEv2 header', () => {
    const filePath = path.join(mpcSamplePath, 'bach-goldberg-variatians-05.sv8.mpc');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(filePath, 'audio/musepac');
        // Check format
        expect(format.container).toStrictEqual('Musepack, SV8');
        expect(format.lossless).toBe(false);
        expect(format.sampleRate).toBe(48000);
        expect(format.numberOfSamples).toBe(24000);
        expect(format.numberOfChannels).toBe(2);
        expect(format.duration!).closeTo(0.5, 1 / 2000);
        expect(format.bitrate!).closeTo(32368, 1);

        // Check generic metadata
        expect(common.title).toBe('Goldberg Variations, BWV 988: Variatio 4 a 1 Clav.');
        expect(common.artist).toBe('Johann Sebastian Bach');
        expect(common.artists).toStrictEqual(['Johann Sebastian Bach']);
        expect(common.isrcs).toStrictEqual(['QMNYZ1200005']);
        expect(common.license).toStrictEqual('https://creativecommons.org/publicdomain/zero/1.0/');
        expect(common.album).toBe('Open Goldberg Variations');
        expect(common.date).toBe('2012-05-28');
        expect(common.trackNumber).toStrictEqual(5);
      });
    }
  });
});
