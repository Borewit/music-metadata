import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const oggSamplePath = path.join(samplePath, 'ogg');

describe('Ogg duration', () => {
  describe('Calculate duration', () => {
    it('with proper last page header', async () => {
      const filePath = path.join(oggSamplePath, 'last-page.oga');

      const { format } = await mm.parseFile(filePath);

      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.sampleRate, 'format.sampleRate').toBe(48000);
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(253440);
      expect(format.duration!, 'format.duration').closeTo(5.28, 1 / 200);
    });

    it('with no last page', async () => {
      const filePath = path.join(oggSamplePath, 'no-last-page.oga');

      const { format, quality } = await mm.parseFile(filePath, { duration: true });

      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.sampleRate, 'format.sampleRate').toBe(16000);
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(270720);
      expect(format.duration!, 'format.duration').closeTo(5.64, 1 / 200);
      // The two header pages (47 and 52 bytes) count only towards the track bitrate.
      expect(format.bitrate).toBe(((13484 - 47 - 52) * 8) / 5.64);
      expect(format.trackInfo[0].bitrate).toBe((13484 * 8) / 5.64);

      expect(quality.warnings).toEqual(
        expect.arrayContaining([{ message: 'End-of-stream reached before reaching last page in Ogg stream serial=0' }])
      );
    });
  });

  // Issue: https://github.com/Borewit/music-metadata/issues/2518
  describe('Ogg/Opus duration', async () => {
    it('duration-flag=false', async () => {
      const filePath = path.join(oggSamplePath, 'issue-2518.ogg');
      const { format } = await mm.parseFile(filePath);

      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.sampleRate, 'format.sampleRate').toBe(48000);
      expect(format.numberOfSamples, 'format.numberOfSamples').toBeUndefined();
      expect(format.duration, 'format.duration').toBeUndefined();
    });

    it('duration-flag=true', async () => {
      const filePath = path.join(oggSamplePath, 'issue-2518.ogg');
      const { format } = await mm.parseFile(filePath, { duration: true });

      expect(format.container, 'format.container').toBe('Ogg');
      expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('opus');
      expect(format.sampleRate, 'format.sampleRate').toBe(48000);
      expect(format.numberOfSamples, 'format.numberOfSamples').toBe(843840);
      expect(format.duration, 'format.duration').toBe(17.58);
    });
  });
});

const sample = (name: string) => readFile(path.join(samplePath, 'ogg', name));

const parse = (data: Uint8Array, options?: mm.IOptions) => mm.parseBuffer(data, 'audio/ogg', options);

describe('Bitrate of Ogg Vorbis', () => {
  it('is the average with the duration option, and nominal without', async () => {
    const data = await sample('nirvana-2sec.vorbis.ogg');
    const nominal = await parse(data);
    expect(nominal.format.bitrate).toBe(64000);
    const { format } = await parse(data, { duration: true });
    // ffprobe: 14499 bytes of audio packets. The pages add up to 2% of framing.
    const packets = (14499 * 8) / format.duration!;
    expect(format.bitrate!).toBeGreaterThan(packets);
    expect(format.bitrate!).toBeLessThan(packets * 1.02);
    expect(format.trackInfo[0].bitrate).toBe(format.bitrate);
  });
});
