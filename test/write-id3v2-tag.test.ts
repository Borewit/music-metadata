import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TagPatch } from '../lib/index.js';
import { MediaFile, parseBuffer, parseFile, updateBuffer, updateFile } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import * as frames from '../lib/write/id3v2/frames.js';
import { encodeFrame, makeFrames, syncSafe } from '../lib/write/id3v2/frames.js';
import { samplePath } from './helpers/util.js';

const sample = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");
const input = await readFile(sample);
const audioOffset = (data: Uint8Array) => (data[0] === 73 ? 10 + syncSafe(data, 6) : 0);
const payload = input.subarray(audioOffset(input));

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
      const source = await readFile(path.join(samplePath, 'mp3', file));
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
      const after = await parseFile(target, { includePostHeaders: true });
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
    const tags = await parseBuffer(result, { mimeType: 'audio/mpeg' }, { includePostHeaders: true });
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
    expect((await parseBuffer(source, { mimeType: 'audio/mpeg' }, { includePostHeaders: true })).common.title).toBe(
      'Primary'
    );
    expect(Buffer.from(source.subarray(audioOffset(source))).equals(Buffer.concat([audio, tail]))).toBe(true);
    const deleted = await updateBuffer(Buffer.concat([audio, ape, tail]), { title: null }, { padding: 0 });
    expect(Buffer.from(deleted.subarray(audioOffset(deleted))).equals(Buffer.concat([audio, tail]))).toBe(true);
    const tags = await parseBuffer(deleted, { mimeType: 'audio/mpeg' }, { includePostHeaders: true });
    // ID3v1 is preserved by default, so its value remains
    expect(tags.common.title).toBe('Stale title');
    expect(tags.native.APEv2).toBeUndefined();
    expect(tags.native['ID3v2.4']?.some(tag => tag.id === 'TIT2')).not.toBe(true);
    const replaced = await updateBuffer(source, { title: null }, { replaceId3: true, padding: 0 });
    expect(Buffer.from(replaced.subarray(audioOffset(replaced))).equals(audio)).toBe(true);
    const after = await parseBuffer(replaced, { mimeType: 'audio/mpeg' }, { includePostHeaders: true });
    expect(after.native.ID3v1).toBeUndefined();
    expect(after.native['ID3v2.4']?.some(tag => tag.id === 'TIT2')).not.toBe(true);
    expect(after.common.title).toBeUndefined();
    const sideOnly = await parseBuffer(
      Buffer.concat([audio, ape, tail]),
      { mimeType: 'audio/mpeg' },
      { includePostHeaders: true }
    );
    expect(sideOnly.common.title).toBe('APE title');
    const id3v1Only = await parseBuffer(
      Buffer.concat([audio, tail]),
      { mimeType: 'audio/mpeg' },
      { includePostHeaders: true }
    );
    expect(id3v1Only.common.title).toBe('Stale title');
  });
});
