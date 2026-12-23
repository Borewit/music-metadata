import path from 'node:path';

import * as mm from '../lib/index.js';
import { MusepackContentError } from '../lib/musepack/MusepackConentError.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { samplePath } from './helpers/util.js';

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
        expect(format.sampleRate).toBe(44100);
        expect(format.numberOfSamples).toBe(11940);
        expect(format.bitrate!).closeTo(269649, 1);
        expect(format.codec).toBe('1.15');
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

  describe('Handle APEv1 TAG header (no header, only footer)', () => {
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
        expect(format.bitrate!).closeTo(269649, 1);
        expect(format.codec).toBe('1.15');

        // Check generic metadata
        expect(common.title).toBe('God Inside');
        expect(common.artist).toBe('Faze Action');
        expect(common.album).toBe('Broad Souls');
        expect(common.date).toBe('2004');
        expect(common.trackNumber).toStrictEqual(9);
      });
    }
  });

  describe('Parse Musepack, SV8 with APEv2 header', () => {
    const filePath = path.join(mpcSamplePath, 'bach-goldberg-variatians-05.sv8.mpc');

    for (const parser of Parsers) {
      it(parser.description, async () => {
        const { format, common } = await parser.parse(filePath, 'audio/musepac');
        // Check format
        expect(format.container).toStrictEqual('Musepack, SV8');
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
