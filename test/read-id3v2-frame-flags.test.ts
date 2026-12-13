import { deflateSync } from 'node:zlib';
import { afterEach, assert, describe, it, vi } from 'vitest';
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

/** An MP3 file of which the tag ends with a title, to show that the frames after a flagged frame are read */
function mp3(major: Major, ...frames: Buffer[]): Buffer {
  const body = Buffer.concat([...frames, frame(major, 'TIT2', text('Title'))]);
  const audio = Buffer.concat([Buffer.of(0xff, 0xfb, 0x90, 0), Buffer.alloc(413)]);
  return Buffer.concat([Buffer.from('ID3'), Buffer.of(major, 0, 0), size(4, body.length), body, audio, audio, audio]);
}

async function parse(data: Buffer, options?: IOptions) {
  const { common, quality } = await parseBuffer(data, 'audio/mpeg', options);
  assert.strictEqual(common.title, 'Title');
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
        assert.strictEqual(common.artist, 'Artist');
        assert.isEmpty(warnings);
      });

      it('reads a compressed frame', async () => {
        const { common, warnings } = await parse(mp3(major, compressed(major, 'TPE1', text('Artist'))));
        assert.strictEqual(common.artist, 'Artist');
        assert.isEmpty(warnings);
      });

      it('reads a compressed picture which takes several chunks', async () => {
        const image = Buffer.alloc(300_000, 0xd8);
        const picture = Buffer.concat([Buffer.from('\0image/jpeg\0\x03\0', 'latin1'), image]);
        const { common } = await parse(mp3(major, compressed(major, 'APIC', picture)));
        assert.lengthOf(common.picture ?? [], 1);
        assert.isTrue(image.equals(common.picture?.[0].data as Uint8Array));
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
        assert.strictEqual((await parse(data)).common.artist, 'Artist');
      });

      it('skips an encrypted frame with a warning', async () => {
        const data = mp3(major, frame(major, 'TPE1', Buffer.from('\x80secret', 'latin1'), flag[major].encryption));
        const { common, warnings } = await parse(data);
        assert.isUndefined(common.artist);
        assert.deepEqual(warnings, ['Encrypted ID3v2 frame TPE1 skipped']);
      });

      it('skips a compressed frame with invalid data with a warning', async () => {
        const damaged = compressed(major, 'TPE1', text('Artist'));
        damaged.fill(0xaa, 14);
        const { common, warnings } = await parse(mp3(major, damaged));
        assert.isUndefined(common.artist);
        assert.lengthOf(warnings, 1);
        assert.match(warnings[0], /^Compressed ID3v2 frame TPE1 skipped: /);
      });

      it('limits the decompressed length of all frames of a tag', async () => {
        const large = (id: string) => compressed(major, id, text('x'.repeat(60_000)));
        const inflate = vi.spyOn(globalThis, 'DecompressionStream');
        const data = mp3(major, large('TPE1'), large('TALB'), compressed(major, 'TCOM', text('Composer')));
        const { common, warnings } = await parse(data, { maxMemoryAllocation: 100_000 });
        assert.lengthOf(common.artist ?? '', 60_000);
        assert.isUndefined(common.album);
        assert.deepEqual(warnings, [
          'Compressed ID3v2 frame TALB skipped: decompressed data exceeds allocation limit',
          'Compressed ID3v2 frame TCOM skipped: decompressed data exceeds allocation limit'
        ]);
        assert.lengthOf(inflate.mock.calls, 2, 'nothing is decompressed beyond the limit');
      });

      it('counts a damaged frame towards the limit', async () => {
        const damaged = compressed(major, 'TPE1', text('x'.repeat(60_000)));
        damaged[damaged.length - 1] ^= 0xff; // Checksum
        const data = mp3(major, damaged, compressed(major, 'TALB', text('Album')));
        const { common, warnings } = await parse(data, { maxMemoryAllocation: 70_000 });
        assert.isUndefined(common.artist);
        assert.isUndefined(common.album);
        assert.lengthOf(warnings, 2);
        assert.strictEqual((await parse(data)).common.album, 'Album');
      });

      it('does not decompress a picture with skipCovers', async () => {
        const inflate = vi.spyOn(globalThis, 'DecompressionStream');
        const picture = Buffer.from('\0image/jpeg\0\x03\0\xff\xd8\xff', 'latin1');
        const { common, warnings } = await parse(mp3(major, compressed(major, 'APIC', picture)), { skipCovers: true });
        assert.isUndefined(common.picture);
        assert.isEmpty(warnings);
        assert.lengthOf(inflate.mock.calls, 0);
      });

      it('skips a compressed frame when the runtime cannot decompress', async () => {
        vi.stubGlobal('DecompressionStream', undefined);
        const { common, warnings } = await parse(mp3(major, compressed(major, 'TPE1', text('Artist'))));
        assert.isUndefined(common.artist);
        assert.deepEqual(warnings, ['Compressed ID3v2 frame TPE1 skipped: this runtime cannot decompress']);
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
        assert.strictEqual(format.chapters?.[0].title, 'Chapter');
        assert.deepEqual(
          quality.warnings.map(warning => warning.message),
          ['Compressed or encrypted embedded ID3v2 frame TIT3 skipped']
        );
      });

      it('writes the fields of flagged frames when the tag is replaced', async () => {
        const data = mp3(
          major,
          compressed(major, 'TPE1', text('Artist')),
          frame(major, 'TALB', Buffer.concat([group, text('Album')]), flag[major].grouping)
        );
        const { common } = await parseBuffer(data, 'audio/mpeg');
        const written = await parseBuffer(await updateBuffer(data, common, { replaceId3: true }), 'audio/mpeg');
        assert.strictEqual(written.common.artist, 'Artist');
        assert.strictEqual(written.common.album, 'Album');
      });
    });
  }

  it('reads an unsynchronised ID3v2.4 frame with a group identifier and a data length', async () => {
    const body = Buffer.concat([Buffer.of(0), Buffer.from('ÿ\0Artist', 'latin1')]);
    const flags = flag[4].grouping | flag[4].unsynchronisation | flag[4].dataLength;
    const data = mp3(4, frame(4, 'TPE1', Buffer.concat([group, size(4, body.length - 1), body]), flags));
    assert.strictEqual((await parse(data)).common.artist, 'ÿArtist');
  });
});
