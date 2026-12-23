import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as Token from 'token-types';
import {
  InvalidFileError,
  InvalidPatchError,
  orderTags,
  type TagPatch,
  UnsupportedFeatureError,
  updateBuffer,
  updateFile
} from '../lib/index.js';
import { openSource } from '../lib/write/core/source.js';
import { buildMp4Update } from '../lib/write/mp4/mp4.js';
import * as mp4Tags from '../lib/write/mp4/tags.js';
import * as mp4Boxes from './helpers/mp4-boxes.js';
import { readTags } from './helpers/read.js';
import { readSample } from './helpers/util.js';

const fixture = (name: string) => readSample(`mp4/${name}.m4a`);

type Atom = mp4Boxes.Box;

const { atom, boxes } = mp4Boxes;

const mdat = (bytes: Uint8Array) => {
  const box = boxes(bytes).find(b => b.type === 'mdat')!;
  return bytes.subarray(box.start + box.header, box.end);
};

function offsets(bytes: Uint8Array, start = 0, end = bytes.length): number[] {
  return boxes(bytes, start, end).flatMap(b => {
    if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(b.type)) {
      return offsets(bytes, b.start + b.header, b.end);
    }
    if (b.type !== 'stco' && b.type !== 'co64') {
      return [];
    }
    return Array.from({ length: Token.UINT32_BE.get(bytes, b.start + b.header + 4) }, (_, i) =>
      b.type === 'stco'
        ? Token.UINT32_BE.get(bytes, b.start + b.header + 8 + 4 * i)
        : Number(Token.UINT64_BE.get(bytes, b.start + b.header + 8 + 8 * i))
    );
  });
}

const chunkHeads = (bytes: Uint8Array) =>
  offsets(bytes).map(offset => Buffer.from(bytes.subarray(offset, offset + 16)));

describe('MP4 structure variants', () => {
  const rewrite = (bytes: Uint8Array, transform: (box: Atom, body: Uint8Array) => Uint8Array | null): Buffer =>
    Buffer.concat(
      boxes(bytes).flatMap(box => {
        let body = bytes.subarray(box.start + box.header, box.end);
        if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'udta'].includes(box.type)) {
          body = rewrite(body, transform);
        }
        const replacement = transform(box, body);
        return replacement === null ? [] : [atom(box.type, replacement)];
      })
    );

  // Independent behavioral counterparts to Mutagen's MP4 duplicate/binary/bad-item cases.
  const mapItems = (input: Uint8Array, transform: (items: Uint8Array) => Uint8Array) =>
    rewrite(input, (box, body) =>
      box.type !== 'meta'
        ? body
        : Buffer.concat([
            body.subarray(0, 4),
            ...boxes(body, 4).map(child =>
              child.type === 'ilst'
                ? atom('ilst', transform(body.subarray(child.start + child.header, child.end)))
                : body.subarray(child.start, child.end)
            )
          ])
    );
  const textData = (text: string) =>
    atom('data', Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(text)]));
  const freeformBody = (name: string, ...data: Uint8Array[]) =>
    Buffer.concat([
      atom('mean', Buffer.concat([Buffer.alloc(4), Buffer.from('com.apple.iTunes')])),
      atom('name', Buffer.concat([Buffer.alloc(4), Buffer.from(name)])),
      ...data
    ]);

  it.each(['text', 'freeform'])('preserves duplicate %s items and replaces or deletes every occurrence', async kind => {
    const key = kind === 'text' ? '©grp' : '----:com.apple.iTunes:DUPLICATE';
    const encode = (value: string) =>
      kind === 'text' ? atom('©grp', textData(value)) : atom('----', freeformBody('DUPLICATE', textData(value)));
    const duplicates = Buffer.concat([encode('First value'), encode('Second value')]);
    const input = mapItems(await fixture('alac'), items => Buffer.concat([items, duplicates]));
    const preserved = await updateBuffer(input, { title: 'Unrelated edit' });
    expect(Buffer.from(preserved).includes(duplicates)).toBe(true);
    expect((await readTags(preserved)).native.iTunes?.filter(tag => tag.id === key).map(tag => tag.value)).toEqual([
      'First value',
      'Second value'
    ]);
    const replaced = await updateBuffer(preserved, { native: { [key]: ['Replacement A', 'Replacement B'] } });
    expect((await readTags(replaced)).native.iTunes?.filter(tag => tag.id === key).map(tag => tag.value)).toEqual([
      'Replacement A',
      'Replacement B'
    ]);
    expect(Buffer.from(replaced).includes(duplicates)).toBe(false);
    const removed = await updateBuffer(preserved, { native: { [key]: null } });
    expect(Object.hasOwn(orderTags((await readTags(removed)).native.iTunes ?? []), key)).toBe(false);
    for (const output of [preserved, replaced, removed]) {
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    }
  });

  it('preserves binary freeform data types, versions and locales across unrelated edits', async () => {
    const body = freeformBody(
      'BINARY',
      atom('data', Buffer.from([0, 0, 0, 0, 0, 0, 0, 7, 0, 255, 128, 1])),
      atom('data', Buffer.from([42, 0, 0, 142, 0, 0, 0, 9, 254, 0, 129, 2]))
    );
    const item = atom('----', body);
    const input = mapItems(await fixture('alac'), items => Buffer.concat([items, item]));
    const preserved = await updateBuffer(input, { album: 'Keep opaque data' });
    expect(Buffer.from(preserved).includes(item)).toBe(true);
    const copied = await updateBuffer(await fixture('alac'), {
      native: { '----:com.apple.iTunes:BINARY': body }
    });
    expect(Buffer.from(copied).includes(item)).toBe(true);
    const removed = await updateBuffer(preserved, { native: { '----:com.apple.iTunes:BINARY': null } });
    expect(Buffer.from(removed).includes(item)).toBe(false);
    expect(Buffer.from(mdat(preserved))).toEqual(Buffer.from(mdat(input)));
  });

  it.each(['aART', 'zzzz'])('preserves an unreadable %s item until explicitly replaced or deleted', async key => {
    // The outer item is well framed; its internal payload is intentionally undecodable.
    const opaque = atom(key, atom('datA', Buffer.from([255, 0, 128, 1, 2])));
    const input = mapItems(await fixture('alac'), items => Buffer.concat([items, opaque]));
    const preserved = await updateBuffer(input, { title: 'Unrelated edit' });
    expect(Buffer.from(preserved).includes(opaque)).toBe(true);
    const replaced = await updateBuffer(preserved, { native: { [key]: 'Readable replacement' } });
    expect(Buffer.from(replaced).includes(opaque)).toBe(false);
    expect(Buffer.from(replaced).includes(atom(key, textData('Readable replacement')))).toBe(true);
    const removed = await updateBuffer(preserved, { native: { [key]: null } });
    expect(Buffer.from(removed).includes(opaque)).toBe(false);
    for (const output of [preserved, replaced, removed]) {
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    }
  });

  it('retains explicit false flags and zero numeric values until null deletion', async () => {
    const initial = await updateBuffer(await fixture('alac'), {
      compilation: true,
      gapless: true,
      bpm: 140,
      trackNumber: 3,
      trackTotal: 8,
      discNumber: 2,
      discTotal: 4
    });
    const output = await updateBuffer(initial, {
      compilation: false,
      gapless: false,
      bpm: 0,
      trackNumber: 0,
      discTotal: 0
    });
    const tags = await readTags(output);
    expect(tags.common.compilation).toBe(false);
    expect(tags.common.gapless).toBe(false);
    expect(tags.common.bpm).toBe(0);
    // music-metadata normalizes zero pair components to null in common tags.
    expect(tags.common.trackNumber).toBeUndefined();
    expect(tags.common.trackTotal).toBe(8);
    expect(tags.common.discNumber).toBe(2);
    expect(tags.common.discTotal).toBeUndefined();
    expect(tags.native.iTunes).toContainEqual({ id: 'trkn', value: '0/8' });
    expect(tags.native.iTunes).toContainEqual({ id: 'disk', value: '2/0' });
    for (const id of ['cpil', 'pgap', 'tmpo']) {
      expect(tags.native.iTunes?.filter(tag => tag.id === id)).toEqual([{ id, value: 0 }]);
    }
    const removed = await updateBuffer(output, { compilation: null, gapless: null, bpm: null });
    expect((await readTags(removed)).native.iTunes?.filter(tag => ['cpil', 'pgap', 'tmpo'].includes(tag.id))).toEqual(
      []
    );
    expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(initial)));
  });

  it('accepts short artwork format names', async () => {
    const input = await fixture('aac-faststart');
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    const tagged = await updateBuffer(input, {
      picture: [
        { format: 'jpg', data: jpeg },
        { format: 'JPEG', data: jpeg },
        { format: 'png', data: png }
      ]
    });
    const pictures = (await readTags(tagged)).pictures;
    expect(pictures.map(picture => picture.format)).toEqual(['image/jpeg', 'image/jpeg', 'image/png']);
    expect(pictures.map(picture => Buffer.from(picture.data))).toEqual([
      Buffer.from(jpeg),
      Buffer.from(jpeg),
      Buffer.from(png)
    ]);
  });

  it('writes artwork whose format and data are accessors of a class', async () => {
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    class Cover {
      get format() {
        return 'image/jpeg';
      }
      get data() {
        return jpeg;
      }
    }
    const tagged = await updateBuffer(await fixture('aac-faststart'), { picture: [new Cover()] });
    const pictures = (await readTags(tagged)).pictures;
    expect(pictures.map(picture => picture.format)).toEqual(['image/jpeg']);
    expect(Buffer.from(pictures[0].data)).toEqual(Buffer.from(jpeg));
  });

  it.each([
    ['a picture list which is not an array', 'cover.jpg'],
    ['a picture which is not an object', ['cover.jpg']],
    // biome-ignore lint/suspicious/noSparseArray: deliberately invalid input
    ['a picture list with a hole', [{ format: 'image/jpeg', data: Uint8Array.of(255, 216, 255, 217) }, ,]],
    ['a picture without a format', [{ data: Uint8Array.of(255, 216, 255, 217) }]],
    ['a picture with an empty format', [{ format: '', data: Uint8Array.of(255, 216, 255, 217) }]],
    ['picture data which is not a Uint8Array', [{ format: 'image/jpeg', data: [255, 216, 255, 217] }]]
  ])('rejects %s as an invalid patch without touching input', async (_label, picture) => {
    const original = await fixture('aac-faststart');
    const copy = Buffer.from(original);
    // biome-ignore lint/suspicious/noExplicitAny: deliberately invalid input
    await expect(updateBuffer(original, { picture: picture as any })).rejects.toBeInstanceOf(InvalidPatchError);
    expect(original).toEqual(copy);
  });

  it('round-trips mixed JPEG and PNG artwork and preserves it across text edits', async () => {
    const input = await fixture('aac-faststart');
    // Payload signatures are enough here: this tests tag encoding, not image decoding.
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=',
      'base64'
    );
    const tagged = await updateBuffer(input, {
      picture: [
        { format: 'image/jpeg', data: jpeg },
        { format: 'image/png', data: png }
      ]
    });
    const preserved = await updateBuffer(tagged, { title: 'Keep both picture' });
    const pictures = (await readTags(preserved)).pictures;
    expect(pictures.map(picture => picture.format)).toEqual(['image/jpeg', 'image/png']);
    expect(pictures.map(picture => Buffer.from(picture.data))).toEqual([Buffer.from(jpeg), png]);
    const replaced = await updateBuffer(preserved, { picture: [{ format: 'image/png', data: png }] });
    expect((await readTags(replaced)).pictures.map(picture => Buffer.from(picture.data))).toEqual([png]);
    const removed = await updateBuffer(replaced, { picture: null });
    expect((await readTags(removed)).pictures).toEqual([]);
    for (const output of [preserved, replaced, removed]) {
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    }
  });

  it('rebuilds nested extended-size metadata parents through growth and shrinkage', async () => {
    const parents = new Set(['moov', 'udta', 'meta', 'ilst']);
    const widen = (bytes: Uint8Array): Buffer =>
      Buffer.concat(
        boxes(bytes).map(box => {
          let body = bytes.subarray(box.start + box.header, box.end);
          if (!parents.has(box.type)) {
            return bytes.subarray(box.start, box.end);
          }
          if (box.type === 'meta') {
            body = Buffer.concat([body.subarray(0, 4), widen(body.subarray(4))]);
          } else if (box.type !== 'ilst') {
            body = widen(body);
          }
          const header = Buffer.alloc(16);
          header.writeUInt32BE(1);
          header.write(box.type, 4, 'latin1');
          header.writeBigUInt64BE(BigInt(body.length + 16), 8);
          return Buffer.concat([header, body]);
        })
      );
    const input = widen(await fixture('alac'));
    const grown = await updateBuffer(input, { title: 'Extended metadata '.repeat(40), gapless: true });
    const shrunk = await updateBuffer(grown, { title: 'Small', gapless: null });
    expect(grown.length).toBeGreaterThan(input.length);
    expect(shrunk.length).toBeLessThan(grown.length);
    expect((await readTags(shrunk)).common.title).toBe('Small');
    for (const output of [grown, shrunk]) {
      const movie = boxes(output).find(box => box.type === 'moov')!;
      expect(movie.end).toBe(output.length);
      const udta = boxes(output, movie.start + movie.header, movie.end).find(box => box.type === 'udta')!;
      const meta = boxes(output, udta.start + udta.header, udta.end).find(box => box.type === 'meta')!;
      const list = boxes(output, meta.start + meta.header + 4, meta.end).find(box => box.type === 'ilst')!;
      expect(boxes(output, list.start + list.header, list.end).map(box => box.type)).toContain('©nam');
      expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    }
  });

  // Recreate the multiple-udta shape of node-taglib-sharp's #658920 fixture.
  it('preserves an empty name in a separate udta while editing the metadata container', async () => {
    const opaque = atom('udta', atom('name', Buffer.alloc(4)));
    const input = rewrite(await fixture('alac'), (box, body) =>
      box.type === 'moov' ? Buffer.concat([opaque, body]) : body
    );
    const output = await updateBuffer(input, { title: 'Edited across multiple udta containers' });
    expect((await readTags(output)).common.title).toBe('Edited across multiple udta containers');
    const movie = boxes(output).find(box => box.type === 'moov')!;
    const userData = boxes(output, movie.start + movie.header, movie.end).filter(box => box.type === 'udta');
    expect(userData).toHaveLength(2);
    expect(Buffer.from(output.subarray(userData[0]!.start, userData[0]!.end))).toEqual(opaque);
    const metadata = boxes(output, userData[1]!.start + userData[1]!.header, userData[1]!.end);
    expect(metadata.filter(box => box.type === 'meta')).toHaveLength(1);
    expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
    expect(offsets(output)).toEqual(offsets(input));
  });

  // #676934 declares an ~800 MB atom in a small file. Never allocate its claimed size.
  it.each(['top-level', 'nested'])('rejects oversized %s atoms before writing', async location => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-oversized-'));
    try {
      const file = path.join(dir, 'bad.m4a');
      const input = await fixture('alac');
      const movie = boxes(input).find(box => box.type === 'moov')!;
      const target =
        location === 'top-level'
          ? movie
          : boxes(input, movie.start + movie.header, movie.end).find(box => box.type === 'trak')!;
      input.writeUInt32BE(800 * 1024 * 1024, target.start);
      await fs.writeFile(file, input);
      const source = await openSource(file);
      try {
        const read = vi.spyOn(source, 'read');
        await expect(buildMp4Update(source, { title: 'No' }, {})).rejects.toBeInstanceOf(InvalidFileError);
        expect(read.mock.calls.length).toBeGreaterThan(0);
        expect(read.mock.calls.every(([, length]) => length <= input.length)).toBe(true);
      } finally {
        await source.close();
      }
      await expect(updateFile(file, { title: 'No' }, { backup: true })).rejects.toBeInstanceOf(InvalidFileError);
      expect(await fs.readFile(file)).toEqual(input);
      expect(await fs.readdir(dir)).toEqual(['bad.m4a']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('creates metadata without duplicating an existing udta container', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => (box.type === 'meta' ? null : body));
    const result = await updateBuffer(input, { title: 'Created' });
    expect((await readTags(result)).common.title).toBe('Created');
    const movie = boxes(result).find(b => b.type === 'moov')!;
    expect(boxes(result, movie.start + movie.header, movie.end).filter(b => b.type === 'udta')).toHaveLength(1);
    expect(Buffer.from(mdat(result))).toEqual(Buffer.from(mdat(input)));
  });

  it('creates missing udta, preserves size-to-end children and repeated artists', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => (box.type === 'udta' ? null : body));
    // The terminal moov uses a size-to-end header.
    const movie = boxes(input).find(b => b.type === 'moov')!;
    input.writeUInt32BE(0, movie.start);
    const result = await updateBuffer(input, { artists: ['One', 'Two'], trackTotal: 9 });
    const common = (await readTags(result)).common;
    expect(common.artists).toEqual(['One', 'Two']);
    expect(common.trackTotal).toBe(9);
    expect(Buffer.from(mdat(result))).toEqual(Buffer.from(mdat(input)));
  });

  it('preserves a size-to-end opaque child when appending a metadata container', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => (box.type === 'udta' ? null : body));
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const tail = atom('zzzz', Uint8Array.of(1, 2, 3));
    tail.writeUInt32BE(0);
    const modified = Buffer.concat([
      input.subarray(0, movie.start),
      atom('moov', Buffer.concat([input.subarray(movie.start + 8), tail]))
    ]);
    const result = await updateBuffer(modified, { title: 'Created' });
    expect((await readTags(result)).common.title).toBe('Created');
    const moov = boxes(result).find(b => b.type === 'moov')!;
    expect(boxes(result, moov.start + moov.header, moov.end).map(b => b.type)).toContain('zzzz');
  });

  it('handles co64 tables and extended movie sizes', async () => {
    const input = rewrite(await fixture('alac'), (box, body) => {
      if (box.type !== 'stco') {
        return body;
      }
      const count = Token.UINT32_BE.get(body, 4);
      const wide = Buffer.alloc(8 + 8 * count);
      body.subarray(0, 8).forEach((v, i) => {
        wide[i] = v;
      });
      for (let i = 0; i < count; i++) {
        wide.writeBigUInt64BE(BigInt(Token.UINT32_BE.get(body, 8 + i * 4)), 8 + i * 8);
      }
      return wide;
    });
    // Rename the changed table and give the trailing moov an extended header.
    const stco = input.indexOf(Buffer.from('stco'));
    input.write('co64', stco);
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const h = Buffer.alloc(16);
    h.writeUInt32BE(1);
    h.write('moov', 4);
    h.writeBigUInt64BE(BigInt(movie.end - movie.start + 8), 8);
    const extended = Buffer.concat([input.subarray(0, movie.start), h, input.subarray(movie.start + 8)]);
    const result = await updateBuffer(extended, { title: 'Wide' });
    expect(offsets(result)).toEqual(offsets(input));
    expect((await readTags(result)).common.title).toBe('Wide');
    expect(Buffer.from(mdat(result))).toEqual(Buffer.from(mdat(input)));
  });

  it('rejects external data references, unsupported metadata handlers and malformed nested sizes', async () => {
    const original = await fixture('alac');
    const external = Buffer.from(original);
    const url = external.indexOf(Buffer.from('url '));
    external.writeUInt32BE(0, url + 4);
    await expect(updateBuffer(external, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    const mdta = Buffer.from(original);
    const handler = mdta.indexOf(Buffer.from('mdir'));
    mdta.write('mdta', handler);
    await expect(updateBuffer(mdta, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    const truncated = Buffer.from(original);
    const table = truncated.indexOf(Buffer.from('stco'));
    truncated.writeUInt32BE(1000, table + 8);
    await expect(updateBuffer(truncated, { title: 'No' })).rejects.toBeInstanceOf(InvalidFileError);
  });

  describe('updates one part of a track number', () => {
    const size32 = (length: number) => [0, 0, 0, length + 16, ...Buffer.from('data')];
    const size64 = (length: number) => [0, 0, 0, 1, ...Buffer.from('data'), 0, 0, 0, 0, 0, 0, 0, length + 24];
    const title = [0, 0, 0, 25, 0xa9, ...Buffer.from('nam'), ...size32(1), 0, 0, 0, 1, 0, 0, 0, 0, 65];

    it.each([
      ['total, without a stored total', size32, [0, 0, 1, 5], { of: 7 }, [0, 0, 1, 5, 0, 7, 0, 0]],
      ['total, without a stored total (64-bit atom size)', size64, [0, 0, 1, 5], { of: 7 }, [0, 0, 1, 5, 0, 7, 0, 0]],
      ['total, with an empty value', size32, [], { of: 7 }, [0, 0, 0, 0, 0, 7, 0, 0]],
      ['number, with a stored total', size32, [0, 0, 0, 5, 1, 44, 0, 0], { no: 6 }, [0, 0, 0, 6, 1, 44, 0, 0]]
    ])('%s', (_, dataHeader, value, track, expected) => {
      const data = [...dataHeader(value.length), 0, 0, 0, 0, 0, 0, 0, 0, ...value];
      const items = Uint8Array.from([0, 0, 0, data.length + 8, ...Buffer.from('trkn'), ...data, ...title]);
      const output = mp4Tags.editItems(items, { track });
      const written = boxes(output, 8).find(box => box.type === 'trkn') as Atom;
      expect([...output.subarray(written.start + 24, written.end)]).toEqual(expected);
    });

    it.each([
      ['0261', { of: 7 }, [0, 0, 1, 5, 0, 7, 0, 0]],
      ['12/345', { of: 7 }, [0, 0, 0, 12, 0, 7, 0, 0]],
      ['12/345', { no: 13 }, [0, 0, 0, 13, 1, 89, 0, 0]],
      ['', { of: 7 }, [0, 0, 0, 0, 0, 7, 0, 0]]
    ])('of a number stored as text: "%s" (case %#)', (text, track, expected) => {
      const data = [...size32(text.length), 0, 0, 0, 1, 0, 0, 0, 0, ...Buffer.from(text)];
      const items = Uint8Array.from([0, 0, 0, data.length + 8, ...Buffer.from('trkn'), ...data, ...title]);
      const output = mp4Tags.editItems(items, { track });
      const written = boxes(output, 8).find(box => box.type === 'trkn') as Atom;
      expect([...output.subarray(written.start + 24, written.end)]).toEqual(expected);
    });

    it('reads back a number above 255 after updating the total', async () => {
      const initial = await updateBuffer(await fixture('alac'), { track: { no: 261, of: 300 } });
      const output = await updateBuffer(initial, { track: { of: 301 } });
      expect((await readTags(output)).common).toMatchObject({ trackNumber: 261, trackTotal: 301 });
    });
  });

  describe('movie builds per update', () => {
    // The item list is edited once for each build of the movie
    async function update(name: string, patch: TagPatch) {
      const input = await fixture(name);
      const editItems = vi.spyOn(mp4Tags, 'editItems');
      try {
        const output = await updateBuffer(input, patch);
        return { input, output, builds: editItems.mock.calls.length };
      } finally {
        editItems.mockRestore();
      }
    }
    const title = async (bytes: Uint8Array) => (await readTags(bytes)).common.title;

    it('builds the movie once if its size does not change', async () => {
      // aac-faststart: the movie precedes the media
      const original = (await title(await fixture('aac-faststart'))) as string;
      const replacement = 'x'.repeat(original.length);
      expect(replacement).not.toBe(original);
      const { input, output, builds } = await update('aac-faststart', { title: replacement });
      expect(builds).toBe(1);
      expect(output.length).toBe(input.length);
      expect(await title(output)).toBe(replacement);
      expect(offsets(output)).toEqual(offsets(input));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    });

    it('builds the movie again to move the chunk offsets of media following a resized movie', async () => {
      const { input, output, builds } = await update('aac-faststart', { title: 'Growing metadata '.repeat(10) });
      const delta = output.length - input.length;
      expect(delta).toBeGreaterThan(0);
      expect(builds).toBe(2);
      expect(offsets(output)).toEqual(offsets(input).map(offset => offset + delta));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    });

    it('builds the movie once if it follows the media, also when its size changes', async () => {
      // alac: the media precedes the movie, no chunk offset depends on the size of the movie
      const { input, output, builds } = await update('alac', { title: 'Growing metadata '.repeat(10) });
      expect(output.length).toBeGreaterThan(input.length);
      expect(builds).toBe(1);
      expect(await title(output)).toBe('Growing metadata '.repeat(10));
      expect(offsets(output)).toEqual(offsets(input));
      expect(chunkHeads(output)).toEqual(chunkHeads(input));
    });
  });

  it('promotes overflowing stco entries to co64 without reading a multi-gigabyte media payload', async () => {
    const input = await fixture('aac-faststart');
    const top = boxes(input);
    const ftyp = top.find(b => b.type === 'ftyp')!;
    const movie = top.find(b => b.type === 'moov')!;
    const moov = Buffer.from(input.subarray(movie.start, movie.end));
    const table = moov.indexOf(Buffer.from('stco'));
    const count = moov.readUInt32BE(table + 8);
    for (let i = 0; i < count; i++) {
      moov.writeUInt32BE(0xfffffff0, table + 12 + 4 * i);
    }
    const size = 0x100000100;
    const mdatHeader = Buffer.alloc(16);
    mdatHeader.writeUInt32BE(1);
    mdatHeader.write('mdat', 4);
    mdatHeader.writeBigUInt64BE(BigInt(size - (ftyp.end - ftyp.start) - moov.length), 8);
    const prefix = Buffer.concat([input.subarray(ftyp.start, ftyp.end), moov, mdatHeader]);
    const backing = await openSource(prefix);
    try {
      const source = {
        tokenizer: backing.tokenizer,
        size,
        read: async (offset: number, length: number) => {
          if (offset + length > prefix.length) {
            throw new Error('Unexpected media payload read');
          }
          return prefix.subarray(offset, offset + length);
        },
        close: async () => {
          /* The borrowed source remains owned by the caller. */
        }
      };
      const update = await buildMp4Update(source, { title: 'Growing metadata '.repeat(100) }, {});
      const result = update.chunks.find((chunk): chunk is Uint8Array => chunk instanceof Uint8Array)!;
      expect(Buffer.from(result).includes(Buffer.from('co64'))).toBe(true);
      expect(offsets(result)).toEqual(new Array(count).fill(0xfffffff0 + result.length - moov.length));
    } finally {
      await backing.close();
    }
  });

  it('rejects duplicate movies, unsupported structures and missing chunk tables', async () => {
    const input = await fixture('alac');
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const duplicate = Buffer.concat([input, input.subarray(movie.start, movie.end)]);
    await expect(updateBuffer(duplicate, { title: 'No' })).rejects.toBeInstanceOf(InvalidFileError);
    for (const type of ['cmov', 'saio']) {
      const modified = rewrite(input, (box, body) =>
        box.type === 'moov' ? Buffer.concat([body, atom(type, new Uint8Array())]) : body
      );
      await expect(updateBuffer(modified, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    }
    const missing = rewrite(input, (box, body) => (box.type === 'stco' ? null : body));
    await expect(updateBuffer(missing, { title: 'No' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(input, { title: 'No' }, { padding: 100 })).rejects.toBeInstanceOf(
      UnsupportedFeatureError
    );
  });

  it('handles size-to-end media and clears complete number pairs and numeric fields', async () => {
    const input = await fixture('aac-faststart');
    const media = boxes(input).find(b => b.type === 'mdat')!;
    input.writeUInt32BE(0, media.start);
    const first = await updateBuffer(input, {
      trackNumber: 2,
      trackTotal: 10,
      discNumber: 1,
      discTotal: 2,
      bpm: 120,
      gapless: true
    });
    const output = await updateBuffer(first, { trackNumber: null, discNumber: null, bpm: null, gapless: null });
    const tags = await readTags(output);
    expect(tags.common.trackNumber).toBeUndefined();
    expect(tags.common.discNumber).toBeUndefined();
    expect(tags.common.bpm).toBeUndefined();
    expect(tags.common.gapless).toBeUndefined();
    expect(Buffer.from(mdat(output))).toEqual(Buffer.from(mdat(input)));
  });

  it('replaces freeform names without case sensitivity and applies native overrides last', async () => {
    const input = await updateBuffer(await fixture('alac'), {
      native: { '----:com.apple.iTunes:REPLAYGAIN_TRACK_GAIN': '-10 dB' }
    });
    const output = await updateBuffer(input, {
      replayGainTrackGain: '-6 dB',
      native: { '----:com.apple.iTunes:ReplayGain_Track_Gain': '-3 dB' }
    });
    const tags = await readTags(output);
    expect(tags.common.replayGainTrackGain?.dB).toBe(-3);
    expect(tags.native.iTunes?.filter(tag => tag.id.toLowerCase().endsWith(':replaygain_track_gain'))).toHaveLength(1);
  });

  it('rejects unsafe file rewrites without changing the original or creating a backup', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'editor-mp4-rejected-'));
    try {
      const file = path.join(dir, 'bad.m4a');
      const input = Buffer.concat([await fixture('aac-faststart'), atom('meta', new Uint8Array())]);
      await fs.writeFile(file, input);
      await expect(updateFile(file, { title: 'No' }, { backup: true })).rejects.toBeInstanceOf(UnsupportedFeatureError);
      expect(await fs.readFile(file)).toEqual(input);
      expect(await fs.readdir(dir)).toEqual(['bad.m4a']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('supports native deletion and rejects unsupported values without touching input', async () => {
    const original = await fixture('alac');
    const copy = Buffer.from(original);
    await expect(
      updateBuffer(original, { picture: [{ format: 'image/webp', data: new Uint8Array() }] })
    ).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(original, { bpm: -1 })).rejects.toThrow();
    await expect(updateBuffer(original, { trackNumber: 65536 })).rejects.toThrow();
    await expect(updateBuffer(original, { native: { 'bad-key': 'value' } })).rejects.toThrow();
    const result = await updateBuffer(original, {
      native: { '©nam': null, '----:com.apple.iTunes:PRIVATE': ['A', 'B'] }
    });
    expect((await readTags(result)).common.title).toBeUndefined();
    expect(original).toEqual(copy);
  });
});
