import { readFile } from 'node:fs/promises';
import { fromBuffer, fromWebStream } from 'strtok3';
import { InvalidPatchError, planUpdate, type UpdatePlan, updateBuffer } from '../lib/index.js';
import { planChunks } from '../lib/write/core/plan.js';
import { TokenizerSource } from '../lib/write/core/source.shared.js';
import { sampleFile } from './helpers/util.js';

/** Save as an application does, which copies the ranges itself */
function save(plan: UpdatePlan, original: Uint8Array): Buffer {
  if (plan.action === 'none') {
    return Buffer.from(original);
  }
  const saved = Buffer.alloc(plan.size);
  if (plan.action === 'patch') {
    saved.set(original.subarray(0, plan.size));
  }
  let end = 0;
  let copied = 0;
  for (const part of plan.parts) {
    expect(part.position).toBe(end);
    if ('data' in part) {
      saved.set(part.data, part.position);
      end += part.data.length;
    } else {
      expect(part.offset).toBeGreaterThanOrEqual(copied);
      copied = part.offset + part.length;
      if (plan.action === 'rewrite') {
        saved.set(original.subarray(part.offset, copied), part.position);
      }
      end += part.length;
    }
  }
  expect(end).toBe(plan.size);
  return saved;
}

const samples = [
  'aac/adts-mpeg4-2.aac',
  'asf/compilation-bool.wma',
  'flac/date-precedence-alias.flac',
  'mp3/id3v2.4-PeakLevel.mp3',
  'mp4/aac-faststart.m4a',
  'ogg/generated-vorbis.ogg',
  'picard/home.ape',
  'wav/gsm610.wav'
];

describe('planUpdate', () => {
  it.each(samples)('describes the file which updateBuffer writes: %s', async name => {
    let original = new Uint8Array(await readFile(sampleFile(name)));
    for (const title of ['Plan', 'A longer title of the plan', 'Plan', null]) {
      const plan = await planUpdate(fromBuffer(original), { title });
      const expected = Buffer.from(await updateBuffer(original, { title }));
      expect(save(plan, original).equals(expected)).toBe(true);
      expect(plan.action === 'none').toBe(expected.equals(original));
      original = new Uint8Array(expected);
    }
  });

  it.each(samples)('has nothing to do when the tags do not change: %s', async name => {
    const updated = await updateBuffer(await readFile(sampleFile(name)), { title: 'Same' });
    const plan = await planUpdate(fromBuffer(updated), { title: 'Same' });
    expect(plan.action).toBe('none');
    expect(plan.parts).toEqual([{ position: 0, offset: 0, length: updated.length }]);
  });

  it('writes only the tag when the audio stays in place', async () => {
    const mp3 = await readFile(sampleFile('mp3/id3v2.4-PeakLevel.mp3'));
    const original = await updateBuffer(mp3, { title: 'One' }, { padding: 100 });
    const patch = { title: 'Two' };
    const plan = await planUpdate(fromBuffer(original), patch, { padding: 100 });
    expect(plan).toMatchObject({ action: 'patch', format: 'mp3', paddingBytes: 100, size: original.length });
    expect(save(plan, original).equals(Buffer.from(await updateBuffer(original, patch, { padding: 100 })))).toBe(true);
  });

  it('leaves the tokenizer open, at the same position', async () => {
    const tokenizer = fromBuffer(await readFile(sampleFile('mp4/aac-faststart.m4a')));
    const close = vi.spyOn(tokenizer, 'close');
    tokenizer.setPosition(7);
    await planUpdate(tokenizer, { title: 'Position' });
    await expect(planUpdate(tokenizer, { title: 'Position' }, { replaceId3: true, padding: -1 })).rejects.toThrow();
    expect(tokenizer.position).toBe(7);
    expect(close).not.toHaveBeenCalled();
  });

  it('rejects an invalid patch, a stream and an unknown size', async () => {
    const bytes = await readFile(sampleFile('mp3/id3v2.4-PeakLevel.mp3'));
    await expect(planUpdate(fromBuffer(bytes), { titel: 'x' } as never)).rejects.toThrow(InvalidPatchError);
    const stream = fromWebStream(new Blob([bytes]).stream());
    await expect(planUpdate(stream as never, { title: 'x' })).rejects.toThrow('random access');
    const unknownSize = fromBuffer(bytes);
    Object.assign(unknownSize, { fileInfo: {} });
    await expect(planUpdate(unknownSize, { title: 'x' })).rejects.toThrow('size of the file');
  });
});

describe('planChunks', () => {
  const original = Uint8Array.from({ length: 20 }, (_, index) => index);
  const source = new TokenizerSource(fromBuffer(original));
  const range = (offset: number, length: number) => ({ source, offset, length });

  it('shortens the file when only the end is removed', async () => {
    expect(await planChunks(source, [range(0, 12)])).toEqual({
      action: 'patch',
      size: 12,
      parts: [{ position: 0, offset: 0, length: 12 }]
    });
  });

  it('joins ranges, and leaves out empty chunks', async () => {
    expect(await planChunks(source, [new Uint8Array(0), range(0, 5), range(5, 15), range(20, 0)])).toEqual({
      action: 'none',
      size: 20,
      parts: [{ position: 0, offset: 0, length: 20 }]
    });
  });

  it.each([0, 9_999, 50_000, 99_999])('finds a change at byte %i of a large chunk', async index => {
    const large = Uint8Array.from({ length: 100_000 }, (_, position) => position % 251);
    const changed = large.slice();
    const largeSource = new TokenizerSource(fromBuffer(large));
    expect((await planChunks(largeSource, [changed])).action).toBe('none');
    changed[index] ^= 1;
    expect((await planChunks(largeSource, [changed])).action).toBe('patch');
  });

  it('compares every byte before it leaves the file alone', async () => {
    const large = new Uint8Array(100_000);
    const largeSource = new TokenizerSource(fromBuffer(large));
    const read = vi.spyOn(largeSource, 'read');
    expect((await planChunks(largeSource, [large.slice()])).action).toBe('none');
    let compared = 0;
    for (const [offset, length] of read.mock.calls.sort(([a], [b]) => a - b)) {
      expect(offset).toBe(compared);
      compared += length;
    }
    expect(compared).toBe(large.length);
  });

  it('does not read a large picture again to find a change behind it', async () => {
    const large = new Uint8Array(1_000_000);
    const largeSource = new TokenizerSource(fromBuffer(large));
    const read = vi.spyOn(largeSource, 'read');
    const changed = large.slice();
    changed[changed.length - 6000] = 1;
    expect((await planChunks(largeSource, [changed])).action).toBe('patch');
    expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(50_000);
  });

  it('recognises bytes which are already in the original', async () => {
    const { action, parts } = await planChunks(source, [original.slice(0, 4), Uint8Array.of(99), range(5, 15)]);
    expect(action).toBe('patch');
    expect(parts).toEqual([
      { position: 0, offset: 0, length: 4 },
      { position: 4, data: Uint8Array.of(99) },
      { position: 5, offset: 5, length: 15 }
    ]);
  });

  it('keeps the ranges in the order of the original when one of them moves', async () => {
    // The last byte equals the original, of which it is the last one as well
    const { action, parts } = await planChunks(source, [
      range(0, 4),
      range(8, 12),
      new Uint8Array(3),
      Uint8Array.of(19)
    ]);
    expect(action).toBe('rewrite');
    expect(parts.map(part => ('data' in part ? 'data' : part.offset))).toEqual([0, 8, 'data', 'data']);
  });

  it('rewrites when a range moves', async () => {
    expect((await planChunks(source, [Uint8Array.of(1), range(0, 20)])).action).toBe('rewrite');
    expect((await planChunks(source, [Uint8Array.of(1), range(2, 18), Uint8Array.of(1)])).action).toBe('rewrite');
  });
});
