import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommonTagMapper } from '../lib/common/GenericTagMapper.js';
import { type ICustomTag, MediaFile, parseBuffer, parseFile, type TagPatch, updateBuffer } from '../lib/index.js';
import { encodeFrame, type Frame, makeFrames } from '../lib/write/id3v2/frames.js';

const samples = path.join(import.meta.dirname, 'samples');
const sample = (name: string) => readFile(path.join(samples, name));
const audio = Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)]);
const legacy = "mp3/Discogs - Beth Hart - Sinner's Prayer [id3v2.3].mp3";

function syncSafe(data: Uint8Array, offset: number): number {
  return (data[offset] << 21) | (data[offset + 1] << 14) | (data[offset + 2] << 7) | data[offset + 3];
}

/** An ID3v2.4 tag of the given frames, followed by audio */
function tagged(...frames: Frame[]): Buffer {
  const body = Buffer.concat(frames.map(encodeFrame));
  const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
  for (let i = 0; i < 4; i++) {
    header[9 - i] = (body.length >> (7 * i)) & 0x7f;
  }
  return Buffer.concat([header, body, audio]);
}

/** The frames of a tag, read without the parser: ID, flags and body */
function framesOf(data: Uint8Array) {
  const end = 10 + syncSafe(data, 6);
  const frames: { id: string; flags: number; body: string }[] = [];
  for (let offset = 10; offset < end && data[offset] !== 0; ) {
    const length = syncSafe(data, offset + 4);
    frames.push({
      id: Buffer.from(data.subarray(offset, offset + 4)).toString('latin1'),
      flags: (data[offset + 8] << 8) | data[offset + 9],
      body: Buffer.from(data.subarray(offset + 10, offset + 10 + length)).toString('latin1')
    });
    offset += 10 + length;
  }
  return frames;
}

/** A user defined text frame in UTF-16, as a tagger other than this writer could store it */
function utf16Frame(description: string, value: string): Frame {
  const text = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  return {
    id: 'TXXX',
    flags: 0,
    data: Buffer.concat([Buffer.from([1]), text(description), Buffer.from([0, 0]), text(value)])
  };
}

const source = tagged(
  ...makeFrames('TIT2', 'Title'),
  ...makeFrames('TXXX:Rip date', '2010-05-10'),
  ...makeFrames('TXXX:BARCODE', '0123456789012'),
  ...makeFrames('TXXX:OCCASION', ['Calm', 'Warm']),
  ...makeFrames('TXXX:', 'No description'),
  ...makeFrames('TALB', 'Album')
);
const sourceTags: ICustomTag[] = [
  { name: 'Rip date', value: '2010-05-10' },
  { name: 'OCCASION', value: 'Calm' },
  { name: 'OCCASION', value: 'Warm' },
  { name: '', value: 'No description' }
];

describe('custom tags of ID3v2', () => {
  it('reads the user defined text frames which map to no other common tag', async () => {
    const { common } = await parseBuffer(source);
    expect(common.customTags).toEqual(sourceTags);
    expect(common.barcode).toBe('0123456789012');
    expect((await parseBuffer(tagged(...makeFrames('TIT2', 'Title')))).common.customTags).toBeUndefined();
  });

  it('reads them from an ID3v2.3 tag', async () => {
    const { common } = await parseBuffer(await sample(legacy));
    expect(common.customTags).toContainEqual({ name: 'COUNTRY', value: 'US' });
    expect(common.customTags?.map(tag => tag.name)).not.toContain('DISCOGS_RELEASE_ID');
  });

  describe('from an ID3v2.2 tag', () => {
    const frame = (id: string, text: string) => {
      const body = Buffer.concat([Buffer.of(0), Buffer.from(text, 'latin1')]);
      const header = Buffer.alloc(6);
      header.write(id, 0, 'latin1');
      header.writeUIntBE(body.length, 3, 3);
      return Buffer.concat([header, body]);
    };
    const body = Buffer.concat([
      frame('TT2', 'Title'),
      frame('TXX', 'MY FIELD\0my value'),
      frame('TXX', 'BARCODE\0' + '0123456789012'),
      frame('TXX', 'ARTISTS\0A/B')
    ]);
    const v22 = Buffer.concat([
      Buffer.of(73, 68, 51, 2, 0, 0, 0, 0, (body.length >> 7) & 127, body.length & 127),
      body,
      audio
    ]);

    it('reads a user defined text frame as TXX with its description, as TXXX', async () => {
      const { common, native } = await parseBuffer(v22, { mimeType: 'audio/mpeg' });
      expect(native['ID3v2.2']).toContainEqual({ id: 'TXX:MY FIELD', value: 'my value' });
      const { nativeTyped } = await parseBuffer(v22, { mimeType: 'audio/mpeg' });
      const field: string[] | undefined = nativeTyped['ID3v2.2']?.['TXX:MY FIELD'];
      expect(field).toEqual(['my value']);
      expect(common.customTags).toEqual([{ name: 'MY FIELD', value: 'my value' }]);
      expect(common.barcode).toBe('0123456789012');
      // Picard's list separator, as for TXXX of ID3v2.3
      expect(common.artists).toEqual(['A', 'B']);
    });

    it('skips a user defined text frame with an invalid string, and reads the rest of the tag', async () => {
      const invalid = Buffer.concat([Buffer.from('TXX'), Buffer.of(0, 0, 6, 1, 0xfe, 0xff, 0, 0x41, 0)]);
      const tag = Buffer.concat([invalid, frame('TT2', 'Title')]);
      const file = Buffer.concat([
        Buffer.of(73, 68, 51, 2, 0, 0, 0, 0, (tag.length >> 7) & 127, tag.length & 127),
        tag,
        audio
      ]);
      const metadata = await parseBuffer(file, { mimeType: 'audio/mpeg' });
      expect(metadata.common.title).toBe('Title');
      expect(metadata.quality.warnings.map(warning => warning.message)).toContainEqual(
        expect.stringContaining('type=TXX header has invalid string value')
      );
    });

    it('keeps them when the tag is replaced', async () => {
      const { common } = await parseBuffer(v22, { mimeType: 'audio/mpeg' });
      const output = await updateBuffer(v22, common, { replaceId3: true });
      const after = await parseBuffer(output, { mimeType: 'audio/mpeg' });
      expect(after.native['ID3v2.4']).toContainEqual({ id: 'TXXX:MY FIELD', value: 'my value' });
      expect(after.common.customTags).toEqual([{ name: 'MY FIELD', value: 'my value' }]);
      expect(after.common.barcode).toBe('0123456789012');
    });
  });

  it('does not map a native tag to a custom tag by default', () => {
    const mapper = new CommonTagMapper(['CAF'], { title: 'title' });
    expect(
      mapper.mapGenericTag({ id: 'TXXX:Rip date', value: '2010-05-10' }, { addWarning: () => undefined })
    ).toBeNull();
  });

  it('writes them back as they were read', async () => {
    const output = await updateBuffer(source, { customTags: sourceTags });
    // The custom frames follow each other, where the first one was
    const [title, ripDate, barcode, occasion, unnamed, album] = framesOf(source);
    expect(framesOf(output)).toEqual([title, ripDate, occasion, unnamed, barcode, album]);
    expect((await parseBuffer(output)).common.customTags).toEqual(sourceTags);
  });

  it('replaces the custom frames, in the place of the first one, and no other frame', async () => {
    const customTags = [
      { name: 'Source', value: 'WEB' },
      { name: 'Path', value: 'books/one — één' },
      { name: 'Source', value: 'CD' }
    ];
    const output = await updateBuffer(source, { customTags });
    expect(framesOf(output).map(frame => `${frame.id}:${frame.body.slice(1).split('\0')[0]}`)).toEqual([
      'TIT2:Title',
      'TXXX:Source',
      'TXXX:Path',
      'TXXX:BARCODE',
      'TALB:Album'
    ]);
    const { common } = await parseBuffer(output);
    expect(common.customTags).toEqual([customTags[0], customTags[2], customTags[1]]);
    expect(common).toMatchObject({ title: 'Title', album: 'Album', barcode: '0123456789012' });
  });

  it('adds them to a file which has no tag', async () => {
    const customTags = [{ name: 'Source', value: 'WEB' }];
    expect((await parseBuffer(await updateBuffer(audio, { customTags }))).common.customTags).toEqual(customTags);
  });

  it.each(['wav/pcm16-fact.wav', 'aac/adts-mpeg4-2.aac'])('adds them to %s, which has no ID3v2 tag', async name => {
    const customTags = [{ name: 'Source', value: 'WEB' }];
    const output = await updateBuffer(await sample(name), { customTags });
    expect((await parseBuffer(output, { path: name })).common.customTags).toEqual(customTags);
  });

  it.each<[TagPatch['customTags']]>([[null], [[]]])('removes them with %j', async customTags => {
    const output = await updateBuffer(source, { customTags });
    expect(framesOf(output).map(frame => frame.id)).toEqual(['TIT2', 'TXXX', 'TALB']);
    const { common } = await parseBuffer(output);
    expect(common.customTags).toBeUndefined();
    expect(common.barcode).toBe('0123456789012');
  });

  it('leaves the frames as they are without custom tags in the patch', async () => {
    const stored = tagged(utf16Frame('Rip date', '2010-05-10'), ...makeFrames('TIT2', 'Title'));
    const output = await updateBuffer(stored, { title: 'New title' });
    expect(framesOf(output)[0]).toEqual(framesOf(stored)[0]);
  });

  it('keeps a user defined text frame which it cannot read', async () => {
    const [compressed] = makeFrames('TXXX:Compressed', 'value');
    const [invalid] = makeFrames('TXXX:Invalid', 'value');
    invalid.data[0] = 9; // Not a text encoding
    const stored = tagged({ ...compressed, flags: 8 }, invalid, ...makeFrames('TXXX:Source', 'WEB'));
    const output = await updateBuffer(stored, { customTags: [{ name: 'Source', value: 'CD' }] });
    expect(framesOf(output).map(frame => frame.flags)).toEqual([8, 0, 0]);
    expect(framesOf(output)[1].body).toBe(framesOf(stored)[1].body);
    expect(framesOf(output)[2].body).toBe('\x03Source\0CD');
  });

  it.each([
    ['a value which is no list', { name: 'Source', value: 'WEB' }, 'customTags must be an array or null'],
    ['an entry which is no tag', [null], 'Each custom tag requires a name and a value of type string'],
    ['a tag without a name', [{ value: 'WEB' }], 'Each custom tag requires a name and a value of type string'],
    ['a value which is no text', [{ name: 'Count', value: 3 }], 'Each custom tag requires a name and a value'],
    ['a null character in a name', [{ name: 'So\0urce', value: 'WEB' }], 'cannot contain a null character'],
    ['a null character in a value', [{ name: 'Source', value: 'WEB\0CD' }], 'cannot contain a null character'],
    ['the name of a common tag', [{ name: 'barcode', value: '1' }], 'Custom tag barcode is read as another common tag']
  ])('rejects %s', async (_name, customTags, message) => {
    await expect(updateBuffer(source, { customTags } as unknown as TagPatch)).rejects.toThrow(message);
  });

  it('rejects them for a format which does not store ID3v2', async () => {
    const flac = await sample('flac/acoustid-fingerprint.flac');
    await expect(updateBuffer(flac, { customTags: [{ name: 'Source', value: 'WEB' }] })).rejects.toThrow(
      'Custom tag writing is only supported for ID3v2'
    );
  });

  it('writes them again after MediaFile replaced the tag without them', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-custom-tags-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      await writeFile(target, await sample(legacy));
      const file = await MediaFile.open(target);
      const before = structuredClone(file.metadata.common.customTags);
      expect(before?.length).toBeGreaterThan(0);
      delete file.metadata.common.customTags;
      await file.save({ replaceId3: true });
      expect((await parseFile(target)).common.customTags).toBeUndefined();

      // The list which was loaded differs from what the file holds now
      file.metadata.common.customTags = before;
      await file.save();
      expect((await parseFile(target)).common.customTags).toEqual(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('saves with the options as given, also when these change while the save is pending', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-custom-tags-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      await writeFile(target, await sample(legacy));
      const file = await MediaFile.open(target);
      const before = structuredClone(file.metadata.common.customTags);
      delete file.metadata.common.customTags;
      const options = { replaceId3: true };
      const saving = file.save(options);
      options.replaceId3 = false;
      await saving;
      expect((await parseFile(target)).common.customTags).toBeUndefined();

      file.metadata.common.customTags = before;
      await file.save();
      expect((await parseFile(target)).common.customTags).toEqual(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('saves a custom tag which gives its name and value through accessors', async () => {
    class Tag implements ICustomTag {
      get name() {
        return 'Source';
      }
      get value() {
        return 'WEB';
      }
    }
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-custom-tags-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      await writeFile(target, tagged(...makeFrames('TIT2', 'Title')));
      const file = await MediaFile.open(target);
      file.metadata.common.customTags = [new Tag()];
      await file.save();
      expect((await parseFile(target)).common.customTags).toEqual([{ name: 'Source', value: 'WEB' }]);
      file.metadata.common.customTags = [null as unknown as ICustomTag];
      await expect(file.save()).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reads the options of a save which are given through accessors', async () => {
    class Preview {
      get dryRun() {
        return true;
      }
    }
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-custom-tags-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      const source = tagged(...makeFrames('TIT2', 'Title'));
      await writeFile(target, source);
      const file = await MediaFile.open(target);
      file.metadata.common.customTags = [{ name: 'Source', value: 'WEB' }];
      await file.save(new Preview());
      expect(await readFile(target)).toEqual(source);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps them when MediaFile replaces an ID3v2.3 tag, and writes them only when they change', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-custom-tags-'));
    try {
      const target = path.join(directory, 'audio.mp3');
      await writeFile(target, await sample(legacy));
      const file = await MediaFile.open(target);
      const before = structuredClone(file.metadata.common.customTags);
      expect(before?.length).toBeGreaterThan(0);
      file.metadata.common.title = 'New title';
      await file.save({ replaceId3: true });
      const saved = await parseFile(target);
      expect(Object.keys(saved.native)).not.toContain('ID3v2.3');
      expect(saved.common.customTags).toEqual(before);

      // Saved again without a change of the custom tags, their frames are not written again
      await writeFile(target, tagged(utf16Frame('Rip date', '2010-05-10'), ...makeFrames('TIT2', 'Title')));
      const stored = await MediaFile.open(target);
      stored.metadata.common.title = 'Next title';
      await stored.save();
      expect(framesOf(await readFile(target))[0].body).toBe(
        Buffer.from(utf16Frame('Rip date', '2010-05-10').data).toString('latin1')
      );
      // An edit is saved, and is the state to which the next save compares
      stored.metadata.common.customTags = [{ name: 'Rip date', value: '2011-01-01' }];
      await stored.save();
      const edited = framesOf(await readFile(target));
      expect((await parseFile(target)).common.customTags).toEqual(stored.metadata.common.customTags);
      stored.metadata.common.title = 'Last title';
      await stored.save();
      expect(framesOf(await readFile(target)).filter(frame => frame.id === 'TXXX')).toEqual(
        edited.filter(frame => frame.id === 'TXXX')
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
