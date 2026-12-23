import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseBuffer, updateBuffer } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import { encodeFrame, type Frame, makeFrames, syncSafe } from '../lib/write/id3v2/frames.js';
import { samplePath } from './helpers/util.js';

const sample = path.join(samplePath, "mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");

const input = await readFile(sample);

const audioOffset = (data: Uint8Array) => (data[0] === 73 ? 10 + syncSafe(data, 6) : 0);

const payload = input.subarray(audioOffset(input));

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

function tag(body: Uint8Array): Uint8Array {
  const header = Uint8Array.of(73, 68, 51, 4, 0, 0, 0, 0, 0, 0);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body, payload]);
}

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
