import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type ICommonTagsResult, parseBuffer, type TagPatch, updateBuffer } from '../lib/index.js';
import { fields } from './helpers/picard.js';
import { samplePath } from './helpers/util.js';

describe('Writing common metadata from Picard fixtures', () => {
  for (const filename of [
    'home.mp3',
    'home_id3v2.3.mp3',
    'home_id3v2.4.mp3',
    'home.wav',
    'home.flac',
    'home.ogg',
    'home.opus',
    'home.ape',
    'home.wv',
    'home.mpc',
    'home.m4a',
    'home.alac.m4a',
    'home.wma',
    'home_ape.aac'
  ]) {
    it(`reproduces all Picard common values for ${filename}`, async () => {
      const input = await readFile(path.join(samplePath, 'picard', filename));
      const { common: expected } = await parseBuffer(input);
      const patch: TagPatch = { ...expected };

      // Change every stored value first: simply writing identical tags could
      // pass even if a writer ignored the patch and retained the old tags.
      const replacement = Object.fromEntries(
        Object.entries(patch).map(([key, value]) => [
          key,
          Array.isArray(value)
            ? ['Regression replacement']
            : typeof value === 'object'
              ? { no: 99, of: 99 }
              : typeof value === 'number'
                ? 2001
                : key.toLowerCase().includes('date')
                  ? '2001-02-03'
                  : 'Regression replacement'
        ])
      );
      // Picard uses APEv2 for raw AAC; our AAC writer writes ID3v2.4. Transfer
      // to a clean AAC fixture so Picard's APEv2 tail cannot mask the result.
      const target = filename.endsWith('.aac') ? await readFile(path.join(samplePath, 'aac/adts-mpeg4.aac')) : input;
      const options = filename.endsWith('.mp3') ? { replaceId3: true } : {};
      const changed = await updateBuffer(target, replacement, options);
      const changedCommon = (await parseBuffer(changed)).common;
      for (const field of Object.keys(patch) as (keyof ICommonTagsResult)[]) {
        // year is derived from date and can also be supplied by a retained
        // secondary RIFF header. Check the stored date and final year instead.
        if (field !== 'year') {
          expect(changedCommon[field], `actually writes ${field}`).not.toStrictEqual(expected[field]);
        }
      }
      const rewritten = await updateBuffer(changed, patch, options);
      expect((await parseBuffer(rewritten)).common).toStrictEqual(expected);
    });
  }
});

// Feed Picard's storage representations into the parser/collector; assert only
// public common output, not native output or the mapper implementation tables.
describe('Additional Picard metadata through common', () => {
  for (const [column, filename] of [
    [0, 'home.mp3'],
    [0, 'home.wav'],
    [1, 'home.flac'],
    [1, 'home.ogg'],
    [1, 'home.opus'],
    [2, 'home.ape'],
    [2, 'home.wv'],
    [2, 'home.mpc'],
    [3, 'home.m4a'],
    [3, 'home.alac.m4a'],
    [4, 'home.wma']
  ] as const) {
    describe(filename, () => {
      let common: ICommonTagsResult;
      let picardTagged: Uint8Array;
      beforeAll(async () => {
        const input = await readFile(path.join(samplePath, 'picard', filename));
        const tags = Object.fromEntries(
          fields.filter(field => field.tags[column]).map(field => [field.tags[column], field.value])
        );
        // Edit an in-memory copy only; never modify the Picard sample files.
        picardTagged = await updateBuffer(input, { native: tags });
        common = (await parseBuffer(picardTagged)).common;
      });
      for (const field of fields.filter(field => field.tags[column])) {
        it(`exposes ${field.common}`, () => {
          expect(common[field.common]).toStrictEqual(field.expected);
        });
      }
      it('writes the common values back with the same result as Picard', async () => {
        const supported = fields.filter(field => field.tags[column]);
        const cleared = await updateBuffer(
          picardTagged,
          Object.fromEntries(supported.map(field => [field.common, null]))
        );
        const empty = (await parseBuffer(cleared)).common;
        for (const field of supported) {
          expect(empty[field.common], `clear ${field.common}`).toBeUndefined();
        }
        const patch = Object.fromEntries(supported.map(field => [field.common, common[field.common]]));
        const rewritten = (await parseBuffer(await updateBuffer(cleared, patch))).common;
        expect(rewritten).toStrictEqual(common);
      });
    });
  }

  it('reads and edits a standalone numeric Picard movement as an index, not a name', async () => {
    const input = await readFile(path.join(samplePath, 'picard/home.flac'));
    const tagged = await updateBuffer(input, { native: { MOVEMENT: '2' } });
    const before = (await parseBuffer(tagged)).common;
    expect(before.movement).toBeUndefined();
    expect(before.movementNumber).toBe(2);
    expect(before.movementTotal).toBe(undefined);
    const after = (await parseBuffer(await updateBuffer(tagged, { movementNumber: 3 }))).common;
    expect(after.movement).toBeUndefined();
    expect(after.movementNumber).toBe(3);
    expect(after.movementTotal).toBe(undefined);
  });

  for (const filename of ['home.flac', 'home.ogg', 'home.opus']) {
    for (const numberFirst of [false, true]) {
      for (const total of [undefined, '8']) {
        it(`preserves the canonical movement index on name edits in ${filename}, number first: ${numberFirst}, total: ${total}`, async () => {
          const input = await readFile(path.join(samplePath, 'picard', filename));
          const entries = [
            ['MOVEMENTNAME', 'Allegro'],
            ['MOVEMENT', '2/4'],
            ['MOVEMENTNUMBER', '3/6']
          ];
          const native = Object.fromEntries(numberFirst ? entries.reverse() : entries);
          if (total !== undefined) {
            native.MOVEMENTTOTAL = total;
          }
          const tagged = await updateBuffer(input, { native });
          const before = (await parseBuffer(tagged)).common;
          expect(before.movementNumber).toBe(2);
          expect(before.movementTotal).toBe(total === undefined ? 4 : 8);
          const edited = await updateBuffer(tagged, { movement: 'Andante' });
          const { common } = await parseBuffer(edited);
          expect(common.movement).toBe('Andante');
          expect(common.movementNumber).toBe(before.movementNumber);
          expect(common.movementTotal).toBe(before.movementTotal);
        });
      }
    }

    for (const name of [undefined, 'Allegro']) {
      for (const legacy of [undefined, '3/6']) {
        for (const values of [
          ['2/4', 'Legacy title'],
          ['Legacy title', '2/4'],
          ['1/5', 'Legacy title', '2/4']
        ]) {
          it(`preserves repeated movement selection in ${filename}: ${name}, ${legacy}, ${values}`, async () => {
            const input = await readFile(path.join(samplePath, 'picard', filename));
            const tagged = await updateBuffer(input, {
              native: { MOVEMENT: values, MOVEMENTNAME: name ?? null, MOVEMENTNUMBER: legacy ?? null }
            });
            const index = name === undefined && legacy !== undefined ? { no: 3, of: 6 } : { no: 2, of: 4 };
            const before = (await parseBuffer(tagged)).common;
            expect(before.movement).toBe(name ?? 'Legacy title');
            expect(before.movementNumber).toBe(index.no);
            expect(before.movementTotal).toBe(index.of);
            const renamed = (await parseBuffer(await updateBuffer(tagged, { movement: 'Andante' }))).common;
            expect(renamed.movement).toBe('Andante');
            expect(renamed.movementNumber).toBe(index.no);
            expect(renamed.movementTotal).toBe(index.of);
            const changedTotal = (await parseBuffer(await updateBuffer(tagged, { movementTotal: 8 }))).common;
            expect(changedTotal.movement).toBe(before.movement);
            expect(changedTotal.movementNumber).toBe(index.no);
            expect(changedTotal.movementTotal).toBe(8);
          });
        }
      }
    }

    it(`keeps the album display credit separate from its artist list in ${filename}`, async () => {
      const input = await readFile(path.join(samplePath, 'picard', filename));
      const tagged = await updateBuffer(input, {
        albumArtist: 'First & Second',
        albumArtists: ['First', 'Second']
      });
      const before = (await parseBuffer(tagged)).common;
      expect(before.albumArtist).toBe('First & Second');
      expect(before.albumArtists).toStrictEqual(['First', 'Second']);
      const cleared = (
        await parseBuffer(
          await updateBuffer(tagged, {
            albumArtist: 'New display',
            albumArtists: null
          })
        )
      ).common;
      expect(cleared.albumArtist).toBe('New display');
      // A display credit does not imply a list of individual artists.
      expect(cleared.albumArtists).toBeUndefined();
      const pluralOnly = (
        await parseBuffer(
          await updateBuffer(tagged, {
            albumArtists: ['Third', 'Fourth']
          })
        )
      ).common;
      expect(pluralOnly.albumArtist).toBe('First & Second');
      expect(pluralOnly.albumArtists).toStrictEqual(['Third', 'Fourth']);
    });

    it(`preserves numeric legacy movement names on index edits in ${filename}`, async () => {
      const input = await readFile(path.join(samplePath, 'picard', filename));
      const tagged = await updateBuffer(input, { native: { MOVEMENT: '1984', MOVEMENTNUMBER: '2/4' } });
      const edited = await updateBuffer(tagged, { movementNumber: 3 });
      const { common } = await parseBuffer(edited);
      expect(common.movement).toBe('1984');
      expect(common.movementNumber).toBe(3);
      expect(common.movementTotal).toBe(4);
    });
  }

  for (const comment of [null, [{ text: 'Replacement' }]]) {
    it(`preserves CDDB metadata when ${comment === null ? 'clearing' : 'replacing'} ordinary comments`, async () => {
      const input = await readFile(path.join(samplePath, 'picard/home.mp3'));
      const cddb = { descriptor: 'iTunes_CDDB_1', language: 'eng', text: 'CDDB data' };
      const tagged = await updateBuffer(input, { native: { COMM: [cddb, { text: 'Old comment' }] } });
      const { common } = await parseBuffer(await updateBuffer(tagged, { comments: comment }));
      expect(common.itunesCddb1).toBe('CDDB data');
      expect(common.comments).toEqual(expect.arrayContaining([cddb]));
      expect(common.comments?.some(value => value.text === 'Old comment')).toBe(false);
      expect(
        common.comments?.some(value => value.text === 'Replacement'),
        'replacement comment'
      ).toBe(comment !== null);
      expect(common.comments?.length).toBe(comment === null ? 1 : 2);
    });
  }

  it('reads Picard CDDB comments and keeps ordinary comments', async () => {
    const input = await readFile(path.join(samplePath, 'picard/home.mp3'));
    const output = await updateBuffer(input, {
      native: {
        COMM: [
          { descriptor: 'iTunes_CDDB_1', language: 'eng', text: 'CDDB data' },
          { descriptor: '', language: 'eng', text: 'A comment' }
        ]
      }
    });
    const { common } = await parseBuffer(output);
    expect(common.itunesCddb1).toBe('CDDB data');
    expect(common.comments).toEqual(expect.arrayContaining([{ descriptor: '', language: 'eng', text: 'A comment' }]));
    const rewritten = await updateBuffer(output, { itunesCddb1: common.itunesCddb1, comments: common.comments });
    expect((await parseBuffer(rewritten)).common).toStrictEqual(common);
  });

  it('exposes ASF synchronized lyric text through common lyrics', async () => {
    const input = await readFile(path.join(samplePath, 'picard/home.wma'));
    const output = await updateBuffer(input, {
      native: { 'WM/Lyrics_Synchronised': '[00:01.25]First line\n[00:02.00]Second line' }
    });
    const { common } = await parseBuffer(output);
    expect(common.lyrics[0].syncText).toStrictEqual([
      { timestamp: 1250, text: 'First line' },
      { timestamp: 2000, text: 'Second line' }
    ]);
  });

  for (const filename of ['home.flac', 'home.ogg', 'home.opus', 'home.ape', 'home.wv', 'home.mpc']) {
    it(`edits and clears Picard movements via common in ${filename}`, async () => {
      const input = await readFile(path.join(samplePath, 'picard', filename));
      const tagged = await updateBuffer(input, {
        native: { MOVEMENTNAME: 'Allegro', MOVEMENT: '2', MOVEMENTTOTAL: '4' }
      });
      const edited = await updateBuffer(tagged, { movement: 'Andante', movementNumber: 3 });
      const common = (await parseBuffer(edited)).common;
      expect(common.movement).toBe('Andante');
      expect(common.movementNumber).toBe(3);
      expect(common.movementTotal).toBe(4);
      const cleared = (
        await parseBuffer(await updateBuffer(edited, { movement: null, movementNumber: null, movementTotal: null }))
      ).common;
      expect(cleared.movement).toBeUndefined();
      expect(cleared.movementNumber).toBe(undefined);
      expect(cleared.movementTotal).toBe(undefined);
    });
  }

  it('edits and clears CDDB comments via common without losing ordinary comments', async () => {
    const input = await readFile(path.join(samplePath, 'picard/home.mp3'));
    const ordinary = { descriptor: '', language: 'eng', text: 'Keep me' };
    const tagged = await updateBuffer(input, {
      native: { COMM: [{ descriptor: 'iTunes_CDDB_1', language: 'eng', text: 'Old CDDB' }, ordinary] }
    });
    const edited = await updateBuffer(tagged, { itunesCddb1: 'New CDDB' });
    expect((await parseBuffer(edited)).common.itunesCddb1).toBe('New CDDB');
    const cleared = (await parseBuffer(await updateBuffer(edited, { itunesCddb1: null }))).common;
    expect(cleared.itunesCddb1).toBeUndefined();
    expect(cleared.comments).toStrictEqual([ordinary]);
  });
});
