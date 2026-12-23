import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as Token from 'token-types';
import { parseBuffer, parseFile, UnsupportedFeatureError, updateBuffer, updateFile } from '../lib/index.js';
import { openSource } from '../lib/write/core/source.js';
import { relocateFragments } from '../lib/write/mp4/fragments.js';
import * as mp4Boxes from './helpers/mp4-boxes.js';
import { readSample, sampleFile } from './helpers/util.js';

const fixture = (name: string) => readSample(`mp4/${name}.m4a`);

type Atom = mp4Boxes.Box;

const { atom, boxes } = mp4Boxes;

describe('Fragmented MP4', () => {
  const sample = (name: string) => readSample(`mp4/${name}`);
  const children = (bytes: Uint8Array, box: Atom) => boxes(bytes, box.start + box.header, box.end);
  /** The base data offset of each track fragment header holding one */
  const baseOffsets = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'moof')
      .flatMap(moof => children(bytes, moof).filter(b => b.type === 'traf'))
      .flatMap(traf => children(bytes, traf).filter(b => b.type === 'tfhd'))
      .filter(tfhd => bytes[tfhd.start + tfhd.header + 3] & 1)
      .map(tfhd => Number(Token.UINT64_BE.get(bytes, tfhd.start + tfhd.header + 8)));
  /** The movie fragment offsets of the random access index */
  const indexedOffsets = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'mfra')
      .flatMap(mfra => children(bytes, mfra).filter(b => b.type === 'tfra'))
      .flatMap(tfra => {
        const body = tfra.start + tfra.header;
        const width = bytes[body] === 1 ? 8 : 4;
        const lengths = bytes[body + 11];
        const entry = 2 * width + ((lengths >> 4) & 3) + ((lengths >> 2) & 3) + (lengths & 3) + 3;
        return Array.from({ length: Token.UINT32_BE.get(bytes, body + 12) }, (_, i) => {
          const position = body + 16 + i * entry + width;
          return width === 8 ? Number(Token.UINT64_BE.get(bytes, position)) : Token.UINT32_BE.get(bytes, position);
        });
      });
  const starts = (bytes: Uint8Array, type: string) =>
    boxes(bytes)
      .filter(b => b.type === type)
      .map(b => b.start);
  const media = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'mdat')
      .map(b => Buffer.from(bytes.subarray(b.start, b.end)));
  const picture = [{ format: 'image/jpeg', data: new Uint8Array(4096).fill(7) }];
  /** The input with its base data offsets and indexed movie fragment offsets moved */
  const moveOffsets = (input: Uint8Array, by: number, runs = 0) => {
    const output = Buffer.from(input);
    for (const top of boxes(output)) {
      for (const box of ['moof', 'mfra'].includes(top.type) ? children(output, top) : []) {
        if (box.type === 'tfra') {
          const body = box.start + box.header;
          for (let i = 0; i < output.readUInt32BE(body + 12); i++) {
            const position = body + 16 + i * 19 + 8;
            output.writeBigUInt64BE(output.readBigUInt64BE(position) + BigInt(by), position);
          }
        }
        for (const child of box.type === 'traf' ? children(output, box) : []) {
          const body = child.start + child.header;
          if (child.type === 'tfhd') {
            output.writeBigUInt64BE(output.readBigUInt64BE(body + 8) + BigInt(by), body + 8);
          } else if (child.type === 'trun') {
            output.writeInt32BE(output.readInt32BE(body + 8) + runs, body + 8);
          }
        }
      }
    }
    return output;
  };
  /** The file offset of the samples of each run: its data offset from the base of its track fragment */
  const sampleOffsets = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'moof')
      .flatMap(moof => children(bytes, moof).filter(b => b.type === 'traf'))
      .map(traf => {
        const [head, run] = ['tfhd', 'trun'].map(type => children(bytes, traf).find(b => b.type === type)!);
        return (
          Number(Token.UINT64_BE.get(bytes, head.start + head.header + 8)) +
          Token.INT32_BE.get(bytes, run.start + run.header + 8)
        );
      });
  const mediaStarts = (bytes: Uint8Array) =>
    boxes(bytes)
      .filter(b => b.type === 'mdat')
      .map(b => b.start + b.header);
  /** A box of the input with its body replaced, wherever it is nested */
  const replaceBody = (input: Buffer, type: string, edit: (body: Buffer) => void) => {
    const output = Buffer.from(input);
    const position = output.indexOf(Buffer.from(type)) - 4;
    edit(output.subarray(position + 8, position + output.readUInt32BE(position)));
    return output;
  };

  it('moves the base data offsets and the random access index along with the fragments', async () => {
    const input = await sample('fragmented-base-data-offset.m4a');
    expect(baseOffsets(input)).toEqual(starts(input, 'moof'));
    const output = await updateBuffer(input, { title: 'Fragmented', picture });
    const { common, format } = await parseBuffer(output, 'audio/mp4');
    expect(common.title).toBe('Fragmented');
    expect(common.picture?.[0].data).toEqual(picture[0].data);
    expect(format.duration).toBe((await parseBuffer(input, 'audio/mp4')).format.duration);
    expect(output.length).toBeGreaterThan(input.length + 4096);
    expect(starts(output, 'moof')).toEqual(starts(input, 'moof').map(start => start + output.length - input.length));
    expect(baseOffsets(output)).toEqual(starts(output, 'moof'));
    expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    expect(media(output)).toEqual(media(input));
    // Removing the tags moves the fragments back
    const removed = await updateBuffer(output, { title: null, picture: null });
    expect(removed.length).toBeLessThan(output.length);
    expect(baseOffsets(removed)).toEqual(starts(removed, 'moof'));
    expect(indexedOffsets(removed)).toEqual(starts(removed, 'moof'));
  });

  it('updates a fragmented file in place', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mm-fragmented-'));
    try {
      const file = path.join(dir, 'fragmented.m4a');
      await fs.copyFile(sampleFile('mp4/fragmented-base-data-offset.m4a'), file);
      await updateFile(file, { title: 'Fragmented file', picture });
      const output = await fs.readFile(file);
      expect((await parseFile(file)).common.title).toBe('Fragmented file');
      expect(baseOffsets(output)).toEqual(starts(output, 'moof'));
      expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a segment index and fragments which are relative to their movie fragment', async () => {
    const input = await sample('fragmented-sidx.m4a');
    expect(baseOffsets(input)).toEqual([]);
    const output = await updateBuffer(input, { title: 'Indexed', picture });
    expect((await parseBuffer(output, 'audio/mp4')).common.title).toBe('Indexed');
    const delta = output.length - input.length;
    const index = boxes(input).find(b => b.type === 'sidx')!;
    expect(Buffer.from(output.subarray(index.start + delta, index.end + delta))).toEqual(
      input.subarray(index.start, index.end)
    );
    expect(boxes(output).map(b => b.type)).toEqual(boxes(input).map(b => b.type));
    expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    expect(media(output)).toEqual(media(input));
  });

  it('moves a random access index with 32-bit offsets', async () => {
    const input = await sample('frag_bunny.mp4');
    const output = await updateBuffer(input, { title: 'Bunny', picture });
    expect((await parseBuffer(output, 'video/mp4')).common.title).toBe('Bunny');
    const delta = output.length - input.length;
    const indexed = indexedOffsets(input);
    expect(indexed.length).toBeGreaterThan(0);
    expect(boxes(input).find(b => b.type === 'mfra')!.start).toBeGreaterThan(
      boxes(input).find(b => b.type === 'moov')!.end
    );
    // Each entry still locates the same movie fragment
    expect(indexed.every(offset => starts(input, 'moof').includes(offset))).toBe(true);
    expect(indexedOffsets(output)).toEqual(indexed.map(offset => offset + delta));
    expect(starts(output, 'moof')).toEqual(starts(input, 'moof').map(start => start + delta));
    const source = await openSource(input);
    try {
      await expect(relocateFragments(source, boxes(input), 0, 0xffffffff)).rejects.toThrow(
        'MP4 movie fragment offset exceeds 32 bits'
      );
    } finally {
      await source.close();
    }
  });

  it('leaves the offsets of data preceding the movie in place', async () => {
    const input = await sample('fragmented-base-data-offset.m4a');
    const movie = boxes(input).find(b => b.type === 'moov')!;
    const length = movie.end - movie.start;
    // The movie moved to the end: nothing follows it
    const trailing = moveOffsets(
      Buffer.concat([
        input.subarray(0, movie.start),
        input.subarray(movie.end),
        input.subarray(movie.start, movie.end)
      ]),
      -length
    );
    expect(baseOffsets(trailing)).toEqual(starts(trailing, 'moof'));
    expect(indexedOffsets(trailing)).toEqual(starts(trailing, 'moof'));
    const output = await updateBuffer(trailing, { title: 'Trailing movie', picture });
    expect((await parseBuffer(output, 'audio/mp4')).common.title).toBe('Trailing movie');
    expect(baseOffsets(output)).toEqual(starts(output, 'moof'));
    expect(indexedOffsets(output)).toEqual(starts(output, 'moof'));
    expect(Buffer.from(output.subarray(0, trailing.length - length))).toEqual(
      trailing.subarray(0, trailing.length - length)
    );
  });

  it('moves a base data offset which precedes the samples its runs locate', async () => {
    const original = await sample('fragmented-base-data-offset.m4a');
    expect(sampleOffsets(original)).toEqual(mediaStarts(original));
    // Each base moved to the start of the file, with the data offset of its run making up for it
    const bases = baseOffsets(original);
    const input = Buffer.from(original);
    boxes(input)
      .filter(b => b.type === 'moof')
      .forEach((moof, i) => {
        const moved = moveOffsets(input.subarray(moof.start, moof.end), -bases[i], bases[i]);
        input.set(moved, moof.start);
      });
    expect(baseOffsets(input)).toEqual(bases.map(() => 0));
    expect(sampleOffsets(input)).toEqual(mediaStarts(input));
    const output = await updateBuffer(input, { title: 'Zero base', picture });
    expect(baseOffsets(output)).toEqual(bases.map(() => output.length - input.length));
    expect(sampleOffsets(output)).toEqual(mediaStarts(output));
    // A run without a data offset starts at the base: the base of each track fragment is the start of its samples
    let based = Buffer.from(original);
    for (const moof of boxes(based)
      .filter(b => b.type === 'moof')
      .reverse()) {
      const traf = children(based, moof).find(b => b.type === 'traf')!;
      const run = children(based, traf).find(b => b.type === 'trun')!;
      const field = run.start + run.header + 8;
      // Clear data-offset-present and remove the data offset, keeping the other fields of the run
      based[run.start + run.header + 3] &= ~1;
      for (const box of [run, traf, moof]) {
        based.writeUInt32BE(based.readUInt32BE(box.start) - 4, box.start);
      }
      based = Buffer.concat([based.subarray(0, field), based.subarray(field + 4)]);
    }
    const payloads = mediaStarts(based);
    boxes(based)
      .filter(b => b.type === 'moof')
      .forEach((moof, i) => {
        const traf = children(based, moof).find(b => b.type === 'traf')!;
        const head = children(based, traf).find(b => b.type === 'tfhd')!;
        based.writeBigUInt64BE(BigInt(payloads[i]), head.start + head.header + 8);
        const run = children(based, traf).find(b => b.type === 'trun')!;
        expect(based[run.start + run.header + 3] & 1).toBe(0);
      });
    for (const index of boxes(based).filter(b => b.type === 'mfra')) {
      const table = children(based, index).find(b => b.type === 'tfra')!;
      starts(based, 'moof').forEach((start, i) => {
        based.writeBigUInt64BE(BigInt(start), table.start + table.header + 16 + i * 19 + 8);
      });
    }
    expect((await parseBuffer(based, 'audio/mp4')).format.duration).toBe(
      (await parseBuffer(original, 'audio/mp4')).format.duration
    );
    expect(baseOffsets(based)).toEqual(mediaStarts(based));
    const continued = await updateBuffer(based, { title: 'Continued', picture });
    expect(baseOffsets(continued)).toEqual(mediaStarts(continued));
    expect(indexedOffsets(continued)).toEqual(starts(continued, 'moof'));
    expect(media(continued)).toEqual(media(based));
    // Removing the tags moves the bases back to the start of the file
    const removed = await updateBuffer(output, { title: null, picture: null });
    expect(baseOffsets(removed)).toEqual(bases.map(() => 0));
    expect(sampleOffsets(removed)).toEqual(mediaStarts(removed));
    // A run locating samples before the movie, next to runs locating samples after it
    const run = input.indexOf(Buffer.from('trun'));
    const mixed = Buffer.concat([input.subarray(0, run - 4), input.subarray(run - 4)]);
    const traf = mixed.indexOf(Buffer.from('traf')) - 4;
    const moof = mixed.indexOf(Buffer.from('moof')) - 4;
    const size = mixed.readUInt32BE(run - 4);
    const extra = Buffer.from(mixed.subarray(run - 4, run - 4 + size));
    extra.writeInt32BE(8, 16);
    const doubled = Buffer.concat([mixed.subarray(0, run - 4 + size), extra, mixed.subarray(run - 4 + size)]);
    doubled.writeUInt32BE(doubled.readUInt32BE(traf) + size, traf);
    doubled.writeUInt32BE(doubled.readUInt32BE(moof) + size, moof);
    await expect(updateBuffer(doubled, { title: 'No', picture })).rejects.toThrow(
      'MP4 track fragment with samples on both sides of the movie'
    );
  });

  describe('track fragments located by synthetic movie fragments', () => {
    const full = (flags: number, ...fields: Buffer[]) => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(flags);
      return Buffer.concat([head, ...fields]);
    };
    const u32 = (value: number) => {
      const field = Buffer.alloc(4);
      field.writeInt32BE(value | 0);
      return field;
    };
    const u64 = (value: number) => {
      const field = Buffer.alloc(8);
      field.writeBigUInt64BE(BigInt(value));
      return field;
    };
    /** Track fragment header: track ID, preceded by the base data offset if given */
    const tfhd = (flags: number, base?: number) =>
      atom('tfhd', base === undefined ? full(flags, u32(1)) : full(flags | 1, u32(1), u64(base)));
    /** Run of one sample, with its data offset if given */
    const trun = (dataOffset?: number) =>
      atom('trun', dataOffset === undefined ? full(0, u32(1)) : full(1, u32(1), u32(dataOffset)));
    const saio = (version: number, ...offsets: number[]) =>
      atom(
        'saio',
        Buffer.concat([
          Buffer.from([version, 0, 0, 0]),
          u32(offsets.length),
          ...offsets.map(offset => (version ? u64(offset) : u32(offset)))
        ])
      );
    const traf = (...parts: Uint8Array[]) => atom('traf', Buffer.concat(parts));
    // 100 bytes precede the movie fragment; the movie ends at offset 50
    const lead = 100;
    const movieEnd = 50;
    const relocate = async (trafs: Uint8Array[], delta = 1000) => {
      const input = Buffer.concat([atom('free', new Uint8Array(lead - 8)), atom('moof', Buffer.concat(trafs))]);
      const source = await openSource(input);
      try {
        return (await relocateFragments(source, boxes(input), movieEnd, delta)).map(replacement => ({
          offset: replacement.offset,
          value: Number(Buffer.from(replacement.bytes).readBigUInt64BE())
        }));
      } finally {
        await source.close();
      }
    };

    it('leaves a track fragment relative to its movie fragment as it is', async () => {
      expect(await relocate([traf(tfhd(0x020000), trun(64))])).toEqual([]);
      expect(await relocate([traf(tfhd(0), trun(64))])).toEqual([]);
      expect(await relocate([traf(tfhd(0x020000), trun(64), saio(0, 80), saio(1, 90))])).toEqual([]);
    });

    it('rejects a run relative to its movie fragment which locates samples preceding the movie', async () => {
      for (const flags of [0x020000, 0]) {
        await expect(relocate([traf(tfhd(flags), trun(-lead + 10))])).rejects.toThrow(
          'MP4 track fragment with samples on the other side of the movie'
        );
      }
    });

    it('takes a first run without a data offset to start at the base', async () => {
      // The first run starts at the base preceding the movie, the second one follows the movie
      await expect(relocate([traf(tfhd(0, 10), trun(), trun(lead + 64))])).rejects.toThrow(
        'MP4 track fragment with samples on both sides of the movie'
      );
      // Both runs follow the movie
      const moved = await relocate([traf(tfhd(0, lead + 64), trun(), trun(32))]);
      expect(moved.map(replacement => replacement.value)).toEqual([lead + 64 + 1000]);
      // Both runs precede the movie
      expect(await relocate([traf(tfhd(0, 10), trun(), trun(8))])).toEqual([]);
    });

    it('rejects a base data offset which would precede the file', async () => {
      await expect(relocate([traf(tfhd(0, 0), trun(lead + 64))], -10)).rejects.toThrow(
        'MP4 track fragment base data offset would precede the file'
      );
      expect((await relocate([traf(tfhd(0, 10), trun(lead + 64))], -10)).map(r => r.value)).toEqual([0]);
    });

    it('requires auxiliary information to be on the same side of the movie as the samples', async () => {
      for (const version of [0, 1]) {
        const moved = await relocate([traf(tfhd(0, lead), trun(64), saio(version, 80, 90))]);
        expect(moved.map(replacement => replacement.value)).toEqual([lead + 1000]);
        // The auxiliary information precedes the movie, which the moved base would no longer locate
        await expect(relocate([traf(tfhd(0, 0), trun(lead + 64), saio(version, 10))])).rejects.toThrow(
          'MP4 track fragment with samples and auxiliary information on both sides of the movie'
        );
      }
    });

    it('rejects malformed auxiliary information offsets', async () => {
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', new Uint8Array(4)))])).rejects.toThrow(
        'Invalid MP4 auxiliary information offsets'
      );
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', full(1, u32(0))))])).rejects.toThrow(
        'Invalid MP4 auxiliary information offsets'
      );
      await expect(
        relocate([traf(tfhd(0, lead), trun(64), atom('saio', Buffer.concat([Buffer.from([2, 0, 0, 0]), u32(0)])))])
      ).rejects.toThrow('Unsupported MP4 auxiliary information offsets version');
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', full(0, u32(2), u32(80))))])).rejects.toThrow(
        'Truncated MP4 auxiliary information offsets'
      );
      const beyond = Buffer.concat([Buffer.from([1, 0, 0, 0]), u32(1), Buffer.alloc(8, 0xff)]);
      await expect(relocate([traf(tfhd(0, lead), trun(64), atom('saio', beyond))])).rejects.toThrow(
        'MP4 offset exceeds safe range'
      );
      // An auxiliary information type and its parameter precede the entry count
      const typed = atom('saio', full(1, Buffer.from('cenc'), u32(0), u32(1), u32(80)));
      expect((await relocate([traf(tfhd(0, lead), trun(64), typed)])).map(r => r.value)).toEqual([lead + 1000]);
    });

    it('locates a later track fragment without a base by the data of the preceding one', async () => {
      // The data of the first track fragment follows the movie, and that of the second one continues after it
      expect(await relocate([traf(tfhd(0), trun(64)), traf(tfhd(0), trun(0)), traf(tfhd(0), trun())])).toEqual([]);
      await expect(relocate([traf(tfhd(0), trun(64)), traf(tfhd(0), trun(-200))])).rejects.toThrow(
        'MP4 track fragment with data which cannot be located'
      );
      // The data of the first track fragment precedes the movie
      const preceding = traf(tfhd(0, 10), trun(8));
      expect(await relocate([preceding, traf(tfhd(0), trun(0))])).toEqual([]);
      await expect(relocate([preceding, traf(tfhd(0), trun(8))])).rejects.toThrow(
        'MP4 track fragment with data which cannot be located'
      );
      // A track fragment without runs defines no data: its base does not locate the next track fragment
      const empty = traf(tfhd(0, lead + 500));
      await expect(relocate([preceding, empty, traf(tfhd(0), trun(lead + 64))])).rejects.toThrow(
        'MP4 track fragment with data which cannot be located'
      );
      expect((await relocate([preceding, empty, traf(tfhd(0), trun(0))])).map(r => r.value)).toEqual([lead + 1500]);
      // Without any data before it, a track fragment is located by the start of the movie fragment
      await expect(relocate([traf(tfhd(0, 10)), traf(tfhd(0), trun(-lead + 10))])).rejects.toThrow(
        'MP4 track fragment with samples on the other side of the movie'
      );
      expect(await relocate([traf(tfhd(0, 10)), traf(tfhd(0), trun(64))])).toEqual([]);
      // A track fragment without a header or without runs passes the base on
      expect(await relocate([traf(), traf(tfhd(0, lead)), traf(tfhd(0), trun(4))])).toHaveLength(1);
    });

    it('gives each movie fragment its own atom budget', async () => {
      const fragment = Buffer.from(atom('moof', traf(tfhd(0x020000), trun(64))));
      const source = await openSource(fragment);
      try {
        // Three atoms per movie fragment: more than 100,000 atoms in total
        const top = Array.from({ length: 40000 }, () => boxes(fragment)[0]);
        expect(await relocateFragments(source, top, 0, 8)).toEqual([]);
      } finally {
        await source.close();
      }
    });
  });

  it('does not write into the bytes of the source when relocating the random access index', async () => {
    const input = await sample('frag_bunny.mp4');
    const copy = Buffer.from(input);
    // A source returning a view on its bytes
    const source = {
      tokenizer: undefined as never,
      size: input.length,
      read: async (offset: number, length: number) => input.subarray(offset, offset + length),
      close: async () => {
        /* Nothing to close */
      }
    };
    await expect(relocateFragments(source, boxes(input), 0, 0xffffffff)).rejects.toThrow(
      'MP4 movie fragment offset exceeds 32 bits'
    );
    expect(input.equals(copy)).toBe(true);
    expect((await relocateFragments(source, boxes(input), 0, 8)).length).toBeGreaterThan(0);
    expect(input.equals(copy)).toBe(true);
  });

  it('accepts a movie fragment without track fragments', async () => {
    const input = await fixture('aac-faststart');
    const output = await updateBuffer(Buffer.concat([input, atom('moof', new Uint8Array())]), { title: 'Empty' });
    expect((await parseBuffer(output, 'audio/mp4')).common.title).toBe('Empty');
  });

  it('rejects a segment index preceding the movie', async () => {
    const input = await sample('fragmented-sidx.m4a');
    const [type, movie, index] = boxes(input);
    expect([movie.type, index.type]).toEqual(['moov', 'sidx']);
    const reordered = Buffer.concat([
      input.subarray(type.start, type.end),
      input.subarray(index.start, index.end),
      input.subarray(movie.start, movie.end),
      input.subarray(index.end)
    ]);
    await expect(updateBuffer(reordered, { title: 'No' })).rejects.toThrow(
      'MP4 segment index preceding the movie is not supported'
    );
  });

  it('rejects chapters for a fragmented file', async () => {
    const input = await sample('fragmented-sidx.m4a');
    await expect(updateBuffer(input, { chapters: [{ title: 'One', start: 0 }] })).rejects.toBeInstanceOf(
      UnsupportedFeatureError
    );
    // Nothing to remove
    expect((await parseBuffer(await updateBuffer(input, { title: 'Kept', chapters: null }))).common.title).toBe('Kept');
    // The samples of a chapter track would remain in the fragments
    const tracked = Buffer.concat([await sample('chapters-leading.m4b'), atom('moof', new Uint8Array())]);
    await expect(updateBuffer(tracked, { chapters: null })).rejects.toThrow(
      'Chapter removal is not supported for fragmented MP4'
    );
  });

  it('rejects malformed fragment structures', async () => {
    const input = await sample('fragmented-base-data-offset.m4a');
    const patch = { title: 'No', picture };
    const shortHeader = replaceBody(input, 'tfhd', body => body.writeUInt32BE(1, 0));
    // A header claiming a base data offset, cut off before it
    const position = shortHeader.indexOf(Buffer.from('tfhd')) - 4;
    const size = shortHeader.readUInt32BE(position);
    const cut = (keep: number) => {
      const output = Buffer.from(shortHeader);
      output.writeUInt32BE(keep, position);
      output.write('free', position + keep + 4, 'latin1');
      output.writeUInt32BE(size - keep, position + keep);
      return output;
    };
    await expect(updateBuffer(cut(8 + 12), patch)).rejects.toThrow('Invalid MP4 track fragment header');
    const truncated = Buffer.from(input);
    truncated.writeUInt32BE(8 + 4, position);
    truncated.writeUInt32BE(size - 12, position + 12);
    truncated.write('free', position + 16, 'latin1');
    await expect(updateBuffer(truncated, patch)).rejects.toThrow('Invalid MP4 track fragment header');
    await expect(
      updateBuffer(
        replaceBody(input, 'tfhd', body => body.writeBigUInt64BE(0xffffffffffffffffn, 8)),
        patch
      )
    ).rejects.toThrow('MP4 offset exceeds safe range');
    const run = input.indexOf(Buffer.from('trun')) - 4;
    for (const keep of [8 + 4, 8 + 8]) {
      const shortRun = Buffer.from(input);
      shortRun.writeUInt32BE(1, run + 8);
      shortRun.writeUInt32BE(keep, run);
      shortRun.writeUInt32BE(input.readUInt32BE(run) - keep, run + keep);
      shortRun.write('free', run + keep + 4, 'latin1');
      await expect(updateBuffer(shortRun, patch)).rejects.toThrow('Invalid MP4 track fragment run');
    }
    await expect(
      updateBuffer(
        replaceBody(input, 'tfra', body => body.writeUInt8(2, 0)),
        patch
      )
    ).rejects.toThrow('Unsupported MP4 track fragment random access version');
    await expect(
      updateBuffer(
        replaceBody(input, 'tfra', body => body.writeUInt32BE(1000, 12)),
        patch
      )
    ).rejects.toThrow('Truncated MP4 track fragment random access table');
    await expect(
      updateBuffer(
        replaceBody(input, 'tfra', body => body.writeBigUInt64BE(0xffffffffffffffffn, 16 + 8)),
        patch
      )
    ).rejects.toThrow('MP4 offset exceeds safe range');
    const index = input.indexOf(Buffer.from('tfra')) - 4;
    const shortIndex = Buffer.from(input);
    shortIndex.writeUInt32BE(8 + 8, index);
    shortIndex.writeUInt32BE(input.readUInt32BE(index) - 16, index + 16);
    shortIndex.write('free', index + 20, 'latin1');
    await expect(updateBuffer(shortIndex, patch)).rejects.toThrow('Invalid MP4 track fragment random access table');
  });

  it('rejects a movie fragment exceeding the size limit without reading it', async () => {
    const source = {
      tokenizer: undefined as never,
      size: 0x10000000,
      read: async () => {
        throw new Error('Unexpected read');
      },
      close: async () => {
        /* Nothing to close */
      }
    };
    await expect(
      relocateFragments(source, [{ type: 'moof', start: 0, end: 0x10000000, header: 8 }], 0, 8)
    ).rejects.toThrow('MP4 moof exceeds 64 MiB');
  });
});
