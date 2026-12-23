import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBuffer, updateBuffer } from '../lib/index.js';
import { encodeFrame, makeFrames } from '../lib/write/id3v2/frames.js';
import { samplePath } from './helpers/util.js';

const samples = samplePath;
const audio = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);
const mpeg = { mimeType: 'audio/mpeg' };

/** An ID3v2 tag of the given version and frame bodies, followed by audio */
function tagged(version: number, body: Buffer): Buffer {
  const header = Buffer.from([0x49, 0x44, 0x33, version, 0, 0, 0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) {
    header[9 - i] = (body.length >> (7 * i)) & 0x7f;
  }
  return Buffer.concat([header, body, audio]);
}

/** A Latin-1 text frame of ID3v2.3: the frame size is a plain 32-bit integer */
function v23Frame(id: string, text: string): Buffer {
  const body = Buffer.concat([Buffer.of(0), Buffer.from(text, 'latin1')]);
  const header = Buffer.alloc(10);
  header.write(id, 0, 'latin1');
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

/** A Latin-1 text frame of ID3v2.2 */
function v22Frame(id: string, text: string): Buffer {
  const body = Buffer.concat([Buffer.of(0), Buffer.from(text, 'latin1')]);
  const header = Buffer.alloc(6);
  header.write(id, 0, 'latin1');
  header.writeUIntBE(body.length, 3, 3);
  return Buffer.concat([header, body]);
}

const v24 = (...frames: Parameters<typeof makeFrames>[]) =>
  tagged(4, Buffer.concat(frames.flatMap(([id, value]) => makeFrames(id, value)).map(encodeFrame)));

/** As Picard saves ID3v2.3: TMOO does not exist there, so the mood goes to TXXX:mood */
const picardV23 = tagged(3, Buffer.concat([v23Frame('TIT2', 'Title'), v23Frame('TXXX', 'mood\0Calm')]));

describe('mood in a user defined text frame of ID3v2', () => {
  it('reads TXXX:mood of an ID3v2.3 tag, as Picard writes it, as the mood', async () => {
    const { common } = await parseBuffer(picardV23, mpeg);
    expect(common.mood).toBe('Calm');
    expect(common.customTags).toBeUndefined();
  });

  it('reads TXXX:MOOD of a sample', async () => {
    const { common } = await parseBuffer(await readFile(path.join(samples, "mp3/02-Yeahs-It's Blitz! 2.mp3")));
    expect(common.mood).toBe('mood1');
  });

  it('reads TXX:MOOD of an ID3v2.2 tag', async () => {
    const v22 = tagged(2, Buffer.concat([v22Frame('TT2', 'Title'), v22Frame('TXX', 'MOOD\0Calm')]));
    expect((await parseBuffer(v22, mpeg)).common.mood).toBe('Calm');
  });

  it('reads TXXX:MOOD of an ID3v2.4 tag', async () => {
    expect((await parseBuffer(v24(['TXXX:MOOD', 'Calm']), mpeg)).common.mood).toBe('Calm');
  });

  it('writes the mood as TMOO when the tag is replaced, and drops TXXX:mood', async () => {
    const { common } = await parseBuffer(picardV23, mpeg);
    const output = await updateBuffer(picardV23, common, { replaceId3: true });
    const { common: after, native } = await parseBuffer(output, mpeg);
    expect(native['ID3v2.4'].filter(tag => /MOOD|TMOO/i.test(tag.id))).toEqual([{ id: 'TMOO', value: 'Calm' }]);
    expect(after.mood).toBe('Calm');
  });

  it('replaces TXXX:MOOD by TMOO when the mood is changed', async () => {
    const output = await updateBuffer(v24(['TIT2', 'Title'], ['TXXX:MOOD', 'Calm']), { mood: 'Warm' });
    const { common, native } = await parseBuffer(output, mpeg);
    expect(native['ID3v2.4'].filter(tag => /MOOD|TMOO/i.test(tag.id))).toEqual([{ id: 'TMOO', value: 'Warm' }]);
    expect(common.mood).toBe('Warm');
  });

  it('removes TXXX:mood when the mood is removed', async () => {
    const output = await updateBuffer(v24(['TIT2', 'Title'], ['TXXX:mood', 'Calm'], ['TMOO', 'Calm']), {
      mood: null
    });
    const { common, native } = await parseBuffer(output, mpeg);
    expect(native['ID3v2.4'].filter(tag => /MOOD|TMOO/i.test(tag.id))).toEqual([]);
    expect(common.mood).toBeUndefined();
  });
});
