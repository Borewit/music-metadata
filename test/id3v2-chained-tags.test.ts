import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { parseBuffer, parseFile, updateBuffer } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import { samplePath } from './helpers/util.js';

type Frame = [id: string, body: Buffer];

const latin = (text: string) => Buffer.from(text, 'latin1');
const text = (id: string, ...values: string[]): Frame => [id, latin(`\0${values.join('\0')}`)];
const user = (description: string, value: string): Frame => ['TXXX', latin(`\0${description}\0${value}`)];
const comment = (language: string, descriptor: string, value: string): Frame => [
  'COMM',
  latin(`\0${language}${descriptor}\0${value}`)
];
const picture = (type: number, data: number): Frame => [
  'APIC',
  Buffer.concat([latin('\0image/jpeg\0'), Buffer.of(type, 0, 0xff, 0xd8, 0xff, data)])
];

function tag(major: number, ...frames: Frame[]): Buffer {
  const body = Buffer.concat(
    frames.map(([id, data]) => {
      const size = Buffer.alloc(4);
      if (major === 4) {
        UINT32SYNCSAFE.put(size, 0, data.length);
      } else {
        size.writeUInt32BE(data.length);
      }
      return major === 2
        ? Buffer.concat([latin(id), size.subarray(1), data])
        : Buffer.concat([latin(id), size, Buffer.alloc(2), data]);
    })
  );
  const header = Buffer.concat([latin('ID3'), Buffer.of(major, 0, 0), Buffer.alloc(4)]);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body]);
}

const frame = Buffer.concat([Buffer.of(0xff, 0xfb, 0x90, 0), Buffer.alloc(413)]);
const mp3 = (...tags: Buffer[]) => Buffer.concat([...tags, frame, frame, frame, frame, frame]);
const parse = (data: Uint8Array) => parseBuffer(data, 'audio/mpeg');

describe('Successive ID3v2 tags', () => {
  it('replaces only the SLT frame with the same language and descriptor', async () => {
    const slt = (language: string, descriptor: string, line: string): Frame => [
      'SLT',
      latin(`\0${language}\x02\x01${descriptor}\0${line}\0\0\0\0\x01`)
    ];
    const { common } = await parse(
      mp3(
        tag(2, slt('eng', 'A', 'Old'), slt('fra', 'A', 'Bonjour'), slt('eng', 'B', 'Hi')),
        tag(2, slt('eng', 'A', 'Hello'))
      )
    );
    expect(common.lyrics?.map(lyrics => lyrics.syncText[0].text)).toEqual(['Bonjour', 'Hi', 'Hello']);
  });

  for (const major of [3, 4]) {
    it(`lets the last ID3v2.${major} tag replace the same frames of the earlier ones`, async () => {
      const { common, native, format } = await parse(
        mp3(
          tag(major, text('TPE1', 'Muse'), text('TALB', 'Album'), text('TCON', 'Rock')),
          Buffer.alloc(20),
          tag(major, text('TPE1', 'Other'), text('TIT2', 'Title')),
          tag(major, text('TCON', 'Pop'))
        )
      );
      expect(common.artist).toBe('Other');
      expect(common.artists, 'the artists are not merged').toBeUndefined();
      expect(common.album).toBe('Album');
      expect(common.title).toBe('Title');
      expect(common.genres).toStrictEqual(['Pop']);
      expect(native[`ID3v2.${major}`].map(({ id }) => id)).toStrictEqual(['TALB', 'TPE1', 'TIT2', 'TCON']);
      expect(format.tagTypes).toStrictEqual([`ID3v2.${major}`]);
    });
  }

  const earlier: Frame[] = [
    user('Mood', 'Calm'),
    user('Other', 'Kept'),
    comment('eng', '', 'English'),
    comment('dut', '', 'Dutch'),
    picture(3, 1),
    picture(4, 2)
  ];
  const later: Frame[] = [user('MOOD', 'Wild'), comment('eng', '', 'New'), picture(3, 3)];
  const expected = (common: Awaited<ReturnType<typeof parse>>['common']) => {
    expect(common.mood).toBe('Wild');
    expect(common.customTags).toStrictEqual([{ name: 'Other', value: 'Kept' }]);
    expect(common.comments?.map(({ language, text }) => [language, text])).toStrictEqual([
      ['dut', 'Dutch'],
      ['eng', 'New']
    ]);
    expect(common.picture?.map(({ type, data }) => [type, data[3]])).toStrictEqual([
      ['Cover (back)', 2],
      ['Cover (front)', 3]
    ]);
  };

  it('tells frames with the same ID apart by their description, language or type', async () => {
    expected((await parse(mp3(tag(4, ...earlier), tag(4, ...later)))).common);
  });

  it('writes what it reads', async () => {
    const source = mp3(
      tag(4, ...earlier, text('TPE1', 'Muse'), text('TLEN', '1')),
      tag(4, ...later, text('TPE1', 'Other'), text('TLEN', '2'))
    );
    const { common } = await parse(source);
    for (const output of [
      await updateBuffer(source, { title: 'New' }),
      await updateBuffer(source, { ...common, title: 'New' }, { replaceId3: true })
    ]) {
      const written = await parse(output);
      expected(written.common);
      expect(written.common.title).toBe('New');
      expect(written.common.artist).toBe('Other');
      expect(written.native['ID3v2.4'].filter(({ id }) => id === 'TLEN').map(({ value }) => value)).toStrictEqual([
        '2'
      ]);
    }
  });

  it('keeps pictures of the same type with another description', async () => {
    const page = (description: string): Frame => ['APIC', latin(`\0image/jpeg\0\x05${description}\0\xff\xd8\xff`)];
    const { common } = await parse(mp3(tag(4, page('Page 1'), page('Page 2')), tag(4, page('Page 2'))));
    expect(common.picture?.map(({ description }) => description)).toStrictEqual(['Page 1', 'Page 2']);
  });

  it('writes the last of the frames which the reader does not read', async () => {
    const source = mp3(tag(4, ['RBUF', Buffer.of(1, 1, 1)]), tag(4, ['RBUF', Buffer.of(2, 2, 2)]));
    const output = Buffer.from(await updateBuffer(source, { title: 'New' }));
    expect(output.includes(Buffer.of(2, 2, 2))).toBe(true);
    expect(output.includes(Buffer.of(1, 1, 1))).toBe(false);
  });

  it.each<[string, Frame, Frame]>([
    ['credits', ['TMCL', latin('\0Piano\0Ann')], ['TMCL', latin('\0')]],
    ['synchronised lyrics', ['SYLT', latin('\0eng\x02\x01\0Line\0\0\0\0\x01')], ['SYLT', latin('\0eng\x02\x01\0')]],
    ['a grouping', ['GRP1', latin('\x03Grouping')], ['GRP1', Buffer.of(1, 0xfe, 0xff, 0x41)]]
  ])('keeps %s when the later frame is empty or cannot be decoded', async (_name, filled, unusable) => {
    const fields = ({ common }: Awaited<ReturnType<typeof parse>>) =>
      JSON.stringify([common['performer:instrument'], common.lyrics, common.grouping]);
    const expected = fields(await parse(mp3(tag(4, filled))));
    expect(expected).not.toBe('[null,null,null]');
    const source = mp3(tag(4, filled), tag(4, unusable));
    expect(fields(await parse(source))).toBe(expected);
    expect(fields(await parse(await updateBuffer(source, { album: 'New' })))).toBe(expected);
  });

  it('writes all volume adjustments, which have an identification', async () => {
    const volume = (name: string): Frame => ['RVA2', latin(`${name}\0\x01\0\x01\0`)];
    const source = mp3(tag(4, volume('album')), tag(4, volume('track')));
    const output = Buffer.from(await updateBuffer(source, { title: 'New' }));
    expect(output.includes('RVA2') && output.includes('album') && output.includes('track')).toBe(true);
  });

  describe('frames with format flags', () => {
    /** A tag with one ID3v2.4 frame */
    const flagged = (flags: number, ...body: Buffer[]) => {
      const data = tag(4, ['TIT2', Buffer.concat(body)]);
      data[19] = flags;
      return data;
    };
    const length = Buffer.of(0, 0, 0, 6);
    const readable = tag(4, text('TIT2', 'First'));
    const last = latin('\0Last!');

    for (const [name, later, title] of [
      ['an encrypted', flagged(0x04, Buffer.of(1), last), 'First'],
      ['a damaged compressed', flagged(0x09, length, last), 'First'],
      ['a compressed', flagged(0x09, length, deflateSync(last)), 'Last!'],
      ['a grouped', flagged(0x40, Buffer.of(1), last), 'Last!']
    ] as const) {
      it(`gives the same title before and after an update with ${name} frame`, async () => {
        const source = mp3(readable, later);
        expect((await parse(source)).common.title).toBe(title);
        const { common } = await parse(await updateBuffer(source, { album: 'New' }));
        expect(common.title).toBe(title);
        expect(common.album).toBe('New');
      });
    }
  });

  describe('chapters', () => {
    const chapter = (label: string, title: string): Frame => {
      const embedded = tag(4, text('TIT2', title)).subarray(10);
      const times = Buffer.concat([Buffer.alloc(4), Buffer.of(0, 0, 4, 0), Buffer.alloc(8, 0xff)]);
      return ['CHAP', Buffer.concat([latin(`${label}\0`), times, embedded])];
    };
    const titles = async (...tags: Buffer[]) => (await parse(mp3(...tags))).format.chapters?.map(({ title }) => title);

    it('replaces a chapter with the same element ID, which is case-sensitive', async () => {
      expect(
        await titles(tag(4, chapter('Intro', 'One'), chapter('intro', 'Two')), tag(4, chapter('intro', 'New')))
      ).toStrictEqual(['One', 'New']);
    });

    it('uses the chapters of the last tag which has them, among different versions', async () => {
      const middle = tag(4, chapter('a', 'Middle'));
      middle[3] = 3; // The sizes are the same in ID3v2.3
      expect(await titles(tag(4, chapter('a', 'First')), middle, tag(4, chapter('a', 'Last')))).toStrictEqual(['Last']);
      expect(await titles(tag(4, chapter('a', 'First')), middle, tag(4, text('TIT2', 'Title')))).toStrictEqual([
        'Middle'
      ]);
    });

    it('keeps the chapters when a tag of another version has none', async () => {
      expect(
        await titles(tag(4, chapter('a', 'One')), tag(3, text('TALB', 'Album')), tag(4, text('TIT2', 'Title')))
      ).toStrictEqual(['One']);
    });
  });

  it('keeps a frame when the later one is empty', async () => {
    const { common, native } = await parse(mp3(tag(4, text('TPE1', 'Muse')), tag(4, text('TPE1', ''))));
    expect(common.artist).toBe('Muse');
    expect(native['ID3v2.4']).toHaveLength(1);
  });

  it('keeps a user URL when the later one is empty', async () => {
    const url = (value: string): Frame => ['WXXX', latin(`\0Shop\0${value}`)];
    const { native } = await parse(mp3(tag(4, url('https://example.com/')), tag(4, url(''))));
    expect(native['ID3v2.4'].map(({ value }) => value)).toStrictEqual([
      { description: 'Shop', url: 'https://example.com/' }
    ]);
  });

  it('does not combine the year of a tag with the day of an earlier one', async () => {
    const { common } = await parse(
      mp3(tag(3, text('TYER', '2019'), text('TDAT', '0305')), tag(3, text('TYER', '2020')))
    );
    expect(common.date).toBe('2020');
  });

  it('keeps all values within a tag, and tags of different versions apart', async () => {
    const { common, native } = await parse(
      mp3(tag(4, text('TPE1', 'A', 'B'), text('TALB', 'Album 4')), tag(3, text('TPE1', 'C'), text('TALB', 'Album 3')))
    );
    expect(common.artists).toStrictEqual(['A', 'B']);
    expect(common.album).toBe('Album 4');
    expect(native['ID3v2.4']).toHaveLength(3);
    expect(native['ID3v2.3']).toHaveLength(2);
  });

  it('keeps the earlier tag when a later one is cut off', async () => {
    const cutOff = tag(4, text('TPE1', 'Other')).subarray(0, 5);
    const { common } = await parse(Buffer.concat([tag(4, text('TPE1', 'Muse')), cutOff]));
    expect(common.artist).toBe('Muse');
  });

  it('reads a file with two ID3v2.4 tags', async () => {
    const { common, native } = await parseFile(path.join(samplePath, 'mp3/id3-multi-01.mp3'));
    expect(common.artist).toBe('CooL');
    expect(common.genres).toStrictEqual(['dance']);
    // The tags hold '1/13' and '1'
    expect(native['ID3v2.4'].filter(({ id }) => id === 'TRCK').map(({ value }) => value)).toStrictEqual(['1']);
  });
});
