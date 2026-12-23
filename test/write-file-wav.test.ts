import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as mm from '../lib/index.js';
import { MediaFile, parseBuffer, updateBuffer } from '../lib/index.js';
import { readTags } from './helpers/read.js';
import { samplePath } from './helpers/util.js';
import { riffChunk as chunk, makeWavWithChunks as wav } from './helpers/wav.js';

function chunks(data: Uint8Array) {
  const buffer = Buffer.from(data);
  const result: { id: string; bytes: Buffer; data: Buffer }[] = [];
  for (let p = 12; p < buffer.readUInt32LE(4) + 8; ) {
    const size = buffer.readUInt32LE(p + 4);
    const end = p + 8 + size + (size % 2);
    result.push({
      id: buffer.toString('ascii', p, p + 4),
      bytes: buffer.subarray(p, end),
      data: buffer.subarray(p + 8, p + 8 + size)
    });
    p = end;
  }
  return result;
}

describe('WAV ID3v2.4 writing', () => {
  it('round-trips tags, preserves audio/unknown chunks/padding/trailers and is idempotent', async () => {
    const input = wav();
    const original = Buffer.from(input);
    const source = Buffer.concat([input, Buffer.from('trailer')]);
    const patch = {
      title: '音楽',
      artists: ['A', 'B'],
      trackNumber: 2,
      trackTotal: 9,
      lyrics: 'Lyrics',
      picture: [{ format: 'image/png', type: 'Cover (front)', data: Buffer.from('image') }],
      native: { 'TXXX:PRIVATE': 'keep' }
    };
    const output = await updateBuffer(source, patch);
    expect(output).toEqual(await updateBuffer(source, patch, { padding: 0 }));
    const metadata = await parseBuffer(output, { mimeType: 'audio/wav' });
    expect(metadata.common.title).toBe('音楽');
    expect(Buffer.from(metadata.common.picture![0]!.data)).toEqual(Buffer.from('image'));
    expect(metadata.common.artists).toEqual(['A', 'B']);
    expect(metadata.common.trackNumber).toBe(2);
    expect(metadata.common.trackTotal).toBe(9);
    expect(
      chunks(output)
        .filter(c => c.id !== 'id3 ')
        .map(c => c.bytes)
    ).toEqual(chunks(input).map(c => c.bytes));
    expect(chunks(output).find(c => c.id === 'id3 ')!.data[3]).toBe(4);
    expect(Buffer.from(output).subarray(-7).toString()).toBe('trailer');
    expect(input).toEqual(original);
    expect(await updateBuffer(output, patch)).toEqual(output);
    const deleted = await updateBuffer(output, { title: null, lyrics: null, picture: null });
    const after = await parseBuffer(deleted, { mimeType: 'audio/wav' });
    expect(after.common.title).toBeUndefined();
    expect(after.common.picture).toBeUndefined();
    expect(after.native['ID3v2.4']!.some(t => t.id === 'TXXX:PRIVATE')).toBe(true);
  });

  it('applies the shared lyrics shapes and clearing semantics', async () => {
    const synchronized = {
      language: 'zho',
      descriptor: '原文',
      text: '第一行',
      contentType: 1,
      timeStampFormat: 2,
      syncText: [{ text: '第一行', timestamp: 1250 }]
    } as const;
    // Text which holds the synchronized lines is one LRC text
    const lrc = await parseBuffer(await updateBuffer(wav(), { lyrics: synchronized }), { mimeType: 'audio/wav' });
    expect(lrc.native['ID3v2.4']?.filter(tag => tag.id === 'USLT' || tag.id === 'SYLT')).toEqual([
      { id: 'USLT', value: { language: 'zho', descriptor: '原文', text: '[00:01.250]第一行' } }
    ]);
    expect(lrc.common.lyrics).toEqual([synchronized]);

    const { text, ...timed } = synchronized;
    const both = await updateBuffer(wav(), { lyrics: [{ language: 'zho', descriptor: '原文', text }, timed] });
    const bothMetadata = await parseBuffer(both, { mimeType: 'audio/wav' });
    expect(bothMetadata.native['ID3v2.4']?.filter(tag => tag.id === 'USLT')).toHaveLength(1);
    expect(bothMetadata.native['ID3v2.4']?.filter(tag => tag.id === 'SYLT')).toHaveLength(1);

    const textOnly = await updateBuffer(both, { lyrics: 'Plain' });
    const textMetadata = await parseBuffer(textOnly, { mimeType: 'audio/wav' });
    expect(textMetadata.native['ID3v2.4']?.filter(tag => tag.id === 'USLT')).toHaveLength(1);
    expect(textMetadata.native['ID3v2.4']?.some(tag => tag.id === 'SYLT')).toBe(false);
    // No language is known: written as XXX, which reads as none
    expect(textMetadata.common.lyrics?.[0]?.language).toBeUndefined();

    for (const value of ['', [], null] as const) {
      const cleared = await updateBuffer(both, { lyrics: value });
      const metadata = await parseBuffer(cleared, { mimeType: 'audio/wav' });
      expect((metadata.native['ID3v2.4'] ?? []).some(tag => tag.id === 'USLT' || tag.id === 'SYLT')).toBe(false);
    }
  });

  describe('bytes which follow the tag within its chunk', () => {
    const title = Buffer.concat([Buffer.from('TIT2'), Buffer.from([0, 0, 0, 4, 0, 0, 3]), Buffer.from('Old')]);
    const tag = (version: number) => Buffer.concat([Buffer.from([73, 68, 51, version, 0, 0, 0, 0, 0, 14]), title]);

    it.each([
      [4, 1],
      [3, 1],
      [4, 6]
    ])('updates an ID3v2.%i tag which is followed by %i zero bytes', async (version, count) => {
      const input = wav([chunk('id3 ', Buffer.concat([tag(version), Buffer.alloc(count)]))]);
      const output = await updateBuffer(input, { artist: 'Artist' }, { replaceId3: version === 3 });
      const { common } = await parseBuffer(output, { mimeType: 'audio/wav' });
      expect(common.artist).toBe('Artist');
      if (version === 4) {
        expect(common.title).toBe('Old');
      }
      const id3 = chunks(output).filter(c => c.id === 'id3 ');
      expect(id3).toHaveLength(1);
      expect(id3[0].data.at(-1)).not.toBe(0);
    });

    it('rejects other bytes', async () => {
      const input = wav([chunk('id3 ', Buffer.concat([tag(4), Buffer.from([0, 1])]))]);
      await expect(updateBuffer(input, { artist: 'Artist' })).rejects.toThrow('Unexpected bytes after WAV ID3 tag');
    });
  });

  it('replaces uppercase legacy chunks only with explicit opt-in', async () => {
    const legacy = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, 0]);
    const input = wav([chunk('ID3 ', legacy)]);
    await expect(updateBuffer(input, { title: 'New' })).rejects.toThrow('Only ID3v2.4');
    const output = await updateBuffer(input, { title: 'New' }, { replaceId3: true });
    expect(chunks(output).filter(c => c.id.toLowerCase() === 'id3 ')).toHaveLength(1);
    expect((await parseBuffer(output, { mimeType: 'audio/wav' })).common.title).toBe('New');
  });

  it('supports atomic file writes, backup, dry run and delegated reads', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wav-editor-'));
    try {
      const target = path.join(dir, 'test.wav');
      const input = wav();
      await writeFile(target, input);
      const file = await MediaFile.open(target);
      file.metadata.common.title = 'New';
      const dry = await file.save({ dryRun: true });
      expect(await readFile(target)).toEqual(input);
      const result = await file.save({ backup: true });
      expect(result.format).toBe('wav');
      expect(result.atomic).toBe(true);
      expect(result.bytesWritten).toBe(dry.bytesWritten);
      expect(await readFile(`${target}.bak`)).toEqual(input);
      expect((await readTags(target)).common.title).toBe('New');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects truncated containers, invalid chunk sizes and duplicate tags', async () => {
    const input = wav();
    await expect(updateBuffer(input.subarray(0, -1), {})).rejects.toThrow();
    const broken = Buffer.from(input);
    broken.writeUInt32LE(0xffffffff, 16);
    await expect(updateBuffer(broken, {})).rejects.toThrow('chunk exceeds');
    const tag = Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]);
    await expect(updateBuffer(wav([chunk('id3 ', tag), chunk('ID3 ', tag)]), {})).rejects.toThrow('Multiple');
    await expect(updateBuffer(wav([chunk('id3 ', Buffer.from('invalid'))]), {})).rejects.toThrow('Invalid WAV ID3');
  });
});

/** RIFF INFO is read next to the ID3 chunk, which is the one written. */
describe('WAV ID3v2.4 writing to a file with RIFF INFO tags', () => {
  // IART, ICMT, ICRD 2011, INAM, IPRD, IPRT 1/2 and ISFT
  const infoSample = path.join(samplePath, 'wav/riff-iprt-tag.wav');
  const infoIds = async (data: Uint8Array) => ((await parseBuffer(data)).native.exif ?? []).map(tag => tag.id);
  const dataChunk = (data: Uint8Array) => {
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.length);
    const offset = buffer.indexOf('data');
    return buffer.subarray(offset, offset + 8 + buffer.readUInt32LE(offset + 4));
  };

  it('removes the INFO fields which are edited, so the year follows the date', async () => {
    const input = await readFile(infoSample);
    const updated = await updateBuffer(input, { title: 'New title', year: 2021 });
    const { common } = await parseBuffer(updated);

    expect(common.title).toBe('New title');
    expect(common.date).toBe('2021');
    expect(common.year).toBe(2021);
    expect(await infoIds(updated)).toEqual(['IART', 'ICMT', 'IPRD', 'IPRT', 'ISFT']);
    expect(common.artist).toBe((await parseBuffer(input)).common.artist);
    expect(dataChunk(updated)).toEqual(dataChunk(input));
    expect(Buffer.from(updated).readUInt32LE(4)).toBe(updated.length - 8);
  });

  it('applies the removal of a field which INFO holds', async () => {
    const input = await readFile(infoSample);
    const { common } = await parseBuffer(await updateBuffer(input, { title: null, comments: null, date: null }));
    expect(common.title).toBeUndefined();
    expect(common.comments).toBeUndefined();
    expect(common.date).toBeUndefined();
    expect(common.year).toBeUndefined();
    expect(common.album).toBe("Don't Explain");
  });

  it('leaves the INFO list as it is when it does not hold the edited field', async () => {
    const input = await readFile(infoSample);
    const updated = Buffer.from(await updateBuffer(input, { bpm: 120, track: {} }));
    const list = input.subarray(
      input.indexOf('LIST'),
      input.indexOf('LIST') + 8 + input.readUInt32LE(input.indexOf('LIST') + 4)
    );
    expect(updated.includes(list)).toBe(true);
    expect((await parseBuffer(updated)).common.bpm).toBe(120);
  });

  it('removes the INFO list when no field is left', async () => {
    const input = await readFile(path.join(samplePath, 'wav/cest_latin1-default.wav'));
    expect(await infoIds(input)).toEqual(['IART', 'INAM']);
    const updated = await updateBuffer(input, { artist: 'Artist', title: 'Title' });
    const { common, format } = await parseBuffer(updated);
    expect(format.tagTypes).toEqual(['ID3v2.4']);
    expect(common.artist).toBe('Artist');
    expect(Buffer.from(updated).includes('LIST')).toBe(false);
    expect(dataChunk(updated)).toEqual(dataChunk(input));
  });

  const infoList = (fields: [string, string][]) =>
    chunk(
      'LIST',
      Buffer.concat([Buffer.from('INFO'), ...fields.map(([id, text]) => chunk(id, Buffer.from(`${text}\0`)))])
    );
  /** A file with an ID3 chunk of the given tags, followed by an INFO track field. */
  const withId3 = async (id3: Record<string, unknown>, track: string) => {
    const input = Buffer.concat([Buffer.from(await updateBuffer(wav(), id3)), infoList([['ITRK', track]])]);
    input.writeUInt32LE(input.length - 8, 4);
    return input;
  };

  // The INFO track field of the sample is IPRT 1/2
  it.each([
    [{ trackNumber: 3 }, 3, 2],
    [{ trackTotal: 12 }, 1, 12]
  ])('leaves the INFO track field when half of the track is set: %j', async (patch, number, total) => {
    const updated = await updateBuffer(await readFile(infoSample), patch);
    const { common } = await parseBuffer(updated);
    expect(common.trackNumber).toBe(number);
    expect(common.trackTotal).toBe(total);
    expect(await infoIds(updated)).toContain('IPRT');
  });

  it.each([
    [{ track: { no: 3, of: 12 } }, 3, 12],
    [{ trackNumber: null }, undefined, 2],
    [{ trackTotal: null }, 1, undefined],
    [{ track: null }, undefined, undefined]
  ])('removes the INFO track field when the track is replaced or cleared: %j', async (patch, number, total) => {
    const updated = await updateBuffer(await readFile(infoSample), patch);
    const { common } = await parseBuffer(updated);
    expect(common.trackNumber).toBe(number);
    expect(common.trackTotal).toBe(total);
    expect(await infoIds(updated)).not.toContain('IPRT');
  });

  it('keeps the half which the parser reads when the other half is cleared', async () => {
    // The last number and the first total of the INFO track fields
    const fields = wav([
      infoList([
        ['ITRK', '3/12'],
        ['IPRT', '7/20']
      ])
    ]);
    expect((await parseBuffer(await updateBuffer(fields, { trackTotal: null }))).common.trackNumber).toBe(7);
    expect((await parseBuffer(await updateBuffer(fields, { trackNumber: null }))).common.trackTotal).toBe(12);

    // UTF-8, and a no-break space in front of the number
    const cset = Buffer.alloc(8);
    cset.writeUInt16LE(65001, 0);
    const encoded = wav([chunk('CSET', cset), infoList([['ITRK', '\u00a03/12']])]);
    expect((await parseBuffer(await updateBuffer(encoded, { trackTotal: null }))).common.trackNumber).toBe(3);

    // The number of the ID3 chunk is cleared, the total of INFO is kept
    const both = await withId3({ trackNumber: 5 }, '3/12');
    const { common } = await parseBuffer(await updateBuffer(both, { trackNumber: null }));
    expect(common.trackNumber).toBeUndefined();
    expect(common.trackTotal).toBe(12);
  });

  it('does not keep a half which cannot be written, and keeps the one of a file with a damaged list', async () => {
    const negative = wav([infoList([['ITRK', '-1/12']])]);
    expect((await parseBuffer(negative)).common.trackNumber).toBe(-1);
    const { common } = await parseBuffer(await updateBuffer(negative, { trackTotal: null }));
    expect(common.trackNumber).toBeUndefined();
    expect(common.trackTotal).toBeUndefined();

    // The second list holds a field which exceeds it
    const overrun = Buffer.concat([Buffer.from('INFOINAM'), Buffer.from([200, 0, 0, 0]), Buffer.from('Title\0')]);
    const damaged = wav([infoList([['ITRK', '3/12']]), chunk('LIST', overrun)]);
    const cleared = await updateBuffer(damaged, { trackNumber: null });
    expect(Buffer.from(cleared).includes('ITRK')).toBe(false);
    expect(Buffer.from(cleared).includes(overrun)).toBe(true);
    const track = (await parseBuffer(cleared)).common;
    expect(track.trackNumber).toBeUndefined();
    expect(track.trackTotal).toBe(12);
    // Half of the track which is set leaves the INFO track field, and its total, in place
    expect(Buffer.from(await updateBuffer(damaged, { trackNumber: 5 })).includes('ITRK')).toBe(true);
  });

  it('removes a field before the damaged part of a list, and keeps that part', async () => {
    const overrun = Buffer.concat([Buffer.from('ICMT'), Buffer.from([200, 0, 0, 0]), Buffer.from('Comment\0')]);
    const fields = infoList([
      ['INAM', 'Title'],
      ['IART', 'Artist']
    ]).subarray(8);
    const damaged = wav([chunk('LIST', Buffer.concat([fields, overrun]))]);
    expect((await parseBuffer(damaged)).common.title).toBe('Title');
    const output = Buffer.from(await updateBuffer(damaged, { title: null }));
    const { common, format } = await parseBuffer(output);
    expect(common.title).toBeUndefined();
    expect(common.artist).toBe('Artist');
    expect(format.duration).toBe((await parseBuffer(damaged)).format.duration);
    expect(output.includes(overrun)).toBe(true);
  });

  it('removes a last field of an odd size without its padding byte', async () => {
    const title = Buffer.concat([Buffer.from('INAM'), Buffer.from([5, 0, 0, 0]), Buffer.from('Song\0')]);
    const input = wav([chunk('LIST', Buffer.concat([Buffer.from('INFO'), title]))]);
    expect((await parseBuffer(input)).common.title).toBe('Song');
    const output = Buffer.from(await updateBuffer(input, { title: null }));
    expect((await parseBuffer(output)).common.title).toBeUndefined();
    expect(output.includes('INAM')).toBe(false);
  });

  describe('INFO list which is too large to rebuild', () => {
    const filler = chunk('ICMT', Buffer.alloc(16 * 1024 * 1024));
    const title = chunk('INAM', Buffer.from('Title\0'));
    const overrun = Buffer.concat([Buffer.from('ISFT'), Buffer.from([200, 0, 0, 0]), Buffer.from('Tool')]);
    const intact = wav([chunk('LIST', Buffer.concat([Buffer.from('INFO'), filler, title]))]);
    const damaged = wav([chunk('LIST', Buffer.concat([Buffer.from('INFO'), title, filler, overrun]))]);

    for (const [name, input] of [
      ['intact', intact],
      ['damaged', damaged]
    ] as const) {
      it(`refuses to clear a field which would stay in the file (${name})`, async () => {
        expect((await parseBuffer(input)).common.title).toBe('Title');
        await expect(updateBuffer(input, { title: null })).rejects.toThrow(/RIFF INFO list exceeds 16 MiB/);
      });

      it(`updates a field which the list does not hold (${name})`, async () => {
        const { common } = await parseBuffer(await updateBuffer(input, { artist: 'Artist' }));
        expect(common.title).toBe('Title');
        expect(common.artist).toBe('Artist');
      });
    }
  });

  it('carries the frames without a common field of an ID3 chunk which is replaced', async () => {
    const priv = Buffer.concat([Buffer.from('TRAKTOR4\0'), Buffer.from([1, 2, 3])]);
    const frame = Buffer.concat([Buffer.from('PRIV'), Buffer.from([0, 0, 0, priv.length, 0, 0]), priv]);
    const legacy = Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, frame.length]), frame]);
    const output = await updateBuffer(wav([chunk('ID3 ', legacy)]), { title: 'New' }, { replaceId3: true });
    const { common, native } = await parseBuffer(output, { mimeType: 'audio/wav' });
    expect(common.title).toBe('New');
    expect(native['ID3v2.4']!.filter(tag => tag.id === 'PRIV').map(tag => tag.value)).toEqual([
      { owner_identifier: 'TRAKTOR4', data: Uint8Array.of(1, 2, 3) }
    ]);
  });

  it('does not restore the track of an ID3 tag which is replaced', async () => {
    const input = await withId3({ track: { no: 5, of: 9 } }, '3');
    const { common } = await parseBuffer(await updateBuffer(input, { trackNumber: 1 }, { replaceId3: true }));
    expect(common.trackNumber).toBe(1);
    expect(common.trackTotal).toBeUndefined();
  });

  it('leaves a list which is not INFO, or with a field which exceeds it, as it is', async () => {
    const overrun = Buffer.concat([Buffer.from('INFOINAM'), Buffer.from([200, 0, 0, 0]), Buffer.from('Title\0')]);
    for (const list of [chunk('LIST', Buffer.from('adtlINAM')), chunk('LIST', overrun)]) {
      const updated = Buffer.from(await updateBuffer(wav([list]), { title: 'New title' }));
      expect(updated.includes(list)).toBe(true);
    }
  });

  it('prefers the track of an existing ID3 tag over the one of INFO', async () => {
    const input = await updateBuffer(await readFile(infoSample), { native: { TRCK: '5/9' } });
    expect(await infoIds(input)).toContain('IPRT');
    const { common } = await parseBuffer(await updateBuffer(input, { trackNumber: 3 }));
    expect(common.trackNumber).toBe(3);
    expect(common.trackTotal).toBe(9);
  });
});

describe('Parse RIFF/WAVE audio format', () => {
  it.each<[string | null, string | undefined, string]>([
    ['2016-12-31', '2016-12-31', '2016-12-31'],
    // The chunk holds full dates only
    ['2016', '2016', ''],
    [null, undefined, '']
  ])('should write recording date %j to a broadcast WAV', async (recordingDate, expected, origination) => {
    const input = await fs.promises.readFile(path.join(samplePath, 'wav/issue_75.wav'));
    const written = await mm.parseBuffer(await mm.updateBuffer(input, { recordingDate }));
    expect(written.common.recordingDate).toBe(expected);
    const exif = mm.orderTags(written.native.exif);
    expect(exif['bext.originationDate']).toStrictEqual([origination]);
    expect(exif['bext.originationTime']).toStrictEqual(['18:13:42']);
    expect(exif['bext.originator']).toStrictEqual(
      mm.orderTags((await mm.parseBuffer(input)).native.exif)['bext.originator']
    );
  });

  it.each([
    'wav/issue_75.wav',
    'flac/Lavf.flac',
    'ogg/chapters.opus',
    'mp4/aac-faststart.m4a',
    'aac/adts-mpeg4-2.aac',
    'ape/monkeysaudio-date.ape',
    'asf/13 Thirty Dirty Birds.wma'
  ])('should copy the recording date of a broadcast WAV to %s', async target => {
    const { common } = await mm.parseFile(path.join(samplePath, 'wav/issue_75.wav'));
    const output = await mm.updateBuffer(await fs.promises.readFile(path.join(samplePath, target)), common);
    const copy = await mm.parseBuffer(output);
    expect(copy.common.recordingDate).toBe('2017-01-16');

    // Other fields do not change it, and it can be removed
    const edited = await mm.parseBuffer(await mm.updateBuffer(output, { date: '2020-02-03' }));
    expect(edited.common.recordingDate).toBe('2017-01-16');
    expect(edited.common.date).toBe('2020-02-03');
    const removed = await mm.parseBuffer(await mm.updateBuffer(output, { recordingDate: null }));
    expect(removed.common.recordingDate).toBeUndefined();
  });
});
