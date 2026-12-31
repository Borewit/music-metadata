import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fromBuffer } from 'strtok3';
import { CaseInsensitiveTagMap } from '../lib/common/CaseInsensitiveTagMap.js';
import { CombinedTagMapper } from '../lib/common/CombinedTagMapper.js';
import { joinArtists } from '../lib/common/CommonMetadataBuilder.js';
import { CommonTagMapper } from '../lib/common/GenericTagMapper.js';
import { commonTagsKeys, isSingleton, type TagType } from '../lib/common/GenericTagTypes.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import * as mm from '../lib/index.js';
import { parseHttpContentType } from '../lib/ParserFactory.js';

import { samplePath } from './helpers/util.js';

describe('GenericTagMap', () => {
  const combinedTagMapper = new CombinedTagMapper();

  it('describes every common tag for the tag mapping viewer', async () => {
    const descriptions = JSON.parse(
      await readFile(new URL('../doc/mapping/descriptions.json', import.meta.url), 'utf8')
    );
    for (const key of commonTagsKeys) {
      expect(descriptions[key]?.description, `Missing documentation for ${key}`).toBeTypeOf('string');
      expect(descriptions[key].description.trim(), `Empty documentation for ${key}`).not.toHaveLength(0);
    }
  });

  describe('optional native tag lookups', () => {
    const warnings = { addWarning: () => expect.fail('Tag lookup should not emit warnings') };
    for (const Mapper of [CommonTagMapper, CaseInsensitiveTagMap]) {
      describe(Mapper.name, () => {
        for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'unknown']) {
          it(`does not map the unconfigured key ${id}`, () => {
            const mapper = new Mapper(['CAF'], { title: 'title' });
            expect(mapper.mapGenericTag({ id, value: 'Value' }, warnings)).toBeNull();
          });
        }

        for (const id of ['constructor', 'toString', '__proto__']) {
          it(`honors an explicitly configured own key ${id}`, () => {
            const mapper = new Mapper(['CAF'], { [id]: 'title' });
            expect(mapper.mapGenericTag({ id, value: 'Title' }, warnings)).toStrictEqual({
              id: 'title',
              value: 'Title'
            });
          });
        }

        it('ignores aliases inherited from the mapping object prototype', () => {
          const map = Object.assign(Object.create({ inherited: 'album' }), { title: 'title' });
          const mapper = new Mapper(['CAF'], map);
          expect(mapper.mapGenericTag({ id: 'inherited', value: 'Ignored' }, warnings)).toBeNull();
          expect(mapper.mapGenericTag({ id: 'title', value: 'Title' }, warnings)).toStrictEqual({
            id: 'title',
            value: 'Title'
          });
        });
      });
    }

    it('retains case-insensitive matching', () => {
      const mapper = new CaseInsensitiveTagMap(['CAF'], { title: 'title' });
      expect(mapper.mapGenericTag({ id: 'TiTlE', value: 'Title' }, warnings)).toStrictEqual({
        id: 'title',
        value: 'Title'
      });
    });
  });

  it('maps each native tag to a valid common tag', () => {
    // for each tag type
    for (const nativeType in combinedTagMapper.tagMappers) {
      const tagMapper = combinedTagMapper.tagMappers[nativeType];
      for (const nativeTag in tagMapper.tagMap) {
        const commonType = tagMapper.tagMap[nativeTag];
        expect(
          commonTagsKeys.includes(commonType),
          `Unknown common tagTypes in mapping ${nativeType}.${nativeTag} => ${commonType}`
        ).toBe(true);
      }
    }
  });

  it('distinguishes singletons', () => {
    // common tags, singleton
    expect(isSingleton('title'), 'common tag "title" is a singleton').toBeTruthy();
    expect(isSingleton('artist'), 'common tag "artist" is a singleton').toBeTruthy();
    expect(!isSingleton('artists'), 'common tag "artists" is not a singleton').toBeTruthy();
  });

  describe('track number and total', () => {
    it.each([
      ['1/10', { no: 1, of: 10 }],
      ['1of10', { no: 1, of: 10 }],
      ['1 of 10', { no: 1, of: 10 }],
      ['01 OF 10', { no: 1, of: 10 }],
      [' 1 / 10 ', { no: 1, of: 10 }],
      ['/10', { no: null, of: 10 }],
      ['1 proof/10', { no: 1, of: 10 }],
      ['1 proof10', { no: 1, of: null }],
      ['1of10/99', { no: 1, of: 99 }],
      ['1', { no: 1, of: null }],
      [`1${' '.repeat(100000)}x`, { no: 1, of: null }]
    ])('reads %j as %j', (value, expected) => {
      expect(CommonTagMapper.normalizeTrack(value)).toStrictEqual(expected);
    });
  });

  describe('common.artist / common.artists mapping', () => {
    it('joins artists', () => {
      expect(joinArtists(['David Bowie'])).toBe('David Bowie');
      expect(joinArtists(['David Bowie', 'Stevie Ray Vaughan'])).toBe('David Bowie & Stevie Ray Vaughan');
      expect(joinArtists(['David Bowie', 'Queen', 'Mick Ronson'])).toBe('David Bowie, Queen & Mick Ronson');
    });

    it('reads two artists from an AIFF file', async () => {
      const filePath = path.join(samplePath, 'aiff/issue-89 no-artist.aiff');

      const metadata = await mm.parseFile(filePath, { duration: true });
      expect(metadata.common.artists, 'common.artists').toStrictEqual(['Beth Hart', 'Joe Bonamassa']);
      expect(metadata.common.artist, 'common.artist derived from common.artists').toBe('Beth Hart & Joe Bonamassa');
    });
  });
});

describe('typed native formats from playable fixtures', () => {
  const fixtures: { file: string; format: TagType; id: string; value: unknown }[] = [
    { file: 'flac/flac.flac', format: 'vorbis', id: 'TITLE', value: 'Brian Eno' },
    { file: 'ape/monkeysaudio.ape', format: 'APEv2', id: 'Artist', value: 'Audioslave' },
    { file: 'asf/compilation-bool.wma', format: 'asf', id: 'WM/IsCompilation', value: true },
    { file: 'mp4/id4.m4a', format: 'iTunes', id: 'tmpo', value: 0 },
    { file: 'wav/riff_adobe_audition.wav', format: 'exif', id: 'IART', value: 'Wolfgang Amadeus Mozart' },
    {
      file: 'matroska/02 - Poxfil - Solid Ground (5 sec).mka',
      format: 'matroska',
      id: 'track:ARTIST',
      value: 'Poxfil'
    },
    { file: 'aiff/M1F1-AlawC-AFsp.aif', format: 'AIFF', id: 'ANNO', value: 'AFspdate: 2003-01-30 03:28:34 UTC' },
    { file: 'caf/chan-descriptions.caf', format: 'CAF', id: 'channelLayoutBitmap', value: 63 }
  ];
  for (const { file, format, id, value } of fixtures) {
    it(`preserves ${format} values from ${file}`, async () => {
      const metadata = await mm.parseFile(path.join(samplePath, file));
      expect(metadata.native[format]).toBeDefined();
      const ordered = metadata.nativeTyped[format];
      expect(ordered).toBeDefined();
      expect(ordered).toStrictEqual(mm.orderTags(metadata.native[format]));
      expect(ordered[id]).toBeDefined();
      expect(ordered[id][0]).toStrictEqual(value);
    });
  }
});

describe('nativeTyped dictionary view', () => {
  it('is always present, including before any tags are collected', () => {
    const collector = new MetadataCollector();
    const metadata = collector.toCommonMetadata();
    expectTypeOf(metadata.nativeTyped).toEqualTypeOf<mm.ITypedNativeTags>();
    expectTypeOf(metadata.nativeTyped.vorbis).toEqualTypeOf<
      mm.ITypedNativeTagDict<mm.IVorbisNativeTagMap> | undefined
    >();
    expect(Object.getOwnPropertyDescriptor(metadata, 'nativeTyped')?.get).toBeTypeOf('function');
    expect(Object.keys(metadata.nativeTyped)).toStrictEqual([]);
    expect(metadata.nativeTyped.vorbis).toBeUndefined();
    expect(metadata.nativeTyped.Custom).toBeUndefined();
    expect(Object.keys(collector.nativeTyped)).toStrictEqual([]);
  });

  it('preserves unrestricted raw lists, custom keys, duplicate order and value ownership', async () => {
    const collector = new MetadataCollector();
    const metadata = collector.toCommonMetadata();
    const picture: mm.IPicture = { format: 'image/png', data: new Uint8Array([1, 2]) };
    await collector.addTag('vorbis', 'TITLE', 'First');
    await collector.addTag('vorbis', 'MY_CUSTOM_TAG', 'Custom');
    await collector.addTag('vorbis', 'TITLE', 'Second');
    await collector.addTag('ID3v2.4', 'APIC', picture);
    const rawCustom = metadata.native.vorbis.find(tag => tag.id === 'MY_CUSTOM_TAG');
    expectTypeOf(rawCustom).toEqualTypeOf<mm.ITag | undefined>();
    expectTypeOf(metadata.native.vorbis[0].id).toEqualTypeOf<string>();
    expectTypeOf(metadata.native.vorbis[0].value).toEqualTypeOf<unknown>();
    expect(rawCustom?.value).toBe('Custom');
    const view = metadata.nativeTyped;
    expectTypeOf(view.vorbis?.TITLE).toEqualTypeOf<string[] | undefined>();
    expectTypeOf(view.vorbis?.MY_CUSTOM_TAG).toEqualTypeOf<unknown[] | undefined>();
    expectTypeOf(view['ID3v2.4']?.APIC).toEqualTypeOf<mm.IPicture[] | undefined>();
    expectTypeOf(view['ID3v2.4']?.['TXXX:custom']).toEqualTypeOf<string[] | undefined>();
    expect(view.vorbis?.TITLE).toStrictEqual(['First', 'Second']);
    expect(view.vorbis?.MY_CUSTOM_TAG).toStrictEqual(['Custom']);
    expect(view.vorbis?.MISSING).toBeUndefined();
    expect(view['ID3v2.4']?.APIC?.[0]).toBe(picture);
    expect(view['ID3v2.4']?.APIC?.[0].data).toBe(picture.data);
    expect(metadata.native.vorbis).toBe(collector.native.vorbis);
  });

  it('builds fresh snapshots after additions, edits and replacement of raw lists', async () => {
    const collector = new MetadataCollector();
    const metadata = collector.toCommonMetadata();
    await collector.addTag('vorbis', 'TITLE', 'First');
    const first = metadata.nativeTyped;
    await collector.addTag('vorbis', 'TITLE', 'Second');
    expect(first.vorbis?.TITLE).toStrictEqual(['First']);
    expect(metadata.nativeTyped.vorbis?.TITLE).toStrictEqual(['First', 'Second']);
    metadata.native.vorbis[0].value = 'Edited';
    expect(metadata.nativeTyped.vorbis?.TITLE).toStrictEqual(['Edited', 'Second']);
    first.vorbis!.TITLE!.push('View only');
    expect(metadata.native.vorbis).toHaveLength(2);
    metadata.native = { vorbis: [{ id: 'TITLE', value: 'Replacement' }] };
    expect(metadata.nativeTyped.vorbis?.TITLE).toStrictEqual(['Replacement']);
    expect(metadata.nativeTyped).not.toBe(metadata.nativeTyped);
  });

  it('exposes the current typed view to observers without caching partial results', async () => {
    const seen: (string[] | undefined)[] = [];
    const collector = new MetadataCollector({
      observer: ({ metadata }) => {
        seen.push(metadata.nativeTyped.vorbis?.ARTIST);
      }
    });
    collector.setFormat('container', 'Ogg');
    await collector.addTag('vorbis', 'ARTIST', 'First');
    await collector.addTag('vorbis', 'ARTIST', 'Second');
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toStrictEqual(['First']);
    expect(seen.at(-1)).toStrictEqual(['First', 'Second']);
    expect(collector.toCommonMetadata().nativeTyped.vorbis?.ARTIST).toStrictEqual(['First', 'Second']);
  });

  it('uses null-prototype dictionaries for arbitrary format and identifier names', () => {
    const collector = new MetadataCollector();
    const ids = ['__proto__', 'constructor', 'toString'];
    for (const format of ['vorbis', ...ids]) {
      Object.defineProperty(collector.native, format, {
        enumerable: true,
        value: ids.flatMap(id => [
          { id, value: 'First' },
          { id, value: 'Second' }
        ])
      });
    }
    const view = collector.toCommonMetadata().nativeTyped;
    expect(Object.getPrototypeOf(view)).toBeNull();
    for (const format of Object.keys(collector.native)) {
      expect(Object.getPrototypeOf(view[format])).toBeNull();
      for (const id of ids) {
        expect(view[format]?.[id]).toStrictEqual(['First', 'Second']);
      }
    }
  });

  it('returns the typed view from buffer, stream, web stream, blob and tokenizer parsing', async () => {
    const data = await readFile(path.join(samplePath, 'flac/flac.flac'));
    const results = [
      await mm.parseBuffer(data),
      await mm.parseStream(Readable.from([data], { objectMode: false })),
      await mm.parseWebStream(Readable.toWeb(Readable.from([data], { objectMode: false }))),
      await mm.parseBlob(new Blob([data])),
      await mm.parseFromTokenizer(fromBuffer(data))
    ];
    for (const metadata of results) {
      expect(metadata.nativeTyped.vorbis?.TITLE).toStrictEqual(['Brian Eno']);
      expect(metadata.nativeTyped.vorbis).toStrictEqual(mm.orderTags(metadata.native.vorbis));
    }
  });
});

describe('function orderTags()', () => {
  it('preserves typed ID3 values and narrows tags by identifier', () => {
    const picture: mm.IPicture = { format: 'image/png', data: new Uint8Array([1]) };
    const native: mm.INativeTag<mm.IID3v24NativeTagMap>[] = [
      { id: 'TIT2', value: 'Example' },
      { id: 'APIC', value: picture },
      { id: 'TXXX', value: 'No descriptor' },
      { id: 'TXXX:custom', value: 'Custom value' },
      { id: 'POPM', value: { email: 'owner', rating: 128 } }
    ];
    const tags = mm.orderTags(native);
    expectTypeOf(tags.TIT2).toEqualTypeOf<string[] | undefined>();
    expectTypeOf(tags.APIC).toEqualTypeOf<mm.IPicture[] | undefined>();
    expectTypeOf(tags['TXXX:custom']).toEqualTypeOf<string[] | undefined>();
    expectTypeOf<{ id: 'TIT2'; value: number }>().not.toMatchTypeOf<mm.INativeTag<mm.IID3v24NativeTagMap>>();
    expect(tags.TIT2).toStrictEqual(['Example']);
    expect(tags.APIC).toStrictEqual([picture]);
    expect(tags.TXXX).toStrictEqual(['No descriptor']);
    expect(tags['TXXX:custom']).toStrictEqual(['Custom value']);

    for (const tag of native) {
      if (tag.id === 'TIT2') {
        expectTypeOf(tag.value).toEqualTypeOf<string>();
        expect(tag.value.toUpperCase()).toBe('EXAMPLE');
      } else if (tag.id === 'APIC') {
        expectTypeOf(tag.value).toEqualTypeOf<mm.IPicture>();
        expect(tag.value).toBe(picture);
      } else if (tag.id === 'POPM') {
        expectTypeOf(tag.value.counter).toEqualTypeOf<number | undefined>();
        expect(tag.value.counter).toBeUndefined();
      }
    }
  });

  it('types every supported native format and combines cross-format identifier collisions', () => {
    expectTypeOf<keyof mm.INativeTagTypeMap>().toEqualTypeOf<TagType>();
    const picture: mm.IPicture = { format: 'image/png', data: new Uint8Array([1]) };
    const apePicture: mm.IAPEv2Picture = { description: 'Front', data: picture.data };
    const collector = new MetadataCollector();
    Object.assign(collector.native, {
      vorbis: [{ id: 'TITLE', value: 'Example' }],
      APEv2: [{ id: 'Cover Art (Front)', value: apePicture }],
      asf: [{ id: 'WM/IsCompilation', value: true }],
      iTunes: [{ id: 'covr', value: picture }],
      exif: [
        { id: 'COMM', value: 'RIFF comment' },
        { id: 'bext.version', value: 2 }
      ],
      matroska: [{ id: 'track:TITLE', value: new Uint8Array([2]) }],
      AIFF: [{ id: 'NAME', value: 'Example' }],
      CAF: [{ id: 'channelLayoutDescriptions', value: [{ channelLabel: 1, channelFlags: 0, coordinates: [0, 0, 0] }] }]
    });
    const typed = collector.toCommonMetadata().nativeTyped;
    const vorbis = typed.vorbis!;
    const ape = typed.APEv2!;
    const asf = typed.asf!;
    const iTunes = typed.iTunes!;
    const riff = typed.exif!;
    const matroska = typed.matroska!;
    const aiff = typed.AIFF!;
    const caf = typed.CAF!;
    expectTypeOf(vorbis.TITLE).toEqualTypeOf<string[] | undefined>();
    expectTypeOf(vorbis.METADATA_BLOCK_PICTURE).toEqualTypeOf<
      mm.IVorbisNativeTagMap['METADATA_BLOCK_PICTURE'][] | undefined
    >();
    expectTypeOf(ape['Cover Art (Front)']).toEqualTypeOf<(string | mm.IAPEv2Picture)[] | undefined>();
    expectTypeOf(asf['WM/IsCompilation']).toEqualTypeOf<
      (string | number | bigint | boolean | Uint8Array)[] | undefined
    >();
    // Values without a data type are bytes, whatever the identifier.
    expectTypeOf(iTunes.covr).toEqualTypeOf<(string | number | mm.IPicture | Uint8Array)[] | undefined>();
    expectTypeOf(iTunes.date).toEqualTypeOf<(string | number | mm.IPicture | Uint8Array)[] | undefined>();
    expectTypeOf(riff.COMM).toEqualTypeOf<string[] | undefined>();
    expectTypeOf(riff['bext.version']).toEqualTypeOf<number[] | undefined>();
    expectTypeOf(riff['bext.umid']).toEqualTypeOf<(Uint8Array | undefined)[] | undefined>();
    expectTypeOf(matroska['track:TITLE']).toEqualTypeOf<(string | Uint8Array)[] | undefined>();
    expectTypeOf(aiff.NAME).toEqualTypeOf<string[] | undefined>();
    expectTypeOf(caf.channelLayoutDescriptions).toEqualTypeOf<
      mm.ICafNativeTagMap['channelLayoutDescriptions'][] | undefined
    >();
    expectTypeOf<mm.INativeTagValueMap['COMM']>().toEqualTypeOf<string | mm.IID3v23NativeTagMap['COMM']>();
    expectTypeOf<{ id: 'TITLE'; value: number }>().not.toMatchTypeOf<mm.INativeTag<mm.IVorbisNativeTagMap>>();
    expectTypeOf(vorbis.CUSTOM).toEqualTypeOf<unknown[] | undefined>();
    expectTypeOf(iTunes['mdta:custom']).toEqualTypeOf<unknown[] | undefined>();
    expect(vorbis.TITLE).toStrictEqual(['Example']);
    expect(ape['Cover Art (Front)']).toStrictEqual([apePicture]);
    expect(asf['WM/IsCompilation']).toStrictEqual([true]);
    expect(iTunes.covr).toStrictEqual([picture]);
    expect(riff.COMM).toStrictEqual(['RIFF comment']);
    expect(riff['bext.version']).toStrictEqual([2]);
    expect(matroska['track:TITLE']).toStrictEqual([new Uint8Array([2])]);
    expect(aiff.NAME).toStrictEqual(['Example']);
    expect(caf.channelLayoutDescriptions).toBeDefined();
    expect(caf.channelLayoutDescriptions[0]).toStrictEqual([
      { channelLabel: 1, channelFlags: 0, coordinates: [0, 0, 0] }
    ]);
  });

  it('does not infer ID3 types from an untyped or different-format list', () => {
    const native: mm.ITag[] = [{ id: 'TIT2', value: 42 }];
    const tags = mm.orderTags(native);
    expectTypeOf(tags.TIT2).toEqualTypeOf<unknown[]>();
    expectTypeOf<mm.INativeTagDict['TIT2']>().toEqualTypeOf<unknown[]>();
    expect(tags.TIT2).toStrictEqual([42]);
  });

  it('supports custom tag maps without requiring the built-in formats', () => {
    type CustomMap = { CUSTOM: { count: number } };
    type CustomTypes = { Custom: CustomMap };
    const native: mm.INativeTag<CustomMap>[] = [{ id: 'CUSTOM', value: { count: 7 } }];
    const tags = mm.orderTags(native);
    const typed: mm.ITypedNativeTags<CustomTypes> = {
      Custom: tags,
      Unmapped: { unknown: [true] }
    };
    expectTypeOf(tags.CUSTOM).toEqualTypeOf<{ count: number }[] | undefined>();
    expectTypeOf<mm.IAudioMetadata<CustomTypes>['native']>().toEqualTypeOf<mm.INativeTags>();
    expectTypeOf<mm.IAudioMetadata<CustomTypes>['nativeTyped']>().toEqualTypeOf<mm.ITypedNativeTags<CustomTypes>>();
    expectTypeOf(typed.Custom?.CUSTOM).toEqualTypeOf<{ count: number }[] | undefined>();
    expectTypeOf(typed.Unmapped?.unknown).toEqualTypeOf<unknown[] | undefined>();
    expect(typed.Custom?.CUSTOM).toStrictEqual([{ count: 7 }]);
    expect(typed.Unmapped?.unknown).toStrictEqual([true]);
  });

  for (const id of ['constructor', 'toString', '__proto__']) {
    it(`groups repeated tags named ${id}`, () => {
      const tags = mm.orderTags([
        { id, value: 'first' },
        { id: 'TITLE', value: 'Example' },
        { id, value: 'second' }
      ]);
      expect(tags[id]).toStrictEqual(['first', 'second']);
      expect(tags.TITLE).toStrictEqual(['Example']);
      expect(Object.getOwnPropertyDescriptor(tags, id)).toBeDefined();
      expect(Object.keys(tags)).to.have.members([id, 'TITLE']);
    });
  }

  it('returns an empty dictionary for no tags', () => {
    expect(Object.keys(mm.orderTags([]))).toStrictEqual([]);
  });
});

describe('Convert rating', () => {
  it('converts rating to stars', () => {
    expect(mm.ratingToStars(undefined)).toBe(0);
    expect(mm.ratingToStars(0)).toBe(1);
    expect(mm.ratingToStars(0.1)).toBe(1);
    expect(mm.ratingToStars(0.2)).toBe(2);
    expect(mm.ratingToStars(0.5)).toBe(3);
    expect(mm.ratingToStars(0.75)).toBe(4);
    expect(mm.ratingToStars(1)).toBe(5);
  });
});

describe('function getCover()', () => {
  const picture = (type?: string): mm.IPicture => ({ format: 'image/jpeg', data: new Uint8Array(), type });
  const [back, front, video] = [picture('Cover (back)'), picture('Cover (front)'), picture()];
  const metadata = (pictures?: mm.IPicture[], ...videoPictures: (mm.IPicture | undefined)[]) =>
    ({
      common: { picture: pictures },
      tracks: [{ audio: {}, common: {} }, ...videoPictures.map(picture => ({ video: { picture }, common: {} }))]
    }) as unknown as mm.IAudioMetadata;

  it('selects the front cover of the tags, or else their first picture', () => {
    expect(mm.getCover(metadata([back, front], video))).toBe(front);
    expect(mm.getCover(metadata([back], video))).toBe(back);
  });

  it('falls back to the picture of a video track', () => {
    expect(mm.getCover(metadata(undefined, undefined, video))).toBe(video);
    expect(mm.getCover(metadata([], video))).toBe(video);
  });

  it('prefers a cover in the tags of a track to the picture of a video track', () => {
    const { common, tracks } = metadata(undefined, video);
    tracks.push({ common: { picture: [back] }, native: {} } as unknown as mm.ITrack);
    tracks.push({ common: { picture: [front] }, native: {} } as unknown as mm.ITrack);
    expect(mm.getCover({ common, tracks })).toBe(front);
    expect(mm.getCover({ common: { ...common, picture: [back] }, tracks })).toBe(back);
  });

  it('is null without any picture', () => {
    expect(mm.getCover(metadata(undefined, undefined))).toBeNull();
    expect(mm.getCover(metadata())).toBeNull();
  });
});

describe('function selectCover()', () => {
  const back: mm.IPicture = { type: 'Cover (back)', format: 'image/jpeg', data: new Uint8Array([1]) };

  for (const type of ['front', 'cover', 'Cover (Front)']) {
    it(`prefers picture type ${type} over an earlier back cover`, () => {
      const front: mm.IPicture = { type, format: 'image/jpeg', data: new Uint8Array([2]) };
      expect(mm.selectCover([back, front])).toBe(front);
    });
  }

  it('returns null when no pictures are available', () => {
    expect(mm.selectCover()).toBeNull();
    expect(mm.selectCover([])).toBeNull();
  });

  it('falls back to the first picture when no front cover is identified', () => {
    const other: mm.IPicture = { format: 'image/jpeg', data: new Uint8Array([2]), name: '0' };
    expect(mm.selectCover([back, other])).toBe(back);
    expect(mm.selectCover([other])).toBe(other);
  });

  const multiCoverFiles = [
    "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3",
    "wav/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].wav",
    "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3",
    "aiff/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].aiff",
    "ape/MusicBrainz - Beth Hart - Sinner's Prayer.ape",
    "flac/MusicBrainz - Beth Hart - Sinner's Prayer.flac",
    "mp4/MusicBrainz - Beth Hart - Sinner's Prayer.m4a",
    "ogg/MusicBrainz - Beth Hart - Sinner's Prayer.ogg",
    'mp3/id3v2.4.mp3',
    'flac/issue-266.flac',
    'ape/monkeysaudio.ape'
  ];

  it('picks the front cover', async () => {
    for (const multiCoverFile of multiCoverFiles) {
      const filePath = path.join(samplePath, multiCoverFile);
      const { common } = await mm.parseFile(filePath);
      expect(common.picture).to.have.lengthOf.above(1, multiCoverFile);
      const cover = mm.selectCover(common.picture);
      expect(cover, 'Cover').toBeDefined();
      if (cover) {
        if (cover.type) {
          expect(cover.type, 'cover.type').toBe('Cover (front)');
        } else {
          expect(cover.data, 'First picture if no type is defined').toBe(common.picture![0].data);
        }
      }
    }
  });
});

describe('MimeType', () => {
  it('decodes basic MIME-types', () => {
    const mime = parseHttpContentType('audio/mpeg');
    expect(mime.type).toBe('audio');
    expect(mime.subtype).toBe('mpeg');
  });

  it('decodes MIME-type parameters', () => {
    {
      const mime = parseHttpContentType('message/external-body; access-type=URL');
      expect(mime.type).toBe('message');
      expect(mime.subtype).toBe('external-body');
      expect({ ...mime.parameters }).toStrictEqual({ 'access-type': 'URL' });
    }

    {
      const mime = parseHttpContentType('Text/HTML;Charset="utf-8"');
      expect(mime.type).toBe('text');
      expect(mime.subtype).toBe('html');
      expect({ ...mime.parameters }).toStrictEqual({ charset: 'utf-8' });
    }
  });

  it('decodes quoted parameter values, and parameters separated by white space', () => {
    const mime = parseHttpContentType('audio/ogg ; Codecs="opus, \\"x\\"" ;\trate=48000 ');
    expect(mime.type).toBe('audio');
    expect(mime.subtype).toBe('ogg');
    expect({ ...mime.parameters }).toStrictEqual({ codecs: 'opus, "x"', rate: '48000' });
  });

  it('skips empty parameters', () => {
    expect({ ...parseHttpContentType('audio/mpeg;').parameters }).toStrictEqual({});
    expect({ ...parseHttpContentType('audio/mpeg;; rate=48000 ;').parameters }).toStrictEqual({ rate: '48000' });
  });

  it.each([
    'audio',
    'audio/mpeg; rate',
    'audio/mpeg; =1',
    'audio/mpeg; rate=4 8',
    'audio/mpeg; codecs="opus',
    'audio/ogg; codecs="op\u0000us"',
    'audio/ogg; codecs="op\\\u0001us"'
  ])('rejects the invalid Content-Type %s', contentType => {
    expect(() => parseHttpContentType(contentType)).toThrow(TypeError);
  });

  it('decodes a MIME-type suffix', () => {
    const mime = parseHttpContentType('application/xhtml+xml');
    expect(mime.type).toBe('application');
    expect(mime.subtype).toBe('xhtml');
    expect(mime.suffix).toBe('xml');
  });
});

describe('Renamed common normalization', () => {
  it.each([
    ['TRCK', 'trackNumber', 'trackTotal'],
    ['TPOS', 'discNumber', 'discTotal'],
    ['MVIN', 'movementNumber', 'movementTotal']
  ] as const)('normalizes ID3 %s number and total', async (id, number, total) => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v2.4', id, '3/12');
    expect(collector.common[number]).toBe(3);
    expect(collector.common[total]).toBe(12);
  });

  for (const [number, total] of [
    ['trackNumber', 'trackTotal'],
    ['discNumber', 'discTotal'],
    ['movementNumber', 'movementTotal']
  ] as const) {
    it.each([false, true])(`preserves ${number}/${total} source priority (reversed: %s)`, async reversed => {
      const collector = new MetadataCollector();
      const tags = [
        { type: 'ID3v2.4' as const, value: '3/12' },
        { type: 'exif' as const, value: '5/7' }
      ];
      for (const tag of reversed ? tags.reverse() : tags) {
        await collector.postMap(tag.type, { id: number, value: tag.value });
      }
      expect(collector.common[number]).toBe(3);
      expect(collector.common[total]).toBe(12);
    });

    it(`omits absent ${number}/${total} values`, async () => {
      const collector = new MetadataCollector();
      await collector.postMap('ID3v2.4', { id: number, value: '0/0' });
      expect(collector.common).not.toHaveProperty(number);
      expect(collector.common).not.toHaveProperty(total);
    });
  }

  it('normalizes ID3v1 string and ID3v2 structured comments', async () => {
    const v1 = new MetadataCollector();
    await v1.addTag('ID3v1', 'comment', 'note');
    expect(v1.common.comments).toStrictEqual([{ text: 'note' }]);
    const v2 = new MetadataCollector();
    const comment = { text: 'note', language: 'eng', descriptor: 'description' };
    await v2.addTag('ID3v2.4', 'COMM', comment);
    expect(v2.common.comments).toStrictEqual([comment]);
  });

  it('types the singular CAF native information identifiers', () => {
    for (const id of ['composer', 'lyricist', 'genre'] as const) {
      const tag: mm.INativeTag<mm.ICafNativeTagMap> = { id, value: 'First,Second' };
      expect(tag.value).toBe('First,Second');
    }
  });
});

describe('common.year derived from common.date', () => {
  it('keeps the year of a higher priority date when a lower priority year follows', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v2.4', 'TDRC', '2010-05-06');
    await collector.addTag('ID3v1', 'year', '1999');
    expect(collector.common.date).toBe('2010-05-06');
    expect(collector.common.year).toBe(2010);
  });

  it('keeps the year of a higher priority date when a lower priority date follows', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v2.4', 'TDRC', '2010-05-06');
    await collector.addTag('exif', 'ICRD', '1999-01-01');
    expect(collector.common.date).toBe('2010-05-06');
    expect(collector.common.year).toBe(2010);
  });

  it('takes the year from a higher priority date that follows', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v1', 'year', '1999');
    await collector.addTag('ID3v2.4', 'TDRC', '2010-05-06');
    expect(collector.common.date).toBe('2010-05-06');
    expect(collector.common.year).toBe(2010);
  });

  it('takes the year from the selected date over a higher priority standalone year that came first', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v2.2', 'TYE', '1999');
    await collector.addTag('exif', 'ICRD', '2010-05-06');
    expect(collector.common.date).toBe('2010-05-06');
    expect(collector.common.year).toBe(2010);
  });

  it('takes the year from the selected date over a higher priority standalone year that follows', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('exif', 'ICRD', '2010-05-06');
    await collector.addTag('ID3v2.2', 'TYE', '1999');
    expect(collector.common.date).toBe('2010-05-06');
    expect(collector.common.year).toBe(2010);
  });

  it('keeps a standalone year when there is no date', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v2.2', 'TYE', '1999');
    await collector.addTag('ID3v1', 'year', '2003');
    expect(collector.common.date).toBeUndefined();
    expect(collector.common.year).toBe(1999);
  });

  it('keeps a standalone year when the selected date does not start with a year', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('ID3v2.4', 'TDRC', 'unknown');
    await collector.addTag('ID3v1', 'year', '1999');
    expect(collector.common.date).toBe('unknown');
    expect(collector.common.year).toBe(1999);
  });

  it('drops the year of a date which is replaced by a date without a year', async () => {
    const collector = new MetadataCollector();
    await collector.addTag('exif', 'ICRD', '2010-05-06');
    await collector.addTag('ID3v2.4', 'TDRC', 'unknown');
    expect(collector.common.date).toBe('unknown');
    expect(collector.common.year).toBeUndefined();
    await collector.addTag('ID3v1', 'year', '1999');
    expect(collector.common.year).toBe(1999);
  });

  it('falls back to a standalone year when the selected date loses its year', async () => {
    const seen: [string, unknown][] = [];
    const collector = new MetadataCollector({ observer: update => seen.push([update.tag.id, update.tag.value]) });
    await collector.addTag('ID3v2.4', 'TDRC', '2010-05-06');
    await collector.addTag('ID3v2.4', 'TYER', '1999');
    expect(collector.common.year).toBe(2010);
    await collector.addTag('ID3v2.4', 'TDRC', 'unknown');
    expect(collector.common.year).toBe(1999);
    expect(seen.at(-1)).toStrictEqual(['year', 1999]);
  });

  it('gives the same date and year in whichever order the tags arrive', async () => {
    const tags: [TagType, string, string][] = [
      ['ID3v2.4', 'TDRC', 'unknown'],
      ['exif', 'ICRD', '2010-05-06'],
      ['ID3v2.3', 'TYER', '1999'],
      ['ID3v1', 'year', '1987']
    ];
    const orders = (rest: typeof tags): (typeof tags)[] =>
      rest.length < 2 ? [rest] : rest.flatMap((tag, i) => orders(rest.toSpliced(i, 1)).map(order => [tag, ...order]));
    for (const order of orders(tags)) {
      const collector = new MetadataCollector();
      for (const [tagType, id, value] of order) {
        await collector.addTag(tagType, id, value);
      }
      // The selected date holds no year, so the year tag of the highest priority applies
      expect([collector.common.date, collector.common.year], JSON.stringify(order)).toStrictEqual(['unknown', 1999]);
    }
  });

  it('reports the derived year to the observer', async () => {
    const seen: [string, unknown][] = [];
    const collector = new MetadataCollector({ observer: update => seen.push([update.tag.id, update.tag.value]) });
    await collector.addTag('ID3v2.2', 'TYE', '1999');
    await collector.addTag('exif', 'ICRD', '2010-05-06');
    expect(seen.filter(([id]) => id === 'year' || id === 'date')).toStrictEqual([
      ['year', 1999],
      ['date', '2010-05-06'],
      ['year', 2010]
    ]);
  });

  it('prefers the ID3v2.4 recording year over a trailing ID3v1 year in an MP3 file', async () => {
    const text = Buffer.concat([Buffer.from([3]), Buffer.from('2010-05-06')]);
    const frameHeader = Buffer.alloc(10);
    frameHeader.write('TDRC');
    frameHeader.writeUInt32BE(text.length, 4);
    const id3v2 = Buffer.alloc(10);
    id3v2.write('ID3');
    id3v2[3] = 4;
    id3v2[9] = frameHeader.length + text.length;
    // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz
    const mpegFrame = Buffer.alloc(417);
    mpegFrame.set([0xff, 0xfb, 0x90, 0x64]);
    const id3v1 = Buffer.alloc(128);
    id3v1.write('TAG');
    id3v1.write('1999', 93);
    id3v1[127] = 255;
    const file = Buffer.concat([id3v2, frameHeader, text, mpegFrame, mpegFrame, id3v1]);

    const { common, native } = await mm.parseBuffer(file, 'audio/mpeg', { includePostHeaders: true });
    expect(Object.keys(native)).toStrictEqual(['ID3v2.4', 'ID3v1']);
    expect(common.date).toBe('2010-05-06');
    expect(common.year).toBe(2010);
  });
});

describe('number tags which hold no number', () => {
  for (const value of ['abcd', '']) {
    describe(`value "${value}"`, () => {
      it('keeps the year as a native tag only', async () => {
        const seen: string[] = [];
        const collector = new MetadataCollector({ observer: ({ tag }) => seen.push(tag.id) });
        await collector.addTag('ID3v2.3', 'TYER', value);
        expect(collector.common).not.toHaveProperty('year');
        expect(seen).not.toContain('year');
        expect(collector.toCommonMetadata().native['ID3v2.3']).toStrictEqual([{ id: 'TYER', value }]);
      });

      it('keeps the valid year of another tag, in either order', async () => {
        const tags = [
          ['ID3v1', 'year', '1999'],
          ['ID3v2.3', 'TYER', value]
        ] as const;
        for (const order of [tags, tags.toReversed()]) {
          const collector = new MetadataCollector();
          for (const [type, id, tagValue] of order) {
            await collector.addTag(type, id, tagValue);
          }
          expect(collector.common.year, JSON.stringify(order)).toBe(1999);
        }
      });

      for (const [id, commonId, valid] of [
        ['TBPM', 'bpm', 120],
        ['TXXX:originalyear', 'originalYear', 1999],
        ['TXXX:TVSEASON', 'tvSeason', 2],
        ['TXXX:DISCOGS_RELEASE_ID', 'discogsReleaseId', 1234],
        ['TXXX:DISCOGS_RATING', 'discogsRating', 4.5]
      ] as const) {
        it(`ignores ${id}, and keeps an earlier valid value`, async () => {
          const collector = new MetadataCollector();
          await collector.addTag('ID3v2.4', id, value);
          expect(collector.common).not.toHaveProperty(commonId);
          await collector.addTag('ID3v2.4', id, String(valid));
          await collector.addTag('ID3v2.4', id, value);
          expect(collector.common[commonId]).toBe(valid);
        });
      }
    });
  }
});
describe('bpm', () => {
  it('keeps a decimal bpm, as DJ software writes it', async () => {
    const vorbis = new MetadataCollector();
    await vorbis.addTag('vorbis', 'BPM', '128.5');
    expect(vorbis.common.bpm).toBe(128.5);

    const id3v2 = new MetadataCollector();
    await id3v2.addTag('ID3v2.4', 'TBPM', '128.5');
    expect(id3v2.common.bpm).toBe(128.5);
  });
});
