import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { TagPatch } from '../lib/index.js';
import { MediaFile, parseBuffer, parseFile, updateBuffer, updateFile } from '../lib/index.js';
import { MpegFrameHeader } from '../lib/mpeg/MpegFrameHeader.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import * as frames from '../lib/write/id3v2/frames.js';
import { encodeFrame, type Frame, makeFrames, syncSafe } from '../lib/write/id3v2/frames.js';

const sample = path.join(
  import.meta.dirname,
  'samples',
  "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"
);
const input = await readFile(sample);
const audioOffset = (data: Uint8Array) => (data[0] === 73 ? 10 + syncSafe(data, 6) : 0);
const payload = input.subarray(audioOffset(input));

it('preserves the complete podcast URL', async () => {
  const podcastUrl = 'https://example.org/épisodes';
  const updated = await updateBuffer(payload, { podcastUrl });
  const body = Buffer.from(podcastUrl, 'latin1');
  expect(Buffer.from(updated.subarray(10, 20 + body.length))).toEqual(
    Buffer.concat([Buffer.from('WFED'), Buffer.from([0, 0, 0, body.length, 0, 0]), body])
  );
  expect((await parseBuffer(updated)).common.podcastUrl).toBe(podcastUrl);
});

it('reads an encoding-prefixed podcast URL from a text-frame writer', async () => {
  const podcastUrl = 'https://example.org/音楽';
  const data = Buffer.concat([Buffer.from([3]), Buffer.from(podcastUrl, 'utf8')]);
  const source = tag(encodeFrame({ id: 'WFED', flags: 0, data }));
  expect((await parseBuffer(source)).common.podcastUrl).toBe(podcastUrl);
});

async function withCopy(verify: (target: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'id3v24-'));
  try {
    const target = path.join(directory, 'output.mp3');
    await writeFile(target, payload);
    await verify(target);
    const output = await readFile(target);
    expect(output.subarray(audioOffset(output))).toEqual(payload);
    expect(await readFile(sample)).toEqual(input);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function withFrameFlags(frame: Frame, flags: number): Uint8Array {
  let data = Buffer.from(frame.data);
  if (flags & 1) {
    const length = Buffer.alloc(4);
    UINT32SYNCSAFE.put(length, 0, data.length);
    data = Buffer.concat([length, data]);
  }
  if (flags & 2) {
    data = Buffer.from(
      [...data].flatMap((byte, index) =>
        byte === 0xff && (index === data.length - 1 || data[index + 1] === 0 || data[index + 1] >= 0xe0)
          ? [byte, 0]
          : [byte]
      )
    );
  }
  return encodeFrame({ ...frame, flags, data });
}

for (const flags of [1, 2, 3]) {
  it(`cleans up ID3 aliases without losing unrelated TXXX data with flags ${flags}`, async () => {
    const unrelated = withFrameFlags({ id: 'TXXX', flags: 0, data: Buffer.from('\0NOTES\0ÿà', 'latin1') }, flags);
    const source = tag(
      Buffer.concat([
        unrelated,
        withFrameFlags(makeFrames('TXXX:LICENSE', 'Old license')[0], flags),
        withFrameFlags(makeFrames('TXXX:ALBUMARTISTS', 'Old artist')[0], flags)
      ])
    );
    const output = await updateBuffer(source, { license: 'New license', albumArtists: ['New artist'] });
    expect(output.subarray(10, 10 + unrelated.length)).toEqual(unrelated);
    const { common } = await parseBuffer(output);
    expect(common.license).toBe('New license');
    expect(common.albumArtist).toBe('New artist');
    expect(common.albumArtists).toEqual(['New artist']);
    expect(common.notes).toEqual(['ÿà']);
  });

  it(`preserves and edits CDDB comments with supported ID3 flags ${flags}`, async () => {
    const cddb = withFrameFlags({ id: 'COMM', flags: 0, data: Buffer.from('\0engiTunes_CDDB_1\0ÿà', 'latin1') }, flags);
    const ordinary = withFrameFlags(makeFrames('COMM', { language: 'eng', text: 'Old comment' })[0], flags);
    const source = tag(Buffer.concat([cddb, ordinary]));
    const output = await updateBuffer(source, { comments: 'New comment' });
    const common = (await parseBuffer(output)).common;
    expect(common.itunesCddb1).toBe('ÿà');
    expect(common.comments).toContainEqual({ descriptor: '', text: 'New comment' });
    expect(Buffer.from(output).includes(Buffer.from(cddb))).toBe(true);
    const edited = (await parseBuffer(await updateBuffer(source, { itunesCddb1: 'Updated CDDB' }))).common;
    expect(edited.itunesCddb1).toBe('Updated CDDB');
    expect(edited.comments).toContainEqual({ descriptor: 'iTunes_CDDB_1', language: 'eng', text: 'Updated CDDB' });
  });
}

for (const itunesCddb1 of [undefined, 'Explicit CDDB', null]) {
  it(`synchronizes described CDDB comments with TXXX unless explicitly overridden: ${itunesCddb1}`, async () => {
    const descriptor = 'iTunes_CDDB_1';
    const source = tag(
      Buffer.concat([
        ...makeFrames(`TXXX:${descriptor}`, 'Old CDDB').map(encodeFrame),
        ...makeFrames('COMM', { descriptor, language: 'eng', text: 'Old CDDB' }).map(encodeFrame)
      ])
    );
    const output = await updateBuffer(source, {
      comments: [{ descriptor, language: 'eng', text: 'New CDDB' }, { text: 'Ordinary comment' }],
      itunesCddb1
    });
    const expected = itunesCddb1 === undefined ? 'New CDDB' : (itunesCddb1 ?? undefined);
    const { common } = await parseBuffer(output);
    expect(common.itunesCddb1).toBe(expected);
    expect(common.comments).toEqual([
      ...(expected === undefined ? [] : [{ descriptor, language: 'eng', text: expected }]),
      { descriptor: '', text: 'Ordinary comment' }
    ]);
    // Read the TXXX representation independently, without a COMM value masking it.
    const withoutComments = await updateBuffer(output, { native: { COMM: null } });
    expect((await parseBuffer(withoutComments)).common.itunesCddb1).toBe(expected);
  });
}

for (const frame of [
  { id: 'COMM', flags: 0x04, data: Uint8Array.of(1, 2, 3) },
  { id: 'COMM', flags: 0x08, data: Uint8Array.of(1, 2, 3) },
  { id: 'COMM', flags: 0x40, data: Uint8Array.of(1, 2, 3) },
  { id: 'COMM', flags: 0x01, data: Uint8Array.of(0xff, 0, 0, 0) },
  { id: 'COMM', flags: 0, data: Uint8Array.of(3) },
  { id: 'COMM', flags: 0, data: Uint8Array.of(4, 101, 110, 103, 0) }
]) {
  for (const comment of [null, 'New comment']) {
    it(`preserves unidentifiable COMM ${frame.flags}/${frame.data} when setting comments to ${comment}`, async () => {
      const unknown = encodeFrame(frame);
      const cddb = { descriptor: 'iTunes_CDDB_1', language: 'eng', text: 'CDDB data' };
      const source = tag(
        Buffer.concat([unknown, ...makeFrames('COMM', [cddb, { text: 'Old comment' }]).map(encodeFrame)])
      );
      const output = await updateBuffer(source, { comments: comment });
      expect(Buffer.from(output).includes(Buffer.from(unknown))).toBe(true);
      // Remove the intentionally undecodable frame before inspecting the common tags.
      const bytes = Buffer.from(output);
      const offset = bytes.indexOf(Buffer.from(unknown));
      const readable = tag(
        Buffer.concat([bytes.subarray(10, offset), bytes.subarray(offset + unknown.length, audioOffset(bytes))])
      );
      const { common } = await parseBuffer(readable);
      expect(common.itunesCddb1).toBe(cddb.text);
      expect(common.comments).toEqual(comment === null ? [cddb] : [{ descriptor: '', text: comment }, cddb]);
    });
  }
}

describe('ID3v2.4 metadata transfer', () => {
  it.each([0, 4096])('writes without padding by default (existing padding: %i)', async padding => {
    const source = tag(Buffer.concat([...makeFrames('TIT2', 'Old').map(encodeFrame), Buffer.alloc(padding)]));
    const output = await updateBuffer(source, { title: 'New' });
    const frameLength = makeFrames('TIT2', 'New')
      .map(encodeFrame)
      .reduce((sum, frame) => sum + frame.length, 0);
    expect(audioOffset(output)).toBe(10 + frameLength);
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(payload);
    expect((await parseBuffer(output)).common.title).toBe('New');
    expect(await updateBuffer(output, { title: 'New' })).toEqual(output);

    const padded = await updateBuffer(output, { title: 'New' }, { padding: 128 });
    expect(audioOffset(padded)).toBe(10 + frameLength + 128);
    expect(Buffer.from(padded.subarray(audioOffset(padded)))).toEqual(payload);
    expect(await updateBuffer(padded, { title: 'New' })).toEqual(output);
  });

  it.each([true, false])('reports zero default padding with atomic=%s', async atomic => {
    await withCopy(async target => {
      const result = await updateFile(target, { title: 'New' }, { atomic });
      expect(result.paddingBytes).toBe(0);
      expect(result.atomic).toBe(atomic);
      expect((await parseFile(target)).common.title).toBe('New');
    });
  });

  it('uses a recovered plain POPM frame length during replacement', async () => {
    const source = 'x'.repeat(130);
    const [frame] = makeFrames('POPM', { email: source, rating: 0, counter: 42 });
    const encoded = Buffer.from(encodeFrame(frame!));
    encoded.writeUInt32BE(frame!.data.length, 4);
    const patch = { rating: [{ source, rating: 1 }] };
    const options = { replaceId3: true };
    const saved = await parseBuffer(await updateBuffer(tag(encoded), patch, options));
    expect(saved.native['ID3v2.4']).toContainEqual({ id: 'POPM', value: { email: source, rating: 255, counter: 42 } });
    await expect(updateBuffer(tag(encoded.subarray(0, -1)), patch, options)).rejects.toThrow('Truncated POPM');
    await expect(updateBuffer(tag(Buffer.concat([encoded, Buffer.from('X')])), patch, options)).rejects.toThrow(
      'Illegal ID3v2 tag length'
    );
  });

  it('decodes unsynchronised POPM data and strips its length indicator on an ordinary rating edit', async () => {
    const data = Uint8Array.of(0, 0, 0, 7, 65, 0, 0, 0, 0, 255, 0, 224);
    const frame = (flags: number) => tag(encodeFrame({ id: 'POPM', flags, data }));
    const patch = { rating: [{ source: 'A', rating: 1 }] };
    const output = await updateBuffer(frame(3), patch);
    expect(output[19]).toBe(0);
    expect((await parseBuffer(output)).native['ID3v2.4']).toContainEqual({
      id: 'POPM',
      value: { email: 'A', rating: 255, counter: 0xffe0 }
    });
    for (const flag of [4, 8, 64]) {
      await expect(updateBuffer(frame(flag | 3), patch)).rejects.toThrow('flagged POPM');
      await expect(updateBuffer(frame(flag | 3), patch, { replaceId3: true })).rejects.toThrow('encoded POPM');
    }
  });

  it.each([3, 4])('preserves POPM owners and counters when saving ID3v2.%i', async version => {
    const owners = [
      { email: 'first', rating: 0, counter: 42 },
      { email: 'second', rating: 128, counter: 67890 }
    ];
    const source = tag(Buffer.concat(makeFrames('POPM', owners).map(encodeFrame)));
    // Short unflagged frames have identical size encodings in both versions.
    source[3] = version;
    await withCopy(async target => {
      for (const editScore of [false, true]) {
        await writeFile(target, source);
        const file = await MediaFile.open(target);
        if (editScore) {
          file.metadata.common.rating!.find(entry => entry.source === 'second')!.rating = 1;
        } else {
          file.metadata.common.title = 'Updated title';
        }
        await file.save({ replaceId3: version === 3 });
        const saved = await parseFile(target);
        expect(saved.native['ID3v2.4']!.filter(frame => frame.id === 'POPM').map(frame => frame.value)).toEqual([
          owners[0],
          { ...owners[1], rating: editScore ? 255 : 128 }
        ]);
        if (!editScore) {
          expect(saved.common.title).toBe('Updated title');
        }
      }
    });
  });

  it('writes all common tags to a new MP3', async () => {
    const { common } = await parseFile(sample);
    await withCopy(async target => {
      const file = await MediaFile.open(target);
      file.metadata.common = common;
      const result = await file.save();
      expect(result.format).toBe('mp3');
      expect(result.atomic).toBe(true);
      const after = await parseFile(target);
      expect(after.common).toEqual(common);
    });
  });

  it('writes all native tags to a new MP3', async () => {
    const before = await parseFile(sample);
    const native: Record<string, unknown[]> = {};
    for (const tag of before.native['ID3v2.4']!) {
      (native[tag.id] ??= []).push(tag.value);
    }
    await withCopy(async target => {
      await updateFile(target, { native } as unknown as TagPatch);
      const after = await parseFile(target);
      expect(after.native).toEqual(before.native);
      expect(after.common).toEqual(before.common);
    });
  });

  it('preserves audio and side tags, leaves input owned, and is idempotent', async () => {
    const tail = Buffer.from(`TAG${'side tag'.padEnd(125, ' ')}`);
    const source = Buffer.concat([input, tail]);
    const original = Buffer.from(source);
    const output = await updateBuffer(source, { title: 'New title', artists: ['A', 'B'] });
    expect(source).toEqual(original);
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(source.subarray(audioOffset(source)));
    expect(await updateBuffer(output, { title: 'New title', artists: ['A', 'B'] })).toEqual(output);
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(metadata.common.title).toBe('New title');
    expect(metadata.common.artists).toEqual(['A', 'B']);
  });

  it('removes common fields and applies native fields last', async () => {
    const output = await updateBuffer(input, {
      picture: null,
      comments: null,
      rating: null,
      title: 'Common',
      native: { TIT2: 'Native' }
    });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(metadata.common.picture).toBeUndefined();
    expect(metadata.common.comments).toBeUndefined();
    expect(metadata.common.rating).toBeUndefined();
    expect(metadata.common.title).toBe('Native');
    expect(metadata.common.album).toBe("Don't Explain");
  });

  it('retains unmodified unknown flagged frames byte for byte', async () => {
    const frame = encodeFrame({ id: 'XABC', flags: 0x0044, data: Uint8Array.of(2, 3, 4, 5) });
    const source = tag(frame);
    const output = await updateBuffer(source, { title: 'Title' }, { padding: 0 });
    expect(output.subarray(10, 10 + frame.length)).toEqual(frame);
  });

  it('rejects truncated sizes, invalid sync-safe sizes, and unsupported tag features', async () => {
    const truncated = input.subarray(0, 20);
    await expect(updateBuffer(truncated, {})).rejects.toThrow('exceeds file size');
    for (const flag of [0x01, 0x08]) {
      const source = Buffer.from(input);
      source[5] = flag;
      await expect(updateBuffer(source, {})).rejects.toThrow('Invalid ID3 header');
    }
    for (const version of [2, 3]) {
      const source = Buffer.from(input);
      source[3] = version;
      await expect(updateBuffer(source, {})).rejects.toThrow('Only ID3v2.4');
    }
    const bad = Buffer.from(input);
    bad[6] = 128;
    await expect(updateBuffer(bad, {})).rejects.toThrow('sync-safe');
    const badFrame = Buffer.from(input);
    badFrame[14] = 128;
    await expect(updateBuffer(badFrame, {})).rejects.toThrow('sync-safe');
  });

  it('accepts the experimental tag flag while preserving metadata', async () => {
    const flagged = Buffer.from(input);
    flagged[5] = 0x20;
    const output = await updateBuffer(flagged, { title: 'Experimental' });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(metadata.common.title).toBe('Experimental');
    expect(metadata.common.artist).toBe((await parseBuffer(input, { mimeType: 'audio/mpeg' })).common.artist);
  });

  it('keeps track totals for a partial update and preserves other contributor roles', async () => {
    const output = await updateBuffer(input, { trackNumber: 2, engineers: ['New engineer'] });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(metadata.common.trackNumber).toBe(2);
    expect(metadata.common.trackTotal).toBe(10);
    expect(metadata.common.engineers).toEqual(['New engineer']);
    expect(metadata.common.producers).toEqual(['Roy Weisman']);
    expect(metadata.common.arrangers).toEqual(['Jeff Bova']);
  });

  it('replaces a role which the reader matches through upper case', async () => {
    // The dotless ı of `mıx` is I in upper case, so the reader reads it as the mixers
    const credits = Buffer.from('\x03m\u0131x\0Old', 'utf8');
    const source = tag(encodeFrame({ id: 'TIPL', flags: 0, data: new Uint8Array(credits) }));
    expect((await parseBuffer(source, { mimeType: 'audio/mpeg' })).common.mixers).toEqual(['Old']);

    const metadata = await parseBuffer(await updateBuffer(source, { mixers: ['New'] }), { mimeType: 'audio/mpeg' });
    expect(metadata.common.mixers).toEqual(['New']);
    expect(metadata.native['ID3v2.4'].find(tag => tag.id === 'TIPL')?.value).toEqual({ mix: ['New'] });
  });

  it('replaces a role stored with other case, and keeps the order of the credits', async () => {
    const credits = Buffer.from('\x03producer\0First\0engineer\0Engineer\0Producer\0Second\0guitar\0Guitarist', 'utf8');
    const source = tag(encodeFrame({ id: 'TIPL', flags: 0, data: new Uint8Array(credits) }));
    const { common } = await parseBuffer(source, { mimeType: 'audio/mpeg' });
    expect(common.producers).toEqual(['First', 'Second']);

    const output = await updateBuffer(source, { ...common, title: 'New title' });

    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(metadata.common.producers).toEqual(['First', 'Second']);
    expect(metadata.native['ID3v2.4'].find(tag => tag.id === 'TIPL')?.value).toEqual({
      producer: ['First', 'Second'],
      engineer: ['Engineer'],
      guitar: ['Guitarist']
    });
  });

  it.each([
    ['UTF-8', Buffer.from('\x032/12\0', 'latin1')],
    ['Latin-1', Buffer.from('\x002/12\0', 'latin1')],
    ['UTF-16', Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('2/12\0', 'utf16le')])]
  ])('keeps the total of a terminated %s number pair, as written by FFmpeg', async (_encoding, data) => {
    const source = tag(
      Buffer.concat(['TRCK', 'TPOS', 'MVIN'].map(id => encodeFrame({ id, flags: 0, data: new Uint8Array(data) })))
    );
    const output = await updateBuffer(source, { trackNumber: 5, discNumber: 3, movementIndex: { no: 4 } });
    const { native } = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    const values = Object.fromEntries(native['ID3v2.4'].map(({ id, value }) => [id, value]));
    expect(values).toMatchObject({ TRCK: '5/12', TPOS: '3/12', MVIN: '4/12' });
  });

  it('rejects malformed frames and invalid patches before modifying a file', async () => {
    await withCopy(async target => {
      const original = await readFile(target);
      await expect(updateFile(target, { rating: [{ rating: 2 }] })).rejects.toThrow();
      expect(await readFile(target)).toEqual(original);
    });
    const frame = encodeFrame({ id: 'TIT2', flags: 0, data: Uint8Array.of(3, 65) });
    const oversized = Buffer.from(frame);
    UINT32SYNCSAFE.put(oversized, 4, frame.length + 1);
    await expect(updateBuffer(tag(oversized), {})).rejects.toThrow('frame exceeds');
    const reserved = Buffer.from(frame);
    reserved[8] = 128;
    await expect(updateBuffer(tag(reserved), {})).rejects.toThrow('Reserved');
    await expect(updateBuffer(tag(Buffer.concat([Buffer.from([0]), frame])), {})).rejects.toThrow('padding');
    await expect(updateBuffer(input, { native: { BAD: 'value' } })).rejects.toThrow('frame ID');
    await expect(updateBuffer(input, {}, { padding: -1 })).rejects.toThrow('padding');
  });

  it('identifies existing UTF-16 user text while retaining unrelated user frames', async () => {
    const data = Buffer.concat([Buffer.from([1, 255, 254]), Buffer.from('ASIN\0Old', 'utf16le')]);
    const source = tag(encodeFrame({ id: 'TXXX', flags: 0, data }));
    const output = await updateBuffer(source, { asin: 'New', barcode: '123' });
    const metadata = await parseBuffer(output, { mimeType: 'audio/mpeg' });
    expect(metadata.common.asin).toBe('New');
    expect(metadata.common.barcode).toBe('123');
    expect(metadata.native['ID3v2.4']!.filter(t => t.id.toUpperCase() === 'TXXX:ASIN')).toHaveLength(1);
  });
});

function tag(body: Uint8Array): Uint8Array {
  const header = Uint8Array.of(73, 68, 51, 4, 0, 0, 0, 0, 0, 0);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body, payload]);
}

describe('extended header, footer and unsynchronisation of an ID3v2.4 tag', () => {
  /** Unsynchronisation: a zero byte after each 0xFF */
  const unsync = (data: Uint8Array) => Uint8Array.from([...data].flatMap(byte => (byte === 0xff ? [0xff, 0] : [byte])));
  const artist = 'ÿÿ Artist';
  // In ID3v2.4 each unsynchronised frame has its own flag; the flag of the tag tells that all of them have it
  const artistFrame = encodeFrame({ id: 'TPE1', flags: 2, data: unsync(Buffer.from(`\0${artist}`, 'latin1')) });

  function flaggedTag(flags: number, extendedHeader: Uint8Array, footer = (flags & 0x10) !== 0): Uint8Array {
    const body = Buffer.concat([extendedHeader, artistFrame]);
    const header = Uint8Array.of(73, 68, 51, 4, 0, flags, 0, 0, 0, 0);
    UINT32SYNCSAFE.put(header, 6, body.length);
    const parts = [header, body];
    if (footer) {
      parts.push(Uint8Array.of(51, 68, 73, ...header.subarray(3)));
    }
    return Buffer.concat([...parts, payload]);
  }
  // Size 6, one flag byte, no flags
  const extendedHeader = Uint8Array.of(0, 0, 0, 6, 1, 0);

  it('edits a tag with all three, and writes it without them', async () => {
    const source = flaggedTag(0xd0, extendedHeader);
    expect((await parseBuffer(source)).common.artist).toBe(artist);

    const output = await updateBuffer(source, { title: 'Title' });
    expect(output[5]).toBe(0);
    const metadata = await parseBuffer(output);
    expect(metadata.common.title).toBe('Title');
    expect(metadata.common.artist).toBe(artist);
    expect(metadata.quality.warnings).toEqual([]);
    expect(Buffer.from(output.subarray(output.length - payload.length))).toEqual(Buffer.from(payload));
  });

  for (const file of ['id3v2.4-extended-header.mp3', 'id3v2.4-unsync-extended-header.mp3', 'id3v2-xheader.mp3']) {
    it(`edits ${file} and keeps the other fields`, async () => {
      const source = await readFile(path.join(import.meta.dirname, 'samples', 'mp3', file));
      const before = await parseBuffer(source);
      const output = await updateBuffer(source, { title: 'Title' });
      const after = await parseBuffer(output);
      expect(after.common).toEqual({ ...before.common, title: 'Title' });
      expect(after.native['ID3v2.4'].filter(tag => tag.id !== 'TIT2')).toEqual(
        before.native['ID3v2.4'].filter(tag => tag.id !== 'TIT2')
      );
    });
  }

  it('rejects an extended header of an invalid size', async () => {
    for (const size of [5, 64]) {
      const source = flaggedTag(0x40, Uint8Array.of(0, 0, 0, size, 1, 0));
      await expect(updateBuffer(source, { title: 'Title' })).rejects.toThrow('Invalid ID3 extended header size');
    }
  });

  it('rejects an extended header flag on a tag too short to hold one', async () => {
    const source = Buffer.concat([Uint8Array.of(73, 68, 51, 4, 0, 0x40, 0, 0, 0, 2, 0, 0), payload]);
    await expect(updateBuffer(source, { title: 'Title' })).rejects.toThrow('Invalid ID3 extended header size');
  });

  it('rejects an unknown revision of ID3v2.4', async () => {
    const source = Buffer.from(flaggedTag(0, new Uint8Array(0)));
    source[4] = 1;
    await expect(updateBuffer(source, { title: 'Title' })).rejects.toThrow('Unsupported ID3v2.4 revision');
  });

  it('rejects a footer which does not repeat the header', async () => {
    const source = Buffer.from(flaggedTag(0x10, new Uint8Array(0)));
    source[10 + artistFrame.length + 5] = 0;
    await expect(updateBuffer(source, { title: 'Title' })).rejects.toThrow('Invalid ID3 footer');
  });
});

describe('user text frames of a large tag', () => {
  it('identifies each existing user text frame once for a patch of several fields', async () => {
    const unrelated = Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [`TXXX:CUSTOM${index}`, `Value ${index}`])
    );
    const tagged = await updateBuffer(payload, { native: unrelated });
    const patch: TagPatch = {
      mbRecordingId: 'recording',
      mbReleaseId: 'release',
      mbReleaseGroupId: 'group',
      barcode: '0123456789012',
      asin: 'B000000000',
      script: 'Latn',
      releaseCountry: 'NL',
      native: { 'TXXX:CUSTOM7': 'Changed', 'TXXX:custom8': null, 'TXXX:Added': 'New' }
    };
    const decode = vi.spyOn(frames, 'decodeFrameData');
    let updated: Uint8Array;
    try {
      updated = await updateBuffer(tagged, patch);
      // The 50 existing frames, and the frames written by this patch which a later key is compared with
      expect(decode.mock.calls.length).toBeLessThan(2 * 50);
    } finally {
      decode.mockRestore();
    }

    const { common, native } = await parseBuffer(updated);
    expect(common.barcode).toBe('0123456789012');
    expect(common.asin).toBe('B000000000');
    const userText = new Map(
      native['ID3v2.4']
        .filter(tag => tag.id.startsWith('TXXX:CUSTOM') || tag.id === 'TXXX:Added')
        .map(tag => [tag.id, tag.value])
    );
    expect(userText.size).toBe(50);
    expect(userText.get('TXXX:CUSTOM7')).toBe('Changed');
    expect(userText.has('TXXX:CUSTOM8')).toBe(false);
    expect(userText.get('TXXX:Added')).toBe('New');
    expect(userText.get('TXXX:CUSTOM49')).toBe('Value 49');
    // A replaced frame keeps its position, a new frame is appended
    const order = native['ID3v2.4'].map(tag => tag.id).filter(id => /^TXXX:(CUSTOM[6-9]|Added)$/.test(id));
    expect(order).toEqual(['TXXX:CUSTOM6', 'TXXX:CUSTOM7', 'TXXX:CUSTOM9', 'TXXX:Added']);
  });
});

describe('explicit ID3 replacement', () => {
  const tail = Buffer.from(`TAG${'old title'.padEnd(125, ' ')}`);

  it('updates a valid ID3v2.3 MP3 file with ID3v2.4 tags', async () => {
    // v2.3 text uses UTF-16 with a BOM and ordinary uint32 frame sizes.
    // A body over 127 bytes distinguishes these sizes from v2.4 sync-safe sizes.
    const oldTitle = '旧标题 '.repeat(40);
    const frame = (id: string, text: string) => {
      const body = Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
      const header = Buffer.alloc(10);
      header.write(id, 0, 'ascii');
      header.writeUInt32BE(body.length, 4);
      return Buffer.concat([header, body]);
    };
    const body = Buffer.concat([frame('TIT2', oldTitle), frame('TPE1', '原艺术家'), frame('TALB', 'Original album')]);
    const header = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, 0]);
    UINT32SYNCSAFE.put(header, 6, body.length);
    const source = Buffer.concat([header, body, payload, tail]);
    const directory = await mkdtemp(path.join(tmpdir(), 'id3v23-to-v24-'));
    try {
      const target = path.join(directory, 'legacy.mp3');
      await writeFile(target, source);
      const file = await MediaFile.open(target);
      const before = file.metadata;
      expect(before.format.tagTypes).toContain('ID3v2.3');
      expect(before.native['ID3v2.3']).toEqual(
        expect.arrayContaining([
          { id: 'TIT2', value: oldTitle },
          { id: 'TPE1', value: '原艺术家' },
          { id: 'TALB', value: 'Original album' }
        ])
      );
      // Replacement is explicit; ordinary updates must not silently discard fields.
      await expect(updateFile(target, { title: 'Updated title' })).rejects.toThrow('Only ID3v2.4');
      expect(await readFile(target)).toEqual(source);

      file.metadata.common.title = 'Updated title — 新标题';
      const result = await file.save({ replaceId3: true });
      expect(result.format).toBe('mp3');
      const output = await readFile(target);
      expect([...output.subarray(0, 6)]).toEqual([73, 68, 51, 4, 0, 0]);
      expect(output.subarray(audioOffset(output))).toEqual(payload);
      const after = await parseFile(target);
      expect(after.format.tagTypes).toEqual(['ID3v2.4']);
      expect(after.native['ID3v2.3']).toBeUndefined();
      expect(after.native.ID3v1).toBeUndefined();
      expect(after.common.title).toBe(file.metadata.common.title);
      expect(after.common.artist).toBe(before.common.artist);
      expect(after.common.album).toBe(before.common.album);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([2, 3, 4])('discards v2.%i tags and ID3v1 while preserving audio', async version => {
    // Replacement must skip opaque old bodies without decoding their frames.
    const old = Buffer.from([73, 68, 51, version, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4]);
    const source = Buffer.concat([old, payload, tail]);
    const original = Buffer.from(source);
    const result = await updateBuffer(source, { title: 'Replacement' }, { replaceId3: true, padding: 0 });
    expect(source).toEqual(original);
    expect(result[3]).toBe(4);
    expect(Buffer.from(result.subarray(audioOffset(result)))).toEqual(payload);
    const tags = await parseBuffer(result, { mimeType: 'audio/mpeg' });
    expect(tags.common.title).toBe('Replacement');
    expect(tags.native.ID3v1).toBeUndefined();
    expect(await updateBuffer(result, { title: 'Replacement' }, { replaceId3: true, padding: 0 })).toEqual(result);
  });

  it('drops unspecified v2.4 fields and supports file writes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'replace-id3-'));
    try {
      const target = path.join(directory, 'old.mp3');
      await writeFile(target, Buffer.concat([input, tail]));
      await updateFile(target, { title: 'Only title' }, { replaceId3: true });
      const result = await readFile(target);
      expect(result.subarray(audioOffset(result))).toEqual(payload);
      const tags = await parseFile(target);
      expect(tags.common.title).toBe('Only title');
      expect(tags.common.album).toBeUndefined();
      expect(tags.common.picture).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('removes ID3v1 without requiring a leading tag', async () => {
    const result = await updateBuffer(Buffer.concat([payload, tail]), {}, { replaceId3: true, padding: 0 });
    expect(Buffer.from(result.subarray(audioOffset(result)))).toEqual(payload);
  });

  it('rejects invalid sizes and leaves files untouched', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'invalid-id3-'));
    try {
      const target = path.join(directory, 'bad.mp3');
      for (const size of [
        [128, 0, 0, 0],
        [127, 127, 127, 127]
      ]) {
        const source = Buffer.from([73, 68, 51, 3, 0, 0, ...size]);
        await writeFile(target, source);
        await expect(updateFile(target, {}, { replaceId3: true })).rejects.toThrow();
        expect(await readFile(target)).toEqual(source);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('ID3 replacement boundaries', () => {
  it('skips flagged legacy bodies and validates v2.4 footers', async () => {
    for (const [version, flags] of [
      [2, 0xc0],
      [3, 0xe0],
      [4, 0xf0]
    ]) {
      const header = Buffer.from([73, 68, 51, version!, 0, flags!, 0, 0, 0, 4]);
      const footer = version === 4 ? Buffer.concat([Buffer.from('3DI'), header.subarray(3)]) : Buffer.alloc(0);
      const source = Buffer.concat([header, Buffer.from([1, 2, 3, 4]), footer, payload]);
      const result = await updateBuffer(source, {}, { replaceId3: true });
      expect(Buffer.from(result.subarray(audioOffset(result)))).toEqual(payload);
      if (version === 4) {
        source[14] = 0;
        await expect(updateBuffer(source, {}, { replaceId3: true })).rejects.toThrow('footer');
      }
    }
  });

  it('preserves non-ID3 trailers', async () => {
    const ape = Buffer.from('APETAGEX preserved opaque trailer');
    const source = Buffer.concat([payload, ape]);
    const result = await updateBuffer(source, {}, { replaceId3: true });
    expect(Buffer.from(result.subarray(audioOffset(result)))).toEqual(source);
  });

  it('preserves Lyrics3 trailers on replacement', async () => {
    const body = Buffer.from('LYRICSBEGINLYR00012Sample lyric');
    const lyrics = Buffer.concat([body, Buffer.from(`${String(body.length).padStart(6, '0')}LYRICS200`)]);
    const source = Buffer.concat([payload, lyrics]);
    const result = await updateBuffer(source, {}, { replaceId3: true });
    expect(Buffer.from(result.subarray(audioOffset(result)))).toEqual(source);
  });

  it('rejects replacement on FLAC', async () => {
    await expect(updateBuffer(Buffer.from('fLaC'), {}, { replaceId3: true })).rejects.toThrow('only supported for MP3');
  });
});

describe('audio which does not directly follow the ID3 tag', () => {
  const samples = path.join(import.meta.dirname, 'samples', 'mp3');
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

describe('mixed-tag deletion policy', () => {
  it('removes an overriding APEv2 item, preserves ID3v1 by default and removes it only on replacement', async () => {
    const tail = Buffer.alloc(128);
    tail.write('TAG');
    tail.write('Stale title', 3);
    const value = Buffer.from('APE title');
    const item = Buffer.alloc(8);
    item.writeUInt32LE(value.length);
    const body = Buffer.concat([item, Buffer.from('Title\0'), value]);
    const footer = Buffer.alloc(32);
    footer.write('APETAGEX');
    footer.writeUInt32LE(2000, 8);
    footer.writeUInt32LE(body.length + 32, 12);
    footer.writeUInt32LE(1, 16);
    const ape = Buffer.concat([body, footer]);
    const clean = await updateBuffer(payload, {}, { replaceId3: true, padding: 0 });
    const audio = clean.subarray(audioOffset(clean));
    const source = await updateBuffer(Buffer.concat([audio, ape, tail]), { title: 'Primary' }, { padding: 0 });
    // The APEv2 title would override the written title: it is removed, and with it the tag which held nothing else.
    expect((await parseBuffer(source, { mimeType: 'audio/mpeg' })).common.title).toBe('Primary');
    expect(Buffer.from(source.subarray(audioOffset(source))).equals(Buffer.concat([audio, tail]))).toBe(true);
    const deleted = await updateBuffer(Buffer.concat([audio, ape, tail]), { title: null }, { padding: 0 });
    expect(Buffer.from(deleted.subarray(audioOffset(deleted))).equals(Buffer.concat([audio, tail]))).toBe(true);
    const tags = await parseBuffer(deleted, { mimeType: 'audio/mpeg' });
    // ID3v1 is preserved by default, so its value remains
    expect(tags.common.title).toBe('Stale title');
    expect(tags.native.APEv2).toBeUndefined();
    expect(tags.native['ID3v2.4']?.some(tag => tag.id === 'TIT2')).not.toBe(true);
    const replaced = await updateBuffer(source, { title: null }, { replaceId3: true, padding: 0 });
    expect(Buffer.from(replaced.subarray(audioOffset(replaced))).equals(audio)).toBe(true);
    const after = await parseBuffer(replaced, { mimeType: 'audio/mpeg' });
    expect(after.native.ID3v1).toBeUndefined();
    expect(after.native['ID3v2.4']?.some(tag => tag.id === 'TIT2')).not.toBe(true);
    expect(after.common.title).toBeUndefined();
    const sideOnly = await parseBuffer(Buffer.concat([audio, ape, tail]), { mimeType: 'audio/mpeg' });
    expect(sideOnly.common.title).toBe('APE title');
    const id3v1Only = await parseBuffer(Buffer.concat([audio, tail]), { mimeType: 'audio/mpeg' });
    expect(id3v1Only.common.title).toBe('Stale title');
  });
});

describe('makeFrames error handling', () => {
  it('rejects POPM with invalid counter', () => {
    expect(() => makeFrames('POPM', { email: 'test@example.com', rating: 1, counter: -1 })).toThrow(
      'POPM counter must be an unsigned 32-bit integer'
    );
    expect(() => makeFrames('POPM', { email: 'test@example.com', rating: 1, counter: 0xffffffff + 1 })).toThrow(
      'POPM counter must be an unsigned 32-bit integer'
    );
  });

  it('rejects TIPL/TMCL without role map', () => {
    expect(() => makeFrames('TIPL', 'invalid')).toThrow('TIPL requires a structured native value');
    // TMCL with empty object is valid (produces empty frame), but non-object throws
    expect(() => makeFrames('TMCL', 'invalid')).toThrow('TMCL requires a structured native value');
  });

  it('rejects TIPL/TMCL with non-array role values', () => {
    expect(() => makeFrames('TIPL', { producers: 'John' })).toThrow('ID3 role values must be arrays');
    expect(() => makeFrames('TMCL', { engineers: 'Jane' })).toThrow('ID3 role values must be arrays');
  });

  it('rejects unknown non-W frames', () => {
    expect(() => makeFrames('ABCD', 'value')).toThrow('Writing ABCD requires a raw Uint8Array body');
  });

  it('accepts unknown W frames as URL', () => {
    const frames = makeFrames('WXYZ', 'http://example.com');
    expect(frames).toEqual([{ id: 'WXYZ', flags: 0, data: new TextEncoder().encode('http://example.com') }]);
  });

  it('accepts WXXX with description', () => {
    const frames = makeFrames('WXXX:desc', 'http://example.com');
    expect(frames[0]!.id).toBe('WXXX');
    expect(frames[0]!.data).toBeInstanceOf(Uint8Array);
  });

  it('rejects PCNT with invalid play counter', () => {
    expect(() => makeFrames('PCNT', -1)).toThrow('Invalid play counter');
    expect(() => makeFrames('PCNT', 1.5)).toThrow('Invalid play counter');
    expect(() => makeFrames('PCNT', 'abc')).toThrow('Invalid play counter');
  });

  it('rejects UFID with oversized identifier', () => {
    const largeId = new Uint8Array(65);
    expect(() => makeFrames('UFID', { owner_identifier: 'owner', identifier: largeId })).toThrow(
      'UFID requires at most 64 identifier bytes'
    );
  });

  it('rejects POPM with invalid rating', () => {
    expect(() => makeFrames('POPM', { email: 'test@example.com', rating: -1 })).toThrow(
      'POPM rating must be between 0 and 255'
    );
    expect(() => makeFrames('POPM', { email: 'test@example.com', rating: 256 })).toThrow(
      'POPM rating must be between 0 and 255'
    );
  });

  it('rejects COMM/USLT with invalid language', () => {
    expect(() => makeFrames('COMM', { language: 'eng', text: 'x' })).not.toThrow();
    expect(() => makeFrames('COMM', { language: 'english', text: 'x' })).toThrow('Invalid ID3 language');
    expect(() => makeFrames('COMM', { language: 'en', text: 'x' })).toThrow('Invalid ID3 language');
    expect(() => makeFrames('USLT', { language: 'eng', text: 'x' })).not.toThrow();
    expect(() => makeFrames('USLT', { language: 'english', text: 'x' })).toThrow('Invalid ID3 language');
  });

  it('rejects SYLT with invalid parameters', () => {
    expect(() =>
      makeFrames('SYLT', { language: 'eng', timeStampFormat: 1, contentType: 0, syncText: [] })
    ).not.toThrow();
    expect(() => makeFrames('SYLT', { language: 'english', timeStampFormat: 1, contentType: 0, syncText: [] })).toThrow(
      'Invalid synchronized lyrics'
    );
    expect(() => makeFrames('SYLT', { language: 'eng', timeStampFormat: 3, contentType: 0, syncText: [] })).toThrow(
      'Invalid synchronized lyrics'
    );
    expect(() => makeFrames('SYLT', { language: 'eng', timeStampFormat: 1, contentType: 9, syncText: [] })).toThrow(
      'Invalid synchronized lyrics'
    );
    expect(() =>
      makeFrames('SYLT', {
        language: 'eng',
        timeStampFormat: 1,
        contentType: 0,
        syncText: [{ timestamp: -1, text: 'x' }]
      })
    ).toThrow('Invalid lyric timestamp');
    expect(() =>
      makeFrames('SYLT', {
        language: 'eng',
        timeStampFormat: 1,
        contentType: 0,
        syncText: [{ timestamp: 1, text: 'x' }]
      })
    ).not.toThrow();
  });

  it('accepts raw Uint8Array frame data', () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const frames = makeFrames('ABCD', data);
    expect(frames).toEqual([{ id: 'ABCD', flags: 0, data }]);
  });

  it('rejects APIC without picture data', () => {
    expect(() => makeFrames('APIC', { format: 'image/jpeg' })).toThrow('APIC requires picture data');
    expect(() => makeFrames('APIC', { data: 'not uint8array' })).toThrow('APIC requires picture data');
  });

  it('rejects COMM/USLT without text', () => {
    expect(() => makeFrames('COMM', { language: 'eng' })).toThrow('ID3 text must be a string without NUL');
    expect(() => makeFrames('USLT', { language: 'eng' })).toThrow('ID3 text must be a string without NUL');
  });
});

describe('APIC empty-description compatibility', () => {
  it.each([
    { description: undefined, encoding: 0 },
    { description: '', encoding: 0 },
    { description: 'Cover', encoding: 3 },
    { description: '封面 🎵', encoding: 3 }
  ])('writes encoding $encoding for description $description', ({ description, encoding }) => {
    const data = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
    const [frame] = makeFrames('APIC', {
      format: 'image/jpeg',
      type: 'Cover (front)',
      ...(description === undefined ? {} : { description }),
      data
    });
    expect(frame).toEqual({
      id: 'APIC',
      flags: 0,
      data: Uint8Array.from(
        Buffer.concat([
          Buffer.from([encoding]),
          Buffer.from('image/jpeg\0', 'latin1'),
          Buffer.from([3]),
          Buffer.from(description ?? '', 'utf8'),
          Buffer.from([0]),
          data
        ])
      )
    });
  });

  it.each([false, 0, 'invalid\0description'])('retains description validation for %j', description => {
    expect(() => makeFrames('APIC', { format: 'image/jpeg', data: new Uint8Array(), description })).toThrow(
      'ID3 text must be a string without NUL characters'
    );
  });

  it.each(['common', 'native'] as const)(
    'round-trips an empty %s picture description without changing other encodings',
    async kind => {
      const { common } = await parseBuffer(input, { mimeType: 'audio/mpeg' });
      const picture = { ...common.picture![0]!, type: 'Cover (front)', description: '' };
      const patch = kind === 'common' ? { picture: [picture] } : { native: { APIC: [picture] } };
      const output = await updateBuffer(
        payload,
        {
          ...patch,
          title: '同一标题',
          lyrics: [{ language: 'zho', text: '同一歌词' }]
        },
        { padding: 0 }
      );
      expect(output[3]).toBe(4);
      expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(payload);
      const encodings: Record<string, number> = {};
      for (let offset = 10; offset < audioOffset(output); offset += 10 + syncSafe(output, offset + 4)) {
        encodings[Buffer.from(output.subarray(offset, offset + 4)).toString('latin1')] = output[offset + 10]!;
      }
      expect(encodings).toEqual({ TIT2: 3, USLT: 3, APIC: 0 });
      const after = await parseBuffer(output, { mimeType: 'audio/mpeg' });
      expect(after.common.title).toBe('同一标题');
      expect(after.common.lyrics?.[0]?.text).toBe('同一歌词');
      expect(after.common.picture).toEqual([picture]);
    }
  );
});

const aacDirectory = path.join(import.meta.dirname, 'samples/aac');
const aacBare = await readFile(path.join(aacDirectory, 'adts-mpeg4-2.aac'));
const aacLegacy = await readFile(path.join(aacDirectory, 'id3v23-mpeg2.aac'));
const aacPicture = (await parseFile(sample)).common.picture!;

describe('ADTS AAC ID3v2.4 writing', () => {
  const directory = aacDirectory;
  const bare = aacBare;
  const legacy = aacLegacy;
  const firstFrameLength = ((bare[3] & 3) << 11) | (bare[4] << 3) | (bare[5] >> 5);
  const picture = aacPicture;
  const patch: TagPatch = {
    title: 'AAC title — 音楽',
    artists: ['Artist A', 'Artist B'],
    album: 'AAC album',
    albumArtists: ['Album artist A', 'Album artist B'],
    genres: ['Jazz', 'Fusion'],
    trackNumber: 2,
    trackTotal: 9,
    discNumber: 1,
    discTotal: 2,
    comments: 'AAC comment',
    lyrics: 'AAC lyrics',
    rating: [{ rating: 0.8 }],
    mbRecordingId: 'recording-id',
    picture,
    native: { 'TXXX:STYLE': 'Acoustic', 'TXXX:CUSTOM': ['One', 'Two'] }
  };

  it.each(['adts-mpeg4-2.aac', 'short-final-frame.aac'])(
    'round-trips common/native tags and artwork without changing %s audio',
    async filename => {
      const source = await readFile(path.join(directory, filename));
      const original = Buffer.from(source);
      const before = await parseBuffer(source, undefined, { duration: true });
      const output = await updateBuffer(source, patch);
      expect(source).toEqual(original);
      expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(source.subarray(audioOffset(source)));
      const after = await parseBuffer(output, undefined, { duration: true });
      // Overall bitrate includes metadata bytes; encoded-audio properties do not.
      expect(after.format).toEqual({
        ...before.format,
        tagTypes: ['ID3v2.4'],
        overallBitrate: (8 * output.length) / before.format.duration!
      });
      expect(after.common).toMatchObject({
        title: patch.title,
        artists: patch.artists,
        album: patch.album,
        albumArtists: patch.albumArtists,
        // The existing ID3 mapper also contributes TXXX:STYLE to genres.
        genres: ['Jazz', 'Fusion', 'Acoustic'],
        trackNumber: patch.trackNumber,
        trackTotal: patch.trackTotal,
        discNumber: patch.discNumber,
        discTotal: patch.discTotal,
        mbRecordingId: patch.mbRecordingId
      });
      expect(after.common.comments?.[0]?.text).toBe(patch.comments);
      expect(after.common.lyrics?.[0]?.text).toBe(patch.lyrics);
      expect(after.common.rating?.[0]?.rating).toBeCloseTo(0.8, 2);
      expect(after.common.picture).toEqual(picture);
      expect(after.native['ID3v2.4']).toContainEqual({ id: 'TXXX:STYLE', value: 'Acoustic' });
      expect(after.native['ID3v2.4']).toContainEqual({ id: 'TXXX:CUSTOM', value: 'One' });
      expect(after.native['ID3v2.4']).toContainEqual({ id: 'TXXX:CUSTOM', value: 'Two' });
      const repeated = await updateBuffer(output, patch);
      // A repeated patch preserves tags and audio even if frame order changes.
      expect((await parseBuffer(repeated)).common).toEqual(after.common);
      expect(Buffer.from(repeated.subarray(audioOffset(repeated)))).toEqual(source.subarray(audioOffset(source)));
      expect(await updateBuffer(output, { title: patch.title })).toEqual(output);

      const changed = await updateBuffer(output, { trackNumber: 4, title: null, picture: null, lyrics: null });
      const tags = await parseBuffer(changed);
      expect(tags.common.trackNumber).toBe(4);
      expect(tags.common.trackTotal).toBe(9);
      expect(tags.common.title).toBeUndefined();
      expect(tags.common.picture).toBeUndefined();
      expect(tags.common.lyrics).toBeUndefined();
      expect(tags.common.album).toBe('AAC album');
      expect(Buffer.from(changed.subarray(audioOffset(changed)))).toEqual(source.subarray(audioOffset(source)));
    }
  );

  it.each([true, false])(
    'supports atomic=%s, backup and dry run for an untagged AAC with no AAC extension',
    async atomic => {
      const temporary = await mkdtemp(path.join(tmpdir(), 'write-adts-'));
      try {
        const target = path.join(temporary, 'audio.bin');
        await writeFile(target, bare);
        const planned = await updateFile(
          target,
          { title: 'File title', artist: 'File artist' },
          { atomic, dryRun: true }
        );
        expect(planned.format).toBe('aac');
        expect(planned.atomic).toBe(atomic);
        expect(planned.paddingBytes).toBe(0);
        expect(await readFile(target)).toEqual(bare);
        expect(await readdir(temporary)).toEqual(['audio.bin']);

        const result = await updateFile(
          target,
          { title: 'File title', artist: 'File artist' },
          { atomic, backup: true }
        );
        const output = await readFile(target);
        expect(result).toEqual(planned);
        expect(result.bytesWritten).toBe(output.length);
        expect(await readFile(`${target}.bak`)).toEqual(bare);
        expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(bare);
        expect((await parseFile(target)).common.title).toBe('File title');
        const again = await updateFile(target, { title: 'Second title' }, { atomic });
        expect(again.format).toBe('aac');
        expect((await parseFile(target)).common.artist).toBe('File artist');
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
  );

  it.each([true, false])('explicitly replaces MPEG-2 AAC legacy tags with atomic=%s', async atomic => {
    const temporary = await mkdtemp(path.join(tmpdir(), 'replace-adts-'));
    try {
      // Detection must follow the media, not this misleading extension.
      const target = path.join(temporary, 'legacy.mp3');
      await writeFile(target, legacy);
      const file = await MediaFile.open(target, { duration: true });
      const before = file.metadata;
      expect(before.format.container).toBe('ADTS/MPEG-2');
      expect(before.format.tagTypes).toEqual(['ID3v2.3', 'ID3v1']);
      expect(legacy.subarray(-128, -125).toString('ascii')).toBe('TAG');
      expect(before.common.title).toBe('Legacy AAC title');
      await expect(updateFile(target, { title: 'New title' })).rejects.toThrow('Only ID3v2.4');
      expect(await readFile(target)).toEqual(legacy);
      file.metadata.common.title = 'New title';
      const result = await file.save({ atomic, replaceId3: true });
      expect(result.format).toBe('aac');
      expect(result.atomic).toBe(atomic);
      const output = await readFile(target);
      expect(output.subarray(audioOffset(output))).toEqual(legacy.subarray(audioOffset(legacy), -128));
      const after = await parseFile(target, { duration: true });
      // Overall bitrate includes metadata bytes; encoded-audio properties do not.
      expect(after.format).toEqual({
        ...before.format,
        tagTypes: ['ID3v2.4'],
        overallBitrate: (8 * output.length) / before.format.duration!
      });
      expect(after.common.title).toBe('New title');
      expect(after.common.artist).toBe(before.common.artist);
      expect(after.common.album).toBe(before.common.album);
      expect(after.common.trackNumber).toEqual(before.common.trackNumber);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it('preserves side tags by default and removes only ID3v1 on replacement', async () => {
    const sideTags = Buffer.concat([Buffer.from('APETAGEX opaque side tag'), legacy.subarray(-128)]);
    const source = Buffer.concat([bare, sideTags]);
    const original = Buffer.from(source);
    const output = await updateBuffer(source, { title: 'Primary title' }, { padding: 0 });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(source);
    const replaced = await updateBuffer(output, { title: 'Replacement' }, { replaceId3: true, padding: 0 });
    expect(Buffer.from(replaced.subarray(audioOffset(replaced)))).toEqual(source.subarray(0, -128));
    expect(source).toEqual(original);
  });

  it('replaces valid ID3v2.2 tags and supports a one-frame AAC clip', async () => {
    const text = Buffer.from([0, ...Buffer.from('Legacy title')]);
    const frame = Buffer.concat([Buffer.from('TT2'), Buffer.from([0, 0, text.length]), text]);
    const header = Buffer.from([73, 68, 51, 2, 0, 0, 0, 0, 0, 0]);
    UINT32SYNCSAFE.put(header, 6, frame.length);
    const source = Buffer.concat([header, frame, bare.subarray(0, firstFrameLength)]);
    const before = await parseBuffer(source, undefined, { duration: true });
    expect(before.common.title).toBe('Legacy title');
    const output = await updateBuffer(source, { title: 'Replacement' }, { replaceId3: true, padding: 0 });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(bare.subarray(0, firstFrameLength));
    const after = await parseBuffer(output, undefined, { duration: true });
    expect(after.format.numberOfSamples).toBe(1024);
    expect(after.format.duration).toBe(before.format.duration);
    expect(after.common.title).toBe('Replacement');
  });

  it('reports AAC after replacing a leading ID3v2.4 tag with a footer', async () => {
    const tagged = await updateBuffer(bare, { artist: 'Footer artist' }, { padding: 0 });
    const header = Buffer.from(tagged.subarray(0, 10));
    header[5] = 0x10;
    const footer = Buffer.concat([Buffer.from('3DI'), header.subarray(3)]);
    const source = Buffer.concat([header, tagged.subarray(10, audioOffset(tagged)), footer, bare]);
    const temporary = await mkdtemp(path.join(tmpdir(), 'footer-adts-'));
    try {
      const target = path.join(temporary, 'footer.aac');
      await writeFile(target, source);
      const result = await updateFile(target, { title: 'Footer replaced' }, { replaceId3: true });
      expect(result.format).toBe('aac');
      const output = await readFile(target);
      expect(output.subarray(audioOffset(output))).toEqual(bare);
      expect((await parseFile(target)).common.title).toBe('Footer replaced');
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it('preserves opaque CRC bytes and protected ADTS frame boundaries', async () => {
    // Structural CRC coverage: the metadata writer must not validate/recalculate
    // audio checksums. Insert opaque CRC bytes into the existing first frame.
    const protectedAudio = Buffer.concat([bare.subarray(0, 7), Buffer.from([0x12, 0x34]), bare.subarray(7)]);
    protectedAudio[1] &= 0xfe;
    const length = firstFrameLength + 2;
    protectedAudio[3] = (protectedAudio[3] & 0xfc) | (length >> 11);
    protectedAudio[4] = length >> 3;
    protectedAudio[5] = (protectedAudio[5] & 31) | ((length & 7) << 5);
    const output = await updateBuffer(protectedAudio, { title: 'Protected frame' });
    expect(Buffer.from(output.subarray(audioOffset(output)))).toEqual(protectedAudio);
    expect((await parseBuffer(output, undefined, { duration: true })).format.numberOfSamples).toBe(
      (await parseBuffer(bare, undefined, { duration: true })).format.numberOfSamples
    );
  });

  const malformed: [string, Buffer, string][] = [
    ['empty payload', Buffer.alloc(0), 'not followed by MPEG audio'],
    ['one-byte sync', bare.subarray(0, 1), 'not followed by MPEG audio']
  ];
  for (const length of [2, 6]) {
    malformed.push([`${length}-byte header`, bare.subarray(0, length), 'Truncated ADTS header']);
  }
  for (const frequency of [13, 14, 15]) {
    const data = Buffer.from(bare);
    data[2] = (data[2] & 0xc3) | (frequency << 2);
    malformed.push([`sampling-frequency index ${frequency}`, data, 'Invalid ADTS sampling-frequency index']);
  }
  for (const [length, crc] of [
    [0, false],
    [6, false],
    [7, false],
    [8, true],
    [9, true]
  ] as const) {
    const data = Buffer.from(bare);
    data[1] = crc ? 0xf0 : 0xf1;
    data[3] &= 0xfc;
    data[4] = length >> 3;
    data[5] = (data[5] & 31) | ((length & 7) << 5);
    malformed.push([`frame length ${length} (${crc ? 'CRC' : 'no CRC'})`, data, 'Invalid ADTS frame length']);
  }
  malformed.push(['truncated first frame', bare.subarray(0, firstFrameLength - 1), 'ADTS frame exceeds file size']);
  // Frames behind an invalid one are found: see 'audio which does not directly follow the ID3 tag'
  malformed.push([
    'invalid sync',
    Buffer.from([0xff, 0xe1, ...bare.subarray(2, firstFrameLength)]),
    'not followed by MPEG audio'
  ]);
  malformed.push(['ADIF', Buffer.from('ADIF unsupported transport'), 'not followed by MPEG audio']);
  malformed.push(['LOAS/LATM', Buffer.from([0x56, 0xe0, 0, 0, 0, 0, 0]), 'not followed by MPEG audio']);

  it.each(['ADIF', 'LOAS/LATM'])('rejects bare %s without trusting the AAC extension', async name => {
    const audio = malformed.find(([transport]) => transport === name)![1];
    await expect(updateBuffer(audio, { title: 'Invalid' })).rejects.toThrow('Unsupported audio format');
    const temporary = await mkdtemp(path.join(tmpdir(), 'unsupported-adts-'));
    try {
      const target = path.join(temporary, 'unsupported.aac');
      await writeFile(target, audio);
      await expect(updateFile(target, { title: 'Invalid' })).rejects.toThrow('Unsupported audio format');
      expect(await readFile(target)).toEqual(audio);
      expect(await readdir(temporary)).toEqual(['unsupported.aac']);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it.each(malformed)('rejects %s before modifying a file or buffer', async (_name, audio, error) => {
    // The valid leading ID3 tag ensures that even a short/unsupported transport
    // reaches payload validation rather than only the format-detection fallback.
    const source = Buffer.concat([Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]), audio]);
    const original = Buffer.from(source);
    await expect(updateBuffer(source, { title: 'Invalid' })).rejects.toThrow(error);
    expect(source).toEqual(original);
    const temporary = await mkdtemp(path.join(tmpdir(), 'invalid-adts-'));
    try {
      const target = path.join(temporary, 'invalid.aac');
      await writeFile(target, source);
      await expect(updateFile(target, { title: 'Invalid' })).rejects.toThrow(error);
      expect(await readFile(target)).toEqual(original);
      expect(await readdir(temporary)).toEqual(['invalid.aac']);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

it.each([{ movementNumber: 2 }, { movementTotal: 5 }, { movementNumber: 2, movementTotal: 5 }])(
  'preserves explicit movement components when deleting its name: %j',
  async components => {
    const source = await updateBuffer(payload, { movement: 'Old name', movementNumber: 1, movementTotal: 3 });
    const output = await updateBuffer(source, { movement: null, ...components });
    const { common } = await parseBuffer(output);
    expect(common.movement).toBeUndefined();
    expect(common.movementNumber).toBe(components.movementNumber ?? 1);
    expect(common.movementTotal).toBe(components.movementTotal ?? 3);
    const removed = await parseBuffer(await updateBuffer(source, { movement: null }));
    expect(removed.common.movementNumber).toBeUndefined();
    expect(removed.common.movementTotal).toBeUndefined();
  }
);
