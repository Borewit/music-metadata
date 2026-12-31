import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseBuffer } from '../lib/core.js';
import { UnsupportedFeatureError, updateBuffer } from '../lib/index.js';
import { buildShadowedApeUpdate } from '../lib/write/apev2/apev2.js';
import type { ByteSource } from '../lib/write/core/source.shared.js';
import { syncSafe } from '../lib/write/id3v2/frames.js';
import { samplePath } from './helpers/util.js';

/** A trailing APEv2 tag takes precedence over the ID3v2 tag when an MPEG or ADTS AAC file is read. */
describe('ID3v2 writing to a file with a trailing APEv2 tag', () => {
  let aac: Buffer;
  let mp3: Buffer;
  beforeAll(async () => {
    // APEv2 only, with Title, Track 5/14 and many other items
    aac = await readFile(path.join(samplePath, 'picard/home_ape.aac'));
    // ID3v2.4 with a title, and ReplayGain in APEv2
    mp3 = await readFile(path.join(samplePath, 'mp3/replaygain-ape-valid.mp3'));
  });

  const apeItems = async (data: Uint8Array) =>
    ((await parseBuffer(data, undefined, { includePostHeaders: true })).native.APEv2 ?? []).map(({ id, value }) => [
      id,
      value
    ]);

  /** Offset of the last APEv2 preamble: the footer of the tag. */
  const footerOffset = (data: Uint8Array) =>
    Buffer.from(data.buffer, data.byteOffset, data.length).lastIndexOf('APETAGEX');

  it('applies an edit of a field which the APEv2 tag holds', async () => {
    const before = await apeItems(aac);
    const updated = await updateBuffer(aac, { title: 'New title', trackNumber: 7 });
    const { common, native } = await parseBuffer(updated, undefined, { includePostHeaders: true });

    expect(common.title).toBe('New title');
    expect(common.trackNumber).toBe(7);
    // The total of the removed APEv2 item is carried over
    expect(common.trackTotal).toBe(14);
    expect(native['ID3v2.4'].map(tag => tag.id)).toEqual(['TIT2', 'TRCK']);
    // Only the items of the edited fields are removed
    expect(await apeItems(updated)).toEqual(before.filter(([id]) => id !== 'Title' && id !== 'Track'));
    expect(common.album).toBe((await parseBuffer(aac, undefined, { includePostHeaders: true })).common.album);
  });

  it('applies the removal of a field which the APEv2 tag holds', async () => {
    const { common } = await parseBuffer(await updateBuffer(aac, { title: null, album: null }), undefined, {
      includePostHeaders: true
    });
    expect(common.title).toBeUndefined();
    expect(common.album).toBeUndefined();
    expect(common.artist).toBe((await parseBuffer(aac, undefined, { includePostHeaders: true })).common.artist);
  });

  it.each([
    [{ trackTotal: 20 }, 5, 20],
    [{ track: { no: 7, of: 9 } }, 7, 9],
    [{ trackNumber: null }, undefined, 14],
    [{ track: null }, undefined, undefined]
  ])('merges the number pair %j with the one of the APEv2 item', async (patch, number, total) => {
    const { common } = await parseBuffer(await updateBuffer(aac, patch), undefined, { includePostHeaders: true });
    expect(common.trackNumber).toBe(number);
    expect(common.trackTotal).toBe(total);
    expect(common.discNumber).toBe(1);
  });

  /** The audio of the AAC sample followed by an APEv2 tag of the given items. */
  const withItems = (items: [key: string, value: string | Uint8Array][]) => {
    const body = Buffer.concat(
      items.map(([key, value]) => {
        const data = Buffer.from(value);
        const header = Buffer.alloc(8);
        header.writeUInt32LE(data.length, 0);
        header.writeUInt32LE(typeof value === 'string' ? 0 : 2, 4);
        return Buffer.concat([header, Buffer.from(`${key}\0`), data]);
      })
    );
    const envelope = (flags: number) => {
      const bytes = Buffer.alloc(32);
      bytes.write('APETAGEX');
      bytes.writeUInt32LE(2000, 8);
      bytes.writeUInt32LE(body.length + 32, 12);
      bytes.writeUInt32LE(items.length, 16);
      bytes.writeUInt32LE(flags, 20);
      return bytes;
    };
    return Buffer.concat([aac.subarray(0, aac.indexOf('APETAGEX')), envelope(0xa0000000), body, envelope(0x80000000)]);
  };

  it.each<[string, [string, string | Uint8Array][], Record<string, unknown>, (number | undefined)[]]>([
    [
      'a number which follows a total-only alias',
      [
        ['Disc', '5/14'],
        ['DISCNUMBER', '/15']
      ],
      { discTotal: 20 },
      [5, 20]
    ],
    ['the values of a multi-value item', [['Track', '5/14\x006/20']], { trackTotal: 9 }, [6, 9]],
    ['the total of a multi-value item', [['Track', '5/14\x006/20']], { trackNumber: 3 }, [3, 14]],
    [
      'a text total next to a binary number',
      [
        ['MOVEMENT', Uint8Array.of(1, 2)],
        ['MOVEMENTTOTAL', '8']
      ],
      { movementNumber: 2 },
      [2, 8]
    ],
    ['no number when the item holds only a total', [['Track', '/14']], { trackTotal: 20 }, [undefined, 20]],
    ['no total when the item holds only a number', [['Track', '5']], { trackNumber: 3 }, [3, undefined]],
    [
      'no total when the total item is not a number',
      [
        ['MOVEMENT', '2'],
        ['MOVEMENTTOTAL', 'many']
      ],
      { movementNumber: 3 },
      [3, undefined]
    ]
  ])('keeps %s', async (_name, items, patch, [number, total]) => {
    const input = withItems(items);
    const { common } = await parseBuffer(await updateBuffer(input, patch), undefined, { includePostHeaders: true });
    const [field] = Object.keys(patch);
    if (field.startsWith('movement')) {
      expect(common.movementNumber).toBe(number);
      expect(common.movementTotal).toBe(total);
    } else {
      const name = field.startsWith('disc') ? 'disc' : 'track';
      expect(common[`${name}Number`]).toBe(number);
      expect(common[`${name}Total`]).toBe(total);
    }
  });

  it('removes the rating items of the APEv2 tag when the rating is written to the ID3 tag', async () => {
    const input = withItems([
      ['Title', 'Kept'],
      ['RATING', '40'],
      ['RATING:a@example.com', '0.2']
    ]);
    expect((await parseBuffer(input, undefined, { includePostHeaders: true })).common.rating).toHaveLength(2);
    const updated = await updateBuffer(input, { rating: [{ source: 'b@example.com', rating: 1 }] });
    expect(await apeItems(updated)).toEqual([['Title', 'Kept']]);
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.rating).toEqual([
      { source: 'b@example.com', rating: 1 }
    ]);
  });

  it('rejects a number item of too many values', async () => {
    const input = withItems([['Track', '1\0'.repeat(1000)]]);
    await expect(updateBuffer(input, { trackNumber: 3 })).rejects.toThrow(UnsupportedFeatureError);
    expect(
      (
        await parseBuffer(await updateBuffer(input, { track: { no: 3, of: 4 } }), undefined, {
          includePostHeaders: true
        })
      ).common.trackNumber
    ).toBe(3);
  });

  it('writes fields which the APEv2 tag does not hold, next to one which it does', async () => {
    const input = withItems([['Title', 'Old title']]);
    // A half number pair without an APEv2 item to complete it from, and a field which APEv2 has no item for
    const updated = await updateBuffer(input, { title: 'New title', discTotal: 3, notes: 'A note' });
    const { common } = await parseBuffer(updated, undefined, { includePostHeaders: true });
    expect(common).toMatchObject({ title: 'New title', discTotal: 3, notes: ['A note'] });
    expect(await apeItems(updated)).toEqual([]);
  });

  it('passes on a failure to read the source', async () => {
    const source = { size: 1000, read: () => Promise.reject(new Error('read failed')) } as unknown as ByteSource;
    await expect(buildShadowedApeUpdate(source, { title: 'New title' })).rejects.toThrow('read failed');
  });

  it('leaves the APEv2 tag as it is when it does not hold the edited field', async () => {
    const updated = await updateBuffer(mp3, { title: 'New title' });
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');
    expect(Buffer.from(updated).subarray(-200)).toEqual(mp3.subarray(-200));
    expect(await apeItems(updated)).toEqual(await apeItems(mp3));
  });

  it('removes the APEv2 tag when no item is left', async () => {
    const updated = await updateBuffer(mp3, {
      replayGainTrackGain: { dB: -1, ratio: 10 ** -0.1 },
      replayGainTrackPeak: null,
      replayGainAlbumGain: null,
      replayGainAlbumPeak: null
    });
    const { common, format } = await parseBuffer(updated, undefined, { includePostHeaders: true });
    expect(format.tagTypes).toEqual(['ID3v2.4']);
    expect(common.replayGainTrackGain?.dB).toBe(-1);
    expect(common.replayGainAlbumGain).toBeUndefined();
    expect(footerOffset(updated)).toBe(-1);
  });

  it('preserves a trailing ID3v1 tag, and removes it together with a legacy tag', async () => {
    const id3v1 = Buffer.alloc(128);
    id3v1.write('TAGLegacy title');
    const input = Buffer.concat([aac, id3v1]);

    const updated = await updateBuffer(input, { title: 'New title' });
    expect(Buffer.from(updated).subarray(-128)).toEqual(id3v1);
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');

    const replaced = await updateBuffer(input, { title: 'New title' }, { replaceId3: true });
    const { common, format } = await parseBuffer(replaced, undefined, { includePostHeaders: true });
    expect(common.title).toBe('New title');
    expect(format.tagTypes).toEqual(['ID3v2.4', 'APEv2']);
  });

  it('keeps a tag of 131 bytes, which ends like an ID3v1 tag, when the ID3 tag is replaced', async () => {
    // A header, one item of 67 bytes and a footer: the last 128 bytes start with the 'TAG' of 'APETAGEX'
    const key = Buffer.from('Encoder\0');
    const item = Buffer.concat([Buffer.alloc(8), key, Buffer.alloc(67 - 8 - key.length, 'x')]);
    item.writeUInt32LE(67 - 8 - key.length);
    const preamble = (flags: number) => {
      const bytes = Buffer.alloc(32);
      bytes.write('APETAGEX');
      bytes.writeUInt32LE(2000, 8);
      bytes.writeUInt32LE(item.length + 32, 12);
      bytes.writeUInt32LE(1, 16);
      bytes.writeUInt32LE(flags, 20);
      return bytes;
    };
    const tag = Buffer.concat([preamble(0xa0000000), item, preamble(0x80000000)]);
    const input = Buffer.concat([aac.subarray(0, aac.indexOf('APETAGEX')), tag]);
    expect(input.subarray(-128, -125).toString()).toBe('TAG');
    const before = await apeItems(input);
    expect(before).toHaveLength(1);

    const replaced = await updateBuffer(input, { title: 'New title' }, { replaceId3: true });

    expect(Buffer.from(replaced).subarray(-tag.length)).toEqual(tag);
    expect(await apeItems(replaced)).toEqual(before);
    expect((await parseBuffer(replaced, undefined, { includePostHeaders: true })).common.title).toBe('New title');
  });

  it('keeps the audio between the tags unchanged', async () => {
    const footer = footerOffset(aac);
    // The tag starts with a header of 32 bytes, which the size in the footer does not include
    const audio = aac.subarray(0, footer + 32 - aac.readUInt32LE(footer + 12) - 32);
    const updated = Buffer.from(await updateBuffer(aac, { title: 'New title' }));
    const id3Length = 10 + syncSafe(updated, 6);
    expect(updated.subarray(id3Length, id3Length + audio.length)).toEqual(audio);
    expect(updated.subarray(id3Length + audio.length, id3Length + audio.length + 8).toString()).toBe('APETAGEX');
  });

  it('rejects an edit of a field in a read-only APEv2 tag, and accepts other fields', async () => {
    const readOnly = Buffer.from(aac);
    const footer = footerOffset(readOnly);
    const header = footer + 32 - readOnly.readUInt32LE(footer + 12) - 32;
    for (const offset of [header, footer]) {
      readOnly.writeUInt32LE((readOnly.readUInt32LE(offset + 20) | 1) >>> 0, offset + 20);
    }
    await expect(updateBuffer(readOnly, { title: 'New title' })).rejects.toThrow(UnsupportedFeatureError);
    await expect(updateBuffer(readOnly, { track: { no: 7 } })).rejects.toThrow(UnsupportedFeatureError);
    const updated = await updateBuffer(readOnly, { bpm: 120, track: {}, disk: {}, movementIndex: {} });
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.bpm).toBe(120);
    expect(Buffer.from(updated).subarray(-readOnly.length)).toEqual(readOnly);
  });

  /** The audio of the AAC sample followed by a tag of one Title item, without a header. */
  const footerOnly = (version: number, count = 1) => {
    const item = Buffer.concat([Buffer.from([9, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('Title\0Old title')]);
    const footer = Buffer.alloc(32);
    footer.write('APETAGEX');
    footer.writeUInt32LE(version, 8);
    footer.writeUInt32LE(item.length + 32, 12);
    footer.writeUInt32LE(count, 16);
    return Buffer.concat([aac.subarray(0, aac.indexOf('APETAGEX')), item, footer]);
  };

  it('removes the items of an APEv1 tag', async () => {
    const input = footerOnly(1000);
    expect((await parseBuffer(input, undefined, { includePostHeaders: true })).common.title).toBe('Old title');
    const updated = await updateBuffer(input, { title: 'New title' });
    const { common, format } = await parseBuffer(updated, undefined, { includePostHeaders: true });
    expect(common.title).toBe('New title');
    expect(format.tagTypes).toEqual(['ID3v2.4']);
  });

  it('removes the items of a tag which counts more items than it holds', async () => {
    // The footer counts 12 items, the tag holds 11
    const input = await readFile(path.join(samplePath, 'mp3/issue-331.apev2.mp3'));
    const before = await apeItems(input);
    const updated = await updateBuffer(input, { title: 'New title' });
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');
    expect(await apeItems(updated)).toEqual(before.filter(([id]) => id !== 'TITLE'));
    expect(Buffer.from(updated).readUInt32LE(footerOffset(updated) + 16)).toBe(10);
  });

  it('removes the items of a tag which counts more items than fit in it', async () => {
    const updated = await updateBuffer(footerOnly(2000, 3), { title: 'New title' });
    const { common, format } = await parseBuffer(updated, undefined, { includePostHeaders: true });
    expect(common.title).toBe('New title');
    expect(format.tagTypes).toEqual(['ID3v2.4']);
  });

  it('removes the items of a tag next to an item with undefined flags', async () => {
    const input = await readFile(path.join(samplePath, 'mp3/issue-362.apev1.mp3'));
    const before = await apeItems(input);
    const updated = await updateBuffer(input, { title: 'New title' }, { replaceId3: true });
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');
    expect(await apeItems(updated)).toEqual(before.filter(([id]) => id !== 'Title'));
  });

  it('removes the items of a tag with reserved bytes which are set', async () => {
    const input = Buffer.from(aac);
    const header = input.indexOf('APETAGEX');
    const footer = footerOffset(input);
    expect(footer).toBeGreaterThan(header);
    input[header + 31] = 0x18;
    input[footer + 31] = 0x18;
    const before = await apeItems(input);
    expect((await parseBuffer(input, undefined, { includePostHeaders: true })).common.title).toBe('Home');

    const updated = await updateBuffer(input, { title: 'New title' });

    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');
    expect(await apeItems(updated)).toEqual(before.filter(([id]) => id !== 'Title'));
    expect(Buffer.from(updated).subarray(footerOffset(updated) + 24, footerOffset(updated) + 32)).toEqual(
      Buffer.alloc(8)
    );
  });

  it('does not take such a tag for an ID3v1 tag when an item holds TAG 128 bytes before the end', async () => {
    const input = Buffer.from(aac);
    input[footerOffset(input) + 31] = 0x18;
    // Inside the value of the release group id
    input.write('TAG', input.length - 128, 'latin1');
    const before = await apeItems(input);
    expect(before).toContainEqual(['Musicbrainz_Releasegroupid', 'afe7c5d8-f8TAG32cf-b77d-8fb8561989a7']);

    const updated = await updateBuffer(input, { title: 'New title' });

    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');
    expect(await apeItems(updated)).toEqual(before.filter(([id]) => id !== 'Title'));
  });

  it('removes the items of a tag with a header which differs from its footer', async () => {
    // As written by some taggers: the header gives its own size, and holds other bytes where zeros are expected
    const input = Buffer.from(aac);
    const header = input.indexOf('APETAGEX');
    input.writeUInt32LE(32, header + 12);
    input.fill(0xbc, header + 26, header + 32);
    const before = await apeItems(input);

    const updated = await updateBuffer(input, { title: 'New title' });

    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).common.title).toBe('New title');
    expect(await apeItems(updated)).toEqual(before.filter(([id]) => id !== 'Title'));
    const written = Buffer.from(updated);
    expect(written.subarray(written.indexOf('APETAGEX') + 12, written.indexOf('APETAGEX') + 20)).toEqual(
      written.subarray(footerOffset(updated) + 12, footerOffset(updated) + 20)
    );
  });

  it('leaves a tag as it is when its footer declares a header which is not there', async () => {
    const input = Buffer.from(aac);
    input.write('XXXXXXXX', input.indexOf('APETAGEX'), 'latin1');

    const updated = await updateBuffer(input, { title: 'New title' });

    expect(await apeItems(updated)).toEqual(await apeItems(input));
  });

  it('leaves a tag of an unknown version as it is', async () => {
    const input = footerOnly(3000);
    const updated = await updateBuffer(input, { title: 'New title' });
    expect((await parseBuffer(updated, undefined, { includePostHeaders: true })).native['ID3v2.4']).toEqual([
      { id: 'TIT2', value: 'New title' }
    ]);
    expect(Buffer.from(updated).subarray(-57)).toEqual(input.subarray(-57));
  });

  it('moves the comments with a descriptor of the APEv2 tag to the ID3v2 tag', async () => {
    // ID3v2.3 and APEv2 hold the same 13 comments, 12 with a descriptor such as Songs-DB_Tempo
    const input = await readFile(path.join(samplePath, "mp3/02-Yeahs-It's Blitz! 2.mp3"));
    const { common } = await parseBuffer(input, undefined, { includePostHeaders: true });
    expect(common.comments).toHaveLength(13);
    expect(common.comments).toContainEqual({ descriptor: 'Songs-DB_Tempo', text: 'tempo1' });
    const updated = await updateBuffer(input, { ...common, title: 'New title' }, { replaceId3: true });
    const after = await parseBuffer(updated, undefined, { includePostHeaders: true });
    expect(
      after.native['ID3v2.4']
        .filter(tag => tag.id === 'COMM')
        .map(tag => (tag.value as { descriptor: string }).descriptor)
    ).toEqual(common.comments?.map(comment => comment.descriptor ?? ''));
    expect((await apeItems(updated)).filter(([id]) => /^COMMENT/i.test(id as string))).toEqual([]);
    expect(
      after.common.comments?.map(({ descriptor, text }) => ({ descriptor: descriptor || undefined, text }))
    ).toEqual(common.comments?.map(({ descriptor, text }) => ({ descriptor, text })));
  });

  it('applies a gapless and CDDB edit when the APEv2 tag holds these iTunes comments', async () => {
    const input = withItems([
      ['COMMENT iTunPGAP', '1'],
      ['COMMENT iTunes_CDDB_1', 'old'],
      ['COMMENT Songs-DB_Tempo', 'fast']
    ]);
    expect((await parseBuffer(input, undefined, { includePostHeaders: true })).common.comments).toEqual([
      { descriptor: 'Songs-DB_Tempo', text: 'fast' }
    ]);
    const { common } = await parseBuffer(await updateBuffer(input, { gapless: false, itunesCddb1: 'new' }), undefined, {
      includePostHeaders: true
    });
    expect(common.gapless).toBe(false);
    expect(common.itunesCddb1).toBe('new');
  });
});
