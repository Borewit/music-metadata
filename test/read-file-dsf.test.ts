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
});
