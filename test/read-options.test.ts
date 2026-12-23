import path from 'node:path';
import * as mm from '../lib/index.js';
import { samplePath } from './helpers/util.js';

describe('Parser options', () => {
  describe("option 'skipCovers'", () => {
    const formats = [
      { format: 'APE', file: 'ape/monkeysaudio.ape', tagType: 'APEv2', ids: ['Cover Art (Front)', 'Cover Art (Back)'] },
      {
        format: 'FLAC/Vorbis',
        file: "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac",
        tagType: 'vorbis',
        ids: ['METADATA_BLOCK_PICTURE']
      },
      { format: 'MP3/id3v2.2', file: 'mp3/id3v2.2.mp3', tagType: 'ID3v2.2', ids: ['PIC'] },
      { format: 'M4A (id4)', file: 'mp4/id4.m4a', tagType: 'iTunes', ids: ['covr'] },
      { format: 'ogg', file: 'ogg/nirvana-2sec.vorbis.ogg', tagType: 'vorbis', ids: ['METADATA_BLOCK_PICTURE'] }
    ];
    const cases: { title: string; options?: mm.IOptions; covers: boolean }[] = [
      { title: 'should include cover-art if option.skipCovers is not defined', covers: true },
      { title: 'should not include cover-art if option.skipCovers=true', options: { skipCovers: true }, covers: false },
      { title: 'should include cover-art if option.skipCovers=false', options: { skipCovers: false }, covers: true }
    ];

    for (const { format, file, tagType, ids } of formats) {
      describe(`'skipCovers' in ${format} format`, () => {
        it.each(cases)('$title', async ({ options, covers }) => {
          const metadata = await mm.parseFile(path.join(samplePath, file), options);
          const native = mm.orderTags(metadata.native[tagType]);
          for (const id of ids) {
            expect(native[id] !== undefined, `${tagType}.'${id}'`).toBe(covers);
          }
          expect(metadata.common.picture !== undefined, 'metadata.common.picture').toBe(covers);
        });
      });
    }
  });
});
