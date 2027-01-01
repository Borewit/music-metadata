import { readFile } from 'node:fs/promises';
import path from 'node:path';

import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

describe('Parse Sony DSF (DSD Stream File)', () => {
  const dsfSamplePath = path.join(samplePath, 'dsf');

  it('parse: 2L-110_stereo-5644k-1b_04.dsf', async () => {
    const dsfFilePath = path.join(dsfSamplePath, '2L-110_stereo-5644k-1b_04_0.1-sec.dsf');

    const { format, common } = await mm.parseFile(dsfFilePath, { duration: false });

    // format chunk information
    expect(format.container).toBe('DSF');
    expect(format.audioCodec?.name).toBe('dsd_lsbf_planar');
    expect(format.lossless).toBe(true);
    expect(format.numberOfChannels).toBe(2);
    expect(format.bitsPerSample).toBe(1);
    expect(format.sampleRate).toBe(5644800);
    expect(format.numberOfSamples).toBe(564480);
    expect(format.duration).toBe(0.1);
    expect(format.bitrate).toBe(11289600);
    expect(format.tagTypes).toStrictEqual(['ID3v2.3']);
    expect(format.hasAudio, 'format.hasAudio').toBe(true);
    expect(format.hasVideo, 'format.hasVideo').toBe(false);

    // ID3v2 chunk information
    expect(common.title).toBe('Kyrie');
    expect(common.artist).toBe('CANTUS (Tove Ramlo-Ystad) & Frode Fjellheim');
    expect(common.trackNumber).toStrictEqual(4);
  });

  it('reports one bit per sample when the data is stored most significant bit first', async () => {
    const data = await readFile(path.join(dsfSamplePath, '2L-110_stereo-5644k-1b_04_0.1-sec.dsf'));
    // "Bits per sample" of the fmt chunk is 8 for this bit order
    data.writeUInt32LE(8, 60);

    const { format } = await mm.parseBuffer(data, 'audio/dsf');

    expect(format.bitsPerSample).toBe(1);
    expect(format.bitrate).toBe(11289600);
    expect(format.duration).toBe(0.1);
  });

  it('reports no codec for a format ID which is not defined', async () => {
    const data = await readFile(path.join(dsfSamplePath, '2L-110_stereo-5644k-1b_04_0.1-sec.dsf'));
    data.writeUInt32LE(1, 44);

    const { format } = await mm.parseBuffer(data, 'audio/dsf');

    expect(format.audioCodec?.name).toBeUndefined();
    expect(format.duration).toBe(0.1);
  });
});
