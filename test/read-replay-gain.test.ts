import path from 'node:path';
import type { TagType } from '../lib/common/GenericTagTypes.js';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

interface IReplayGainSample {
  description: string;
  filename: string;
  container: string;
  tagType: TagType;
  track?: {
    gain: number;
    peak: number;
  };
  album?: {
    gain: number;
    peak: number;
  };
}

const samples: IReplayGainSample[] = [
  {
    description: 'album',
    filename: 'mp3/replay-gain/id3v23-txxx-album.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: -24,
      peak: 0
    },
    album: {
      gain: -12,
      peak: 0
    }
  },
  {
    description: 'album-nopeak',
    filename: 'mp3/replay-gain/id3v23-txxx-album-nopeak.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: 24,
      peak: -12
    },
    album: {
      gain: 12,
      peak: 0
    }
  },
  {
    description: 'case sensitivity',
    filename: 'mp3/replay-gain/id3v23-txxx-case.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: -12,
      peak: 0
    },
    album: {
      gain: -24,
      peak: 0
    }
  },
  {
    description: 'latin-1',
    filename: 'mp3/replay-gain/id3v23-txxx-latin1.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: 12,
      peak: -6
    }
  },
  {
    description: 'peak',
    filename: 'mp3/replay-gain/id3v23-txxx-peak.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: 0,
      peak: 6.0
    },
    album: {
      gain: 0,
      peak: 12.0
    }
  },
  {
    description: 'track',
    filename: 'mp3/replay-gain/id3v23-txxx-track.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: -12,
      peak: 0
    },
    album: {
      gain: -24,
      peak: 0
    }
  },
  {
    description: 'track-nopeak',
    filename: 'mp3/replay-gain/id3v23-txxx-track-nopeak.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: 12,
      peak: 0
    },
    album: {
      gain: 0,
      peak: 6
    }
  },
  {
    description: 'track-only',
    filename: 'mp3/replay-gain/id3v23-txxx-track-only.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.3',
    track: {
      gain: 12,
      peak: -6
    }
  },
  {
    description: 'album',
    filename: 'mp3/replay-gain/id3v24-txxx-album.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.4',
    track: {
      gain: -24,
      peak: 0
    },
    album: {
      gain: -12,
      peak: 0
    }
  },
  {
    description: 'track',
    filename: 'mp3/replay-gain/id3v24-txxx-track.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.4',
    track: {
      gain: -12,
      peak: 0
    },
    album: {
      gain: -24,
      peak: 0
    }
  },
  {
    description: 'track-only',
    filename: 'mp3/replay-gain/id3v24-txxx-track-only.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.4',
    track: {
      gain: 12,
      peak: -6
    }
  },
  {
    description: 'utf8',
    filename: 'mp3/replay-gain/id3v24-txxx-track-only.mp3',
    container: 'MPEG',
    tagType: 'ID3v2.4',
    track: {
      gain: 12,
      peak: -6
    }
  },
  {
    description: 'utf8',
    filename: 'flac/replay-gain/vorbis.flac',
    container: 'FLAC',
    tagType: 'vorbis',
    track: {
      gain: -3.26,
      peak: -5.19595
    },
    album: {
      gain: -3.26,
      peak: -5.19595
    }
  }
];

/**
 * Samples provided by: https://github.com/kepstin/replaygain-test-vectors
 */
describe('Test Replay-Gain', () => {
  for (const sample of samples) {
    it(`Test ${sample.description}, mapping from tag header: ${sample.tagType}`, async () => {
      const filePath = path.join(samplePath, sample.filename);

      const metadata = await mm.parseFile(filePath);
      const { format, common } = metadata;

      expect(format.container, 'format.container').toBe(sample.container);
      expect(format.tagTypes, 'format.tagTypes').toStrictEqual([sample.tagType]);

      const d = 1 / 1000;

      if (sample.track) {
        expect(common.replayGainTrackGain.dB, 'replay-gain: track gain').closeTo(sample.track.gain, d);
        expect(common.replayGainTrackPeak.dB, 'replay-gain: track peak').closeTo(sample.track.peak, d);
      } else {
        expect(common.replayGainTrackGain, 'replay-gain: track gain').toBeUndefined();
        expect(common.replayGainTrackPeak, 'replay-gain: track peak').toBeUndefined();
      }

      if (sample.album) {
        expect(common.replayGainAlbumGain.dB, 'replay-gain: album gain').closeTo(sample.album.gain, d);
        expect(common.replayGainAlbumPeak.dB, 'replay-gain: album peak').closeTo(sample.album.peak, d);
      } else {
        expect(common.replayGainAlbumGain, 'replay-gain: album gain').toBeUndefined();
        expect(common.replayGainAlbumPeak, 'replay-gain: album peak').toBeUndefined();
      }
    });
  }
});
