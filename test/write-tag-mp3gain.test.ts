import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { MediaFile, parseBuffer, parseFile, type TagPatch, updateBuffer } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const sample = (file: string) => readFile(path.join(samplePath, file)).then(data => new Uint8Array(data));

const values = async (data: Uint8Array, tagType: string, ids: string[]) => {
  const { native } = await parseBuffer(data);
  return Object.fromEntries(
    (native[tagType] ?? []).filter(tag => ids.includes(tag.id)).map(tag => [tag.id, tag.value])
  );
};

const patch: TagPatch = {
  replayGainUndo: { leftChannel: -2, rightChannel: 13 },
  replayGainTrackMinMax: [52, 204],
  replayGainAlbumMinMax: [7, 210]
};

/** MP3Gain reads its items back by width: `%+04d,%+04d,%c` and `%03d,%03d`. */
describe('MP3Gain values', () => {
  it('are written to ID3v2 as MP3Gain writes them', async () => {
    const data = await updateBuffer(
      await sample("mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"),
      patch
    );
    expect(
      await values(data, 'ID3v2.4', ['TXXX:MP3GAIN_UNDO', 'TXXX:MP3GAIN_MINMAX', 'TXXX:MP3GAIN_ALBUM_MINMAX'])
    ).toEqual({
      'TXXX:MP3GAIN_UNDO': '-002,+013,N',
      'TXXX:MP3GAIN_MINMAX': '052,204',
      'TXXX:MP3GAIN_ALBUM_MINMAX': '007,210'
    });
    expect((await parseBuffer(data)).common).toMatchObject(patch);
  });

  it('are written to APEv2 as MP3Gain writes them', async () => {
    const data = await updateBuffer(await sample('ape/monkeysaudio-date.ape'), patch);
    expect(await values(data, 'APEv2', ['MP3GAIN_UNDO', 'MP3GAIN_MINMAX', 'MP3GAIN_ALBUM_MINMAX'])).toEqual({
      MP3GAIN_UNDO: '-002,+013,N',
      MP3GAIN_MINMAX: '052,204',
      MP3GAIN_ALBUM_MINMAX: '007,210'
    });
  });

  it('keep the wrap flag of the undo value', async () => {
    const wrapped = { replayGainUndo: { leftChannel: 4, rightChannel: 4, wrap: true } };
    const data = await updateBuffer(await sample('ape/monkeysaudio-date.ape'), wrapped);
    expect(await values(data, 'APEv2', ['MP3GAIN_UNDO'])).toEqual({ MP3GAIN_UNDO: '+004,+004,W' });
    expect((await parseBuffer(data)).common.replayGainUndo).toEqual(wrapped.replayGainUndo);
  });

  it('pad a negative value to the same width', async () => {
    const data = await updateBuffer(await sample('ape/monkeysaudio-date.ape'), { replayGainTrackMinMax: [-1, 5] });
    expect(await values(data, 'APEv2', ['MP3GAIN_MINMAX'])).toEqual({ MP3GAIN_MINMAX: '-01,005' });
  });

  it('reject a wrap flag which is not a boolean', async () => {
    const input = await sample('ape/monkeysaudio-date.ape');
    await expect(
      updateBuffer(input, { replayGainUndo: { leftChannel: 1, rightChannel: 1, wrap: 'W' } } as unknown as TagPatch)
    ).rejects.toThrow('Invalid replaygain_undo');
  });

  it('are written to MP4 as aacgain writes them', async () => {
    const data = await updateBuffer(await sample('mp4/aac-faststart.m4a'), patch);
    expect(
      await values(data, 'iTunes', [
        '----:com.apple.iTunes:replaygain_undo',
        '----:com.apple.iTunes:replaygain_track_minmax',
        '----:com.apple.iTunes:replaygain_album_minmax'
      ])
    ).toEqual({
      '----:com.apple.iTunes:replaygain_undo': '-2,13',
      '----:com.apple.iTunes:replaygain_track_minmax': '52,204',
      '----:com.apple.iTunes:replaygain_album_minmax': '7,210'
    });
  });

  it('of a file processed by MP3Gain survive the replacement of its tags', async () => {
    // ID3v2.3 with the MP3Gain values in an APEv2 tag: "+004,+004,N" and "131,189"
    const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-mp3gain-'));
    const target = path.join(directory, 'output.mp3');
    await writeFile(target, await sample('mp3/APEv2+Lyrics3v2.mp3'));
    try {
      const file = await MediaFile.open(target);
      file.metadata.common.title = 'Edited';
      await file.save({ replaceId3: true });
      const { native } = await parseFile(target);
      expect(
        Object.fromEntries(
          native['ID3v2.4'].filter(tag => tag.id.startsWith('TXXX:MP3GAIN_')).map(tag => [tag.id, tag.value])
        )
      ).toEqual({ 'TXXX:MP3GAIN_UNDO': '+004,+004,N', 'TXXX:MP3GAIN_MINMAX': '131,189' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('MP3Gain values which do not hold two numbers', () => {
  for (const [id, field, valid, read] of [
    ['MP3GAIN_UNDO', 'replayGainUndo', '+004,-002,N', { leftChannel: 4, rightChannel: -2 }],
    ['MP3GAIN_MINMAX', 'replayGainTrackMinMax', '052,204', [52, 204]],
    ['MP3GAIN_ALBUM_MINMAX', 'replayGainAlbumMinMax', '007,210', [7, 210]]
  ] as const) {
    for (const value of ['abcd', '', '5', '5,x', 'x,5']) {
      it(`${id} "${value}" is kept as a native tag only, with a warning`, async () => {
        const collector = new MetadataCollector();
        await collector.addTag('APEv2', id, value);
        expect(collector.common).not.toHaveProperty(field);
        const { native, quality } = collector.toCommonMetadata();
        expect(native.APEv2).toStrictEqual([{ id, value }]);
        expect(quality.warnings).toStrictEqual([{ message: `Invalid ReplayGain value for APEv2.${field}` }]);
        await collector.addTag('APEv2', id, valid);
        await collector.addTag('APEv2', id, value);
        expect(collector.common[field]).toStrictEqual(read);
      });
    }

    it(`${id} does not prevent saving another field`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-mp3gain-'));
      const target = path.join(directory, 'output.ape');
      try {
        await writeFile(
          target,
          await updateBuffer(await sample('ape/monkeysaudio-date.ape'), { native: { [id]: 'abcd' } })
        );
        const file = await MediaFile.open(target);
        file.metadata.common.title = 'Edited';
        await file.save();
        const { common } = await parseFile(target);
        expect(common.title).toBe('Edited');
        expect(common).not.toHaveProperty(field);
      } finally {
        await rm(directory, { recursive: true });
      }
    });
  }
});
