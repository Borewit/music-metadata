import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseBuffer, updateBuffer, updateFile } from '../lib/index.js';
import { MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import { encodeFrame, syncSafe } from '../lib/write/id3v2/frames.js';
import { samplePath } from './helpers/util.js';

const sample = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");

const input = await readFile(sample);

const audioOffset = (data: Uint8Array) => (data[0] === 73 ? 10 + syncSafe(data, 6) : 0);

const payload = input.subarray(audioOffset(input));

function tag(body: Uint8Array): Uint8Array {
  const header = Uint8Array.of(73, 68, 51, 4, 0, 0, 0, 0, 0, 0);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body, payload]);
}

const aacDirectory = path.join(samplePath, 'aac');

const aacBare = await readFile(path.join(aacDirectory, 'adts-mpeg4-2.aac'));

describe('audio which does not directly follow the ID3 tag', () => {
  const samples = path.join(samplePath, 'mp3');
  const junk = Buffer.alloc(300, 0x55);
  const text = (id: string, value: string) => encodeFrame({ id, flags: 0, data: Buffer.from(`\x03${value}`) });
  const emptyTag = tag(Buffer.alloc(0)).subarray(0, 10);

  it.each([
    ['Sleep Away.mp3', 29228],
    ["04 - You Don't Know.mp3", 2180],
    ['leading-junk-65535.mp3', 39]
  ])('keeps the bytes between the tag and the first frame of %s', async (name, tagLength) => {
    const source = await readFile(path.join(samples, name));
    const trailer = source.subarray(-128, -125).toString() === 'TAG' ? 128 : 0;
    const output = await updateBuffer(source, { title: 'Behind other bytes' }, { replaceId3: true });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(
      source.subarray(tagLength, source.length - trailer)
    );
    const [before, after] = await Promise.all(
      [source, output].map(data => parseBuffer(data, undefined, { duration: true }))
    );
    expect(after.common.title).toBe('Behind other bytes');
    expect(after.format.numberOfSamples).toBe(before.format.numberOfSamples);
  });

  it.each([
    ['id3-multi-01.mp3', 440455],
    ['id3-multi-02.mp3', 31217],
    ['issue_77_empty_tag.mp3', 79037]
  ])('replaces every leading tag of %s', async (name, tagsLength) => {
    const source = await readFile(path.join(samples, name));
    const output = await updateBuffer(source, { title: 'One tag' }, { replaceId3: true });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(source.subarray(tagsLength, -128));
    const { common, native } = await parseBuffer(output);
    expect(Object.keys(native)).toEqual(['ID3v2.4']);
    expect(common.title).toBe('One tag');
  });

  it('updates ID3v2.4 tags which follow each other as one tag', async () => {
    const first = tag(Buffer.concat([text('TIT2', 'First title'), text('TALB', 'Album')]));
    const second = tag(Buffer.concat([text('TIT2', 'Second title'), text('TPE1', 'Artist')]));
    const source = Buffer.concat([
      first.subarray(0, first.length - payload.length),
      Buffer.alloc(20),
      second.subarray(0, second.length - payload.length),
      emptyTag,
      payload
    ]);
    const output = await updateBuffer(source, { title: 'New title' });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(payload);
    const { common, native } = await parseBuffer(output);
    expect(native['ID3v2.4'].map(({ id, value }) => [id, value])).toEqual([
      ['TALB', 'Album'],
      ['TIT2', 'New title'],
      ['TPE1', 'Artist']
    ]);
    expect(common).toMatchObject({ title: 'New title', album: 'Album', artist: 'Artist' });
  });

  it.each([
    ['in one tag', false],
    ['in tags which follow each other', true]
  ])('keeps the number and the total the parser reads from frames which repeat %s', async (_name, stacked) => {
    const pairs = (value: string) => Buffer.concat(['TRCK', 'TPOS', 'MVIN'].map(id => text(id, value)));
    const tags = stacked
      ? [tag(pairs('1/10')), tag(pairs('2/12'))].map(data => data.subarray(0, data.length - payload.length))
      : [tag(Buffer.concat([pairs('1/10'), pairs('2/12')])).subarray(0, -payload.length)];
    const source = Buffer.concat([...tags, payload]);
    // Within a tag the last number and the first total, of successive tags those of the last tag
    const total = stacked ? 12 : 10;
    const read = {
      trackNumber: 2,
      trackTotal: total,
      discNumber: 2,
      discTotal: total,
      movementNumber: 2,
      movementTotal: total
    };
    expect((await parseBuffer(source)).common).toMatchObject(read);
    const patch = { trackTotal: 99, discNumber: 7, movementTotal: 5 };
    const output = await updateBuffer(source, patch);
    expect((await parseBuffer(output)).common).toMatchObject({ ...read, ...patch });
    expect((await parseBuffer(output)).native['ID3v2.4'].map(({ id, value }) => [id, value])).toEqual([
      ['TRCK', '2/99'],
      ['TPOS', `7/${total}`],
      ['MVIN', '2/5']
    ]);
  });

  it.each([
    ['a number', '1/10', '0/12', { trackTotal: 99, discTotal: 99, movementTotal: 99 }, '1/99'],
    ['a total', '1/0', '2/12', { trackNumber: 7, discNumber: 7, movementNumber: 7 }, '7/12']
  ])('skips %s of zero in frames which repeat, as the parser does', async (_name, first, second, patch, written) => {
    const pairs = (value: string) => Buffer.concat(['TRCK', 'TPOS', 'MVIN'].map(id => text(id, value)));
    const source = tag(Buffer.concat([pairs(first), pairs(second)]));
    const before = (await parseBuffer(source)).common;
    const output = await updateBuffer(source, patch);
    expect((await parseBuffer(output)).common).toMatchObject({
      ...Object.fromEntries(
        Object.keys({ ...patch, trackNumber: 0, trackTotal: 0 }).map(key => [key, before[key as 'trackNumber']])
      ),
      ...patch
    });
    expect((await parseBuffer(output)).native['ID3v2.4'].map(({ id, value }) => [id, value])).toEqual([
      ['TRCK', written],
      ['TPOS', written],
      ['MVIN', written]
    ]);
  });

  it.each([
    ['TRCK', { trackNumber: 3, trackTotal: 4 }, { trackTotal: 9 }],
    ['TPOS', { discNumber: 3, discTotal: 4 }, { discTotal: 9 }]
  ])('replaces %s without reading a frame which cannot be read', async (id, complete, partial) => {
    const unreadable = encodeFrame({ id, flags: 0, data: Buffer.from('\x092/12', 'latin1') });
    const source = tag(Buffer.concat([text(id, '1/10'), unreadable]));
    const output = await updateBuffer(source, complete);
    expect((await parseBuffer(output)).native['ID3v2.4'].map(({ id, value }) => [id, value])).toEqual([[id, '3/4']]);
    await expect(updateBuffer(source, partial)).rejects.toThrow('Invalid ID3 text encoding');
  });

  it('carries the frames without a common field of each tag which is replaced', async () => {
    const priv = (owner: string) =>
      encodeFrame({ id: 'PRIV', flags: 0, data: Buffer.from(`${owner}\0\x01\x02`, 'latin1') });
    const tags = [
      tag(Buffer.concat([text('TIT2', 'First title'), priv('first')])),
      tag(Buffer.concat([text('TALB', 'Album'), priv('second')]))
    ].map(data => data.subarray(0, data.length - payload.length));
    const source = Buffer.concat([...tags, payload]);
    const output = await updateBuffer(source, { title: 'One tag' }, { replaceId3: true });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(payload);
    const { common, native } = await parseBuffer(output);
    expect(common).toMatchObject({ title: 'One tag' });
    expect(common.album).toBeUndefined();
    expect(
      native['ID3v2.4']
        .filter(({ id }) => id === 'PRIV')
        .map(({ value }) => (value as { owner_identifier: string }).owner_identifier)
    ).toEqual(['first', 'second']);
  });

  it('reads the movement of a frame which starts with a data length indicator', async () => {
    const indicated = encodeFrame({ id: 'MVIN', flags: 1, data: Buffer.from('\0\0\0\x05\x032/12', 'latin1') });
    const source = tag(Buffer.concat([text('MVIN', '1/10'), indicated]));
    expect((await parseBuffer(source)).common).toMatchObject({ movementNumber: 2, movementTotal: 10 });
    const { common } = await parseBuffer(await updateBuffer(source, { movementTotal: 99 }));
    expect(common).toMatchObject({ movementNumber: 2, movementTotal: 99 });
  });

  it('removes the movement without reading a frame which cannot be read', async () => {
    const unreadable = encodeFrame({ id: 'MVIN', flags: 0, data: Buffer.from('\x092/12', 'latin1') });
    const source = tag(Buffer.concat([text('MVIN', '1/10'), unreadable]));
    const output = await updateBuffer(source, { movementIndex: null });
    expect((await parseBuffer(output)).native['ID3v2.4']).toBeUndefined();
    await expect(updateBuffer(source, { movementTotal: 99 })).rejects.toThrow('Invalid ID3 text encoding');
    // A patch of both the number and the total replaces the frames without reading them
    const replaced = await updateBuffer(source, { movementNumber: 3, movementTotal: 4 });
    expect((await parseBuffer(replaced)).native['ID3v2.4'].map(({ id, value }) => [id, value])).toEqual([
      ['MVIN', '3/4']
    ]);
  });

  it('finds Layer I audio behind other bytes', async () => {
    // 32 kbit/s at 44.1 kHz: 8 slots of 4 bytes
    const frame = Buffer.concat([Buffer.from([0xff, 0xff, 0x10, 0x00]), Buffer.alloc(28)]);
    expect(new MpegFrameHeader(frame).frameSize).toBe(32);
    expect(new MpegFrameHeader(Buffer.from([0xff, 0xff, 0x12, 0x00])).frameSize).toBe(36);
    const audio = Buffer.concat([junk, frame, frame, frame]);
    const output = await updateBuffer(Buffer.concat([emptyTag, audio]), { title: 'Layer I' });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(audio);
  });

  it('rejects a number-pair frame with format flags, and a tag of more than 64 MiB', async () => {
    const flagged = tag(encodeFrame({ id: 'TRCK', flags: 8, data: Buffer.from('\x031/10') }));
    await expect(updateBuffer(flagged, { trackTotal: 12 })).rejects.toThrow('Cannot edit flagged TRCK');
    const oversized = Buffer.concat([emptyTag, payload]);
    UINT32SYNCSAFE.put(oversized, 6, 64 * 1024 * 1024 + 1);
    await expect(updateBuffer(oversized, { title: 'Rejected' })).rejects.toThrow('ID3 tag exceeds 64 MiB');
  });

  it('does not update an older tag which follows an ID3v2.4 tag', async () => {
    const legacy = Buffer.from(emptyTag);
    legacy[3] = 3;
    const source = Buffer.concat([emptyTag, legacy, payload]);
    await expect(updateBuffer(source, { title: 'Rejected' })).rejects.toThrow('Only ID3v2.4 tags are writable');
    const output = await updateBuffer(source, { title: 'Replaced' }, { replaceId3: true });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(payload);
  });

  it.each([
    ['zero bytes', Buffer.alloc(300)],
    ['other bytes', junk],
    ['a sync word which starts no frame', Buffer.concat([junk, Buffer.from([0xff, 0xfb, 0x90, 0]), junk])]
  ])('finds MPEG audio behind %s', async (_name, bytes) => {
    const audio = Buffer.concat([bytes, payload]);
    // Behind a tag the bytes are kept; a file without a tag loses them, and the tag goes in front of the first frame
    for (const [source, kept] of [
      [Buffer.concat([emptyTag, audio]), audio],
      [audio.subarray(bytes.length - 10), payload],
      [audio, payload]
    ]) {
      const output = await updateBuffer(source, { title: 'Found' });
      expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(kept);
      expect((await parseBuffer(output)).common.title).toBe('Found');
    }
  });

  it('writes an MP3 without a tag which starts with other bytes, and removes them', async () => {
    // 215 bytes, zero bytes first, before the first frame
    const source = await readFile(path.join(samples, 'layer3', 'sin1k0db.mp3'));
    const output = await updateBuffer(source, { title: 'Sine' });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(source.subarray(215));
    // The reader needs the type to find the audio of the source, as the writer may not
    const [before, after] = await Promise.all(
      [source, output].map(data => parseBuffer(data, { mimeType: 'audio/mpeg' }, { duration: true }))
    );
    expect(after.common.title).toBe('Sine');
    expect(after.format.numberOfSamples).toBe(before.format.numberOfSamples);
  });

  it('writes ADTS AAC without a tag behind other bytes, and removes them', async () => {
    const output = await updateBuffer(Buffer.concat([junk, aacBare]), { title: 'Found' });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(aacBare);
  });

  it.each([
    ['two frames only', () => Buffer.concat([junk, payload.subarray(0, 2 * new MpegFrameHeader(payload).frameSize)])],
    ['audio more than 4 KiB in', () => Buffer.concat([Buffer.alloc(4096 + 1, 0x55), payload])],
    ['other data', () => Buffer.alloc(4096, 0x55)],
    [
      'audio in a HEIF image',
      () => {
        const ftyp = Buffer.alloc(16);
        ftyp.writeUInt32BE(16);
        ftyp.write('ftypheic', 4);
        return Buffer.concat([ftyp, payload]);
      }
    ],
    [
      'audio in a HEIF image whose file type box declares no size',
      () => {
        const ftyp = Buffer.alloc(16);
        ftyp.write('ftypheic', 4);
        return Buffer.concat([ftyp, payload]);
      }
    ],
    [
      'an ADTS frame followed by bytes which only look like ADTS without the sync byte',
      () => {
        const length = ((aacBare[3] & 3) << 11) | (aacBare[4] << 3) | (aacBare[5] >> 5);
        const frames = Buffer.from(aacBare.subarray(0, 3 * length));
        frames[length] = 0x55; // The second frame loses its first sync byte
        return Buffer.concat([junk, frames]);
      }
    ]
  ])('refuses a file without a tag which holds %s', async (_name, source) => {
    await expect(updateBuffer(source(), { title: 'Refused' })).rejects.toThrow('Unsupported audio format');
  });

  it('finds audio which starts 1 MiB behind the tag', async () => {
    const source = Buffer.concat([emptyTag, Buffer.alloc(1024 * 1024, 0x55), payload]);
    const output = await updateBuffer(source, { title: 'Found' });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(source.subarray(10));
  });

  it('finds ADTS AAC behind other bytes', async () => {
    const source = Buffer.concat([emptyTag, junk, aacBare]);
    const temporary = await mkdtemp(path.join(tmpdir(), 'id3-junk-'));
    try {
      const target = path.join(temporary, 'audio.aac');
      await writeFile(target, source);
      expect((await updateFile(target, { title: 'Found' })).format).toBe('aac');
      const output = await readFile(target);
      expect(output.subarray(audioOffset(output))).toEqual(source.subarray(10));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it.each([
    ['zero bytes only', Buffer.alloc(300)],
    ['a frame which no frame follows', Buffer.concat([junk, payload.subarray(0, 4), junk])],
    ['a frame cut off by the end of the file', Buffer.concat([junk, payload.subarray(0, 100)])],
    [
      'an ADTS header without a frame',
      Buffer.concat([junk, Buffer.from([0xff, 0xf1, 0x50, 0x80, 0, 0x1f, 0xfc]), junk])
    ],
    [
      'an ADTS header with a CRC and no frame',
      Buffer.concat([junk, Buffer.from([0xff, 0xf0, 0x50, 0x80, 1, 0x1f, 0xfc]), junk])
    ],
    ['a free-format frame', Buffer.concat([junk, Buffer.from([0xff, 0xfb, 0x00, 0]), junk])],
    // The header which follows has the sync and the shared bits, and a bitrate which does not exist
    [
      'a frame followed by an invalid header',
      Buffer.concat([junk, Buffer.from([0xff, 0xfb, 0x90, 0]), Buffer.alloc(413), Buffer.from([0xff, 0xfb, 0xf0, 0])])
    ],
    ['audio behind more than 1 MiB', Buffer.concat([Buffer.alloc(1024 * 1024 + 1, 0x55), payload])]
  ])('rejects %s', async (_name, audio) => {
    const source = Buffer.concat([emptyTag, audio]);
    await expect(updateBuffer(source, { title: 'Rejected' })).rejects.toThrow('not followed by MPEG audio');
  });
});
