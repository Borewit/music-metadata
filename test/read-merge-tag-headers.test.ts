import path from 'node:path';

import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const issueDir = path.join(samplePath);

describe('Merge tag headers', () => {
  /**
   * issue_77_empty_tag.mp3 (metadata of: 'Like Spinning Plates (Live)'):
   * Has an empty ID3v2.3 tag and a ID3v1 tag.
   */
  it('ignores empty tag headers', async () => {
    const metadata = await mm.parseFile(path.join(issueDir, 'mp3/issue_77_empty_tag.mp3'));
    expect(metadata.common.title).toBe('Like Spinning Plates (Live)');
    expect(metadata.common.album).toBe('I Might Be Wrong');
    expect(metadata.common.artist).toBe('Radiohead');
  });

  describe('mergeTagHeaders option', () => {
    const testSample = path.join(issueDir, 'mp3/Dethklok-mergeTagHeaders.mp3');
    /**
     * About the sample:
     * - Has ID3v1 and ID3v2.4 tag headers.
     * - Album is set in ID3v1 but not in ID3v2.4
     * - Artist in ID3v1 is different than in ID3v2.4
     */
    it('merges multiple headers information when true', async () => {
      const metadata = await mm.parseFile(testSample, { includePostHeaders: true });
      const id3v24 = metadata.native['ID3v2.4'];
      const id3v11 = metadata.native.ID3v1;
      const expectedAlbum = id3v11.filter(tag => tag.id === 'album').pop().value;
      const expectedArtist = id3v24.filter(tag => tag.id === 'TPE1').pop().value;
      expect(metadata.common.album).toBe(expectedAlbum);
      expect(metadata.common.artist).toBe(expectedArtist);
    });
  });
});
