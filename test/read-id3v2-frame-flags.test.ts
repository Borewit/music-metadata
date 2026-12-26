import { deflateSync } from 'node:zlib';
import { type IOptions, parseBuffer, updateBuffer } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';

type Major = 3 | 4;

const text = (value: string) => Buffer.from(`\0${value}`, 'latin1');
const group = Buffer.of(0x80);

/** The format flags of a frame: the bits differ between the versions */
const flag = {
  3: { compression: 0x80, encryption: 0x40, grouping: 0x20 },
  4: { grouping: 0x40, compression: 0x08, encryption: 0x04, unsynchronisation: 0x02, dataLength: 0x01 }
} as const;

function size(major: Major, value: number): Buffer {
  const data = Buffer.alloc(4);
  if (major === 4) {
    UINT32SYNCSAFE.put(data, 0, value);
  } else {
    data.writeUInt32BE(value);
  }
  return data;
}

function frame(major: Major, id: string, data: Buffer, flags = 0): Buffer {
  return Buffer.concat([Buffer.from(id), size(major, data.length), Buffer.of(0, flags), data]);
}

function compressed(major: Major, id: string, body: Buffer): Buffer {
  const flags = major === 3 ? flag[3].compression : flag[4].compression | flag[4].dataLength;
  return frame(major, id, Buffer.concat([size(major, body.length), deflateSync(body)]), flags);
}

function tag(major: Major, ...frames: Buffer[]): Buffer {
  const body = Buffer.concat(frames);
  return Buffer.concat([Buffer.from('ID3'), Buffer.of(major, 0, 0), size(4, body.length), body]);
}

function chunk(id: string, data: Buffer, littleEndian = false): Buffer {
  const header = Buffer.alloc(8);
  header.write(id);
  header[littleEndian ? 'writeUInt32LE' : 'writeUInt32BE'](data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

/** A chunk with a 64-bit length */
function chunk64(id: string, data: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header.write(id);
  header.writeBigUInt64BE(BigInt(data.length), 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

/** Files with a chunk for each tag */
const containers: [name: string, mimeType: string, file: (tags: Buffer[]) => Buffer][] = [
  [
    'WAV',
    'audio/wav',
    tags => chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), ...tags.map(data => chunk('id3 ', data, true))]), true)
  ],
  [
    'AIFF',
    'audio/aiff',
    tags => chunk('FORM', Buffer.concat([Buffer.from('AIFF'), ...tags.map(data => chunk('ID3 ', data))]))
  ],
  [
    'DSDIFF',
    'audio/dff',
    tags => chunk64('FRM8', Buffer.concat([Buffer.from('DSD '), ...tags.map(data => chunk64('ID3 ', data))]))
  ]
];

/** An MP3 file of which the tag ends with a title, to show that the frames after a flagged frame are read */
function mp3(major: Major, ...frames: Buffer[]): Buffer {
  const audio = Buffer.concat([Buffer.of(0xff, 0xfb, 0x90, 0), Buffer.alloc(413)]);
  return Buffer.concat([tag(major, ...frames, frame(major, 'TIT2', text('Title'))), audio, audio, audio]);
}

async function parse(data: Buffer, options?: IOptions) {
  const { common, quality } = await parseBuffer(data, 'audio/mpeg', options);
  expect(common.title).toBe('Title');
  return { common, warnings: quality.warnings.map(warning => warning.message) };
}

describe('ID3v2 frame format flags', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const major of [3, 4] as const) {
    describe(`ID3v2.${major}`, () => {
      it('reads a frame with a group identifier', async () => {
        const data = mp3(major, frame(major, 'TPE1', Buffer.concat([group, text('Artist')]), flag[major].grouping));
        const { common, warnings } = await parse(data);
        expect(common.artist).toBe('Artist');
        expect(warnings).toHaveLength(0);
      });

      it('reads a compressed frame', async () => {
        const { common, warnings } = await parse(mp3(major, compressed(major, 'TPE1', text('Artist'))));
        expect(common.artist).toBe('Artist');
        expect(warnings).toHaveLength(0);
      });

      it('reads a compressed picture which takes several chunks', async () => {
        const image = Buffer.alloc(300_000, 0xd8);
        const picture = Buffer.concat([Buffer.from('\0image/jpeg\0\x03\0', 'latin1'), image]);
        const { common } = await parse(mp3(major, compressed(major, 'APIC', picture)));
        expect(common.picture ?? []).toHaveLength(1);
        expect(image.equals(common.picture?.[0].data as Uint8Array)).toBe(true);
      });

      it('reads a compressed frame with a group identifier', async () => {
        const body = text('Artist');
        // ID3v2.3 has the length before the group identifier, ID3v2.4 after it
        const info = major === 3 ? [size(3, body.length), group] : [group, size(4, body.length)];
        const flags =
          major === 3
            ? flag[3].compression | flag[3].grouping
            : flag[4].compression | flag[4].grouping | flag[4].dataLength;
        const data = mp3(major, frame(major, 'TPE1', Buffer.concat([...info, deflateSync(body)]), flags));
        expect((await parse(data)).common.artist).toBe('Artist');
      });

      it('skips an encrypted frame with a warning', async () => {
        const data = mp3(major, frame(major, 'TPE1', Buffer.from('\x80secret', 'latin1'), flag[major].encryption));
        const { common, warnings } = await parse(data);
        expect(common.artist).toBeUndefined();
        expect(warnings).toStrictEqual(['Encrypted ID3v2 frame TPE1 skipped']);
      });

      it('skips a compressed frame with invalid data with a warning', async () => {
        const damaged = compressed(major, 'TPE1', text('Artist'));
        damaged.fill(0xaa, 14);
        const { common, warnings } = await parse(mp3(major, damaged));
        expect(common.artist).toBeUndefined();
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/^Compressed ID3v2 frame TPE1 skipped: /);
      });

      it('limits the decompressed length of all frames of a tag', async () => {
        const large = (id: string) => compressed(major, id, text('x'.repeat(60_000)));
        const inflate = vi.spyOn(globalThis, 'DecompressionStream');
        const data = mp3(major, large('TPE1'), large('TALB'), compressed(major, 'TCOM', text('Composer')));
        const { common, warnings } = await parse(data, { maxMemoryAllocation: 100_000 });
        expect(common.artist ?? '').toHaveLength(60_000);
        expect(common.album).toBeUndefined();
        expect(warnings).toStrictEqual([
          'Compressed ID3v2 frame TALB skipped: decompressed data exceeds allocation limit',
          'Compressed ID3v2 frame TCOM skipped: decompressed data exceeds allocation limit'
        ]);
        expect(inflate.mock.calls, 'nothing is decompressed beyond the limit').toHaveLength(2);
      });

      it('limits the decompressed length of the frames of successive tags', async () => {
        const large = (id: string) => tag(major, compressed(major, id, text('x'.repeat(60_000))));
        const data = Buffer.concat([large('TPE1'), large('TALB'), mp3(major)]);
        const options = { maxMemoryAllocation: 100_000 };
        // The limit applies to each input, also when the options are reused
        for (let i = 0; i < 2; ++i) {
          const { common, warnings } = await parse(data, options);
          expect(common.artist ?? '').toHaveLength(60_000);
          expect(common.album).toBeUndefined();
          expect(warnings).toStrictEqual([
            'Compressed ID3v2 frame TALB skipped: decompressed data exceeds allocation limit'
          ]);
        }
        expect((await parse(data)).common.album ?? '').toHaveLength(60_000);
      });

      for (const [name, mimeType, file] of containers) {
        it(`limits the decompressed length of the frames of all tags in ${name}`, async () => {
          const large = (id: string) => tag(major, compressed(major, id, text('x'.repeat(60_000))));
          const data = file([large('TPE1'), large('TALB')]);
          const { common, quality } = await parseBuffer(data, mimeType, { maxMemoryAllocation: 100_000 });
          expect(common.artist ?? '').toHaveLength(60_000);
          expect(common.album).toBeUndefined();
          expect(quality.warnings.map(warning => warning.message)).toContain(
            'Compressed ID3v2 frame TALB skipped: decompressed data exceeds allocation limit'
          );
          expect((await parseBuffer(data, mimeType)).common.album ?? '').toHaveLength(60_000);
        });
      }

      it('counts a damaged frame towards the limit', async () => {
        const damaged = compressed(major, 'TPE1', text('x'.repeat(60_000)));
        damaged[damaged.length - 1] ^= 0xff; // Checksum
        const data = mp3(major, damaged, compressed(major, 'TALB', text('Album')));
        const { common, warnings } = await parse(data, { maxMemoryAllocation: 70_000 });
        expect(common.artist).toBeUndefined();
        expect(common.album).toBeUndefined();
        expect(warnings).toHaveLength(2);
        expect((await parse(data)).common.album).toBe('Album');
      });

      it('does not decompress a picture with skipCovers', async () => {
        const inflate = vi.spyOn(globalThis, 'DecompressionStream');
        const picture = Buffer.from('\0image/jpeg\0\x03\0\xff\xd8\xff', 'latin1');
        const { common, warnings } = await parse(mp3(major, compressed(major, 'APIC', picture)), { skipCovers: true });
        expect(common.picture).toBeUndefined();
        expect(warnings).toHaveLength(0);
        expect(inflate.mock.calls).toHaveLength(0);
      });

      it('skips a compressed frame when the runtime cannot decompress', async () => {
        vi.stubGlobal('DecompressionStream', undefined);
        const { common, warnings } = await parse(mp3(major, compressed(major, 'TPE1', text('Artist'))));
        expect(common.artist).toBeUndefined();
        expect(warnings).toStrictEqual(['Compressed ID3v2 frame TPE1 skipped: this runtime cannot decompress']);
      });

      it('reads the flags of the frames of a chapter', async () => {
        const chapter = Buffer.concat([
          Buffer.from('ch1\0'),
          Buffer.of(0, 0, 0, 0, 0, 0, 3, 0xe8),
          Buffer.alloc(8, 0xff),
          frame(major, 'TIT2', Buffer.concat([group, text('Chapter')]), flag[major].grouping),
          compressed(major, 'TIT3', text('Skipped'))
        ]);
        const { format, quality } = await parseBuffer(mp3(major, frame(major, 'CHAP', chapter)), 'audio/mpeg');
        expect(format.chapters?.[0].title).toBe('Chapter');
        expect(quality.warnings.map(warning => warning.message)).toStrictEqual([
          'Compressed or encrypted embedded ID3v2 frame TIT3 skipped'
        ]);
      });

      it('writes the fields of flagged frames when the tag is replaced', async () => {
        const data = mp3(
          major,
          compressed(major, 'TPE1', text('Artist')),
          frame(major, 'TALB', Buffer.concat([group, text('Album')]), flag[major].grouping)
        );
        const { common } = await parseBuffer(data, 'audio/mpeg');
        const written = await parseBuffer(await updateBuffer(data, common, { replaceId3: true }), 'audio/mpeg');
        expect(written.common.artist).toBe('Artist');
        expect(written.common.album).toBe('Album');
      });
    });
  }

  it('limits the decompressed length of the frames of all tags when writing', async () => {
    const large = Buffer.alloc(40 * 1024 * 1024, 'x');
    large[0] = 0;
    const largeTag = tag(4, compressed(4, 'TPE1', large));
    const data = Buffer.concat([largeTag, largeTag, tag(4, compressed(4, 'TALB', text('Album'))), mp3(4)]);
    const inflate = vi.spyOn(globalThis, 'DecompressionStream');
    const written = await updateBuffer(data, { composers: ['Composer'] });
    // The second large frame exceeds the limit, after which nothing is decompressed
    expect(inflate.mock.calls).toHaveLength(2);
    // Frames which are not decompressed are kept
    const count = (id: string) => Buffer.from(written).toString('latin1').split(id).length - 1;
    expect(count('TPE1')).toBe(2);
    expect(count('TALB')).toBe(1);
  });

  it('reads an unsynchronised ID3v2.4 frame with a group identifier and a data length', async () => {
    const body = Buffer.concat([Buffer.of(0), Buffer.from('ÿ\0Artist', 'latin1')]);
    const flags = flag[4].grouping | flag[4].unsynchronisation | flag[4].dataLength;
    const data = mp3(4, frame(4, 'TPE1', Buffer.concat([group, size(4, body.length - 1), body]), flags));
    expect((await parse(data)).common.artist).toBe('ÿArtist');
  });
});
