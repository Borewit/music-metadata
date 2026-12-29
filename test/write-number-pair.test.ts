import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type ICommonTagsResult, parseBuffer, updateBuffer } from '../lib/index.js';
import { samplePath } from './helpers/util.js';

const formats = [
  ['ID3v2.4', 'mp3/notags.mp3', { track: 'TRCK', disc: 'TPOS', movement: 'MVIN' }],
  ['Vorbis comments', 'flac/date-precedence-year.flac', { track: 'TRACKNUMBER', disc: 'DISCNUMBER' }]
] as const;

describe.each(formats)('Partial edit of a number and total in one %s field', (_format, sample, ids) => {
  const fields = Object.entries(ids);

  /** The numbers and totals of a file which holds them as the given text, before and after an edit */
  const edit = async (text: string, change: { no?: number | null; of?: number | null }) => {
    const names = fields.map(([name]) => name);
    const native = Object.fromEntries(fields.map(([, id]) => [id, text]));
    const source = await updateBuffer(await readFile(path.join(samplePath, sample)), { native });
    const patch = Object.fromEntries(
      names.flatMap(name => [
        ...(change.no === undefined ? [] : [[`${name}Number`, change.no]]),
        ...(change.of === undefined ? [] : [[`${name}Total`, change.of]])
      ])
    );
    const pairs = ({ common }: { common: ICommonTagsResult }) =>
      names.map(name => [
        name,
        common[`${name}Number` as 'trackNumber'] ?? null,
        common[`${name}Total` as 'trackTotal'] ?? null
      ]);
    return {
      before: pairs(await parseBuffer(source)),
      after: pairs(await parseBuffer(await updateBuffer(source, patch)))
    };
  };
  const expected = (no: number | null, of: number | null) => fields.map(([name]) => [name, no, of]);

  describe.each(['1/10', '1of10', '1 of 10', '01 OF 10'])('stored as %j', text => {
    it.each([
      ['changes the total', { of: 99 }, 1, 99],
      ['removes the total', { of: null }, 1, null],
      ['changes the number', { no: 7 }, 7, 10],
      ['removes the number', { no: null }, null, 10]
    ])('%s', async (_name, change, no, of) => {
      expect(await edit(text, change)).toEqual({ before: expected(1, 10), after: expected(no, of) });
    });
  });

  it('removes both totals of a mixed form', async () => {
    expect(await edit('1of10/99', { of: null })).toEqual({ before: expected(1, 99), after: expected(1, null) });
  });

  it.each(['1/0', '1of0'])('adds no total when the number of %j changes', async text => {
    expect(await edit(text, { no: 7 })).toEqual({ before: expected(1, null), after: expected(7, null) });
  });

  it('keeps the text of the number when the total changes', async () => {
    const [[, id]] = fields;
    const input = await readFile(path.join(samplePath, sample));
    const output = await updateBuffer(await updateBuffer(input, { native: { [id]: '01of10' } }), { trackTotal: 99 });
    const { native } = await parseBuffer(output);
    const track = Object.values(native)
      .flat()
      .find(tag => tag.id === id);
    expect(track?.value).toMatch(/^01(\/99)?$/);
  });
});
