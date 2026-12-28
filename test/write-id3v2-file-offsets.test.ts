import { parseBuffer, updateBuffer } from '../lib/index.js';
import { UINT32SYNCSAFE } from '../lib/tokens/id3v2.js';
import { syncSafe } from '../lib/write/id3v2/frames.js';

const audio = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([255, 251, 144, 196, ...new Uint8Array(413)])));
const none = 0xffffffff;

function frame(id: string, data: Uint8Array, flags = 0, version = 4): Buffer {
  const header = Buffer.alloc(10);
  header.write(id, 'latin1');
  if (version === 4) {
    UINT32SYNCSAFE.put(header, 4, data.length);
  } else {
    header.writeUInt32BE(data.length, 4);
  }
  header.writeUInt16BE(flags, 8);
  return Buffer.concat([header, data]);
}

function tag(frames: Buffer[], version = 4): Buffer {
  const body = Buffer.concat(frames);
  const header = Buffer.from([73, 68, 51, version, 0, 0, 0, 0, 0, 0]);
  UINT32SYNCSAFE.put(header, 6, body.length);
  return Buffer.concat([header, body]);
}

function uint32(...values: number[]): Buffer {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => {
    data.writeUInt32BE(value, index * 4);
  });
  return data;
}

const chap = (start: number, end: number) => Buffer.concat([Buffer.from('chp0\0'), uint32(0, 1000, start, end)]);
/** Data start, data length, 2 points of 8 bits */
const aspi = (start: number) => Buffer.concat([uint32(start, audio.length), Buffer.from([0, 2, 8, 0, 128])]);
const title = (text: string, version = 4) => frame('TIT2', Buffer.from(`\0${text}`, 'latin1'), 0, version);

const audioStart = (data: Uint8Array) => 10 + syncSafe(data, 6);

/** The body of the first frame with an identifier */
function bodyOf(data: Uint8Array, id: string): Buffer {
  const at = Buffer.from(data).indexOf(id, 0, 'latin1');
  expect(at).toBeGreaterThan(0);
  const size = data[3] === 3 ? Buffer.from(data).readUInt32BE(at + 4) : syncSafe(data, at + 4);
  return Buffer.from(data.subarray(at + 10, at + 10 + size));
}

/** The start and end offset of the chapter */
const chapOffsets = (data: Uint8Array) => {
  const body = bodyOf(data, 'CHAP');
  return [body.readUInt32BE(13), body.readUInt32BE(17)];
};

/** An audio file whose frames are made for the position its audio gets */
function file(make: (start: number) => Buffer[], version = 4): Buffer {
  const start = tag(make(0), version).length;
  return Buffer.concat([tag(make(start), version), audio]);
}

describe('byte offsets in ID3v2 frames follow the audio', () => {
  it.each([
    ['ID3v2.4, a larger tag', 4, 'A considerably longer title'],
    ['ID3v2.4, a smaller tag', 4, null],
    ['ID3v2.3, a larger tag', 3, 'A considerably longer title'],
    ['ID3v2.3, a smaller tag', 3, null]
  ] as const)('CHAP: %s', async (_name, version, newTitle) => {
    const input = file(
      start => [title('Some title', version), frame('CHAP', chap(start + 417, start + 834), 0, version)],
      version
    );
    const output = await updateBuffer(input, { title: newTitle }, { id3Version: version });
    const start = audioStart(output);
    expect(start).not.toBe(audioStart(input));
    expect(Buffer.from(output.subarray(start))).toEqual(audio);
    expect(bodyOf(output, 'CHAP')).toEqual(chap(start + 417, start + 834));
  });

  it.each(['A considerably longer title', null])('ASPI: only the data start moves, title %s', async newTitle => {
    const input = file(start => [title('Some title'), frame('ASPI', aspi(start))]);
    const output = await updateBuffer(input, { title: newTitle });
    expect(audioStart(output)).not.toBe(audioStart(input));
    expect(bodyOf(output, 'ASPI')).toEqual(aspi(audioStart(output)));
  });

  it('keeps an offset which is not given, or lies before the audio', async () => {
    const input = file(() => [frame('CHAP', chap(0, none))]);
    const output = await updateBuffer(input, { title: 'Title' });
    expect(chapOffsets(output)).toEqual([0, none]);
  });

  it('gives no offset where it no longer fits 32 bits', async () => {
    const input = file(start => [frame('CHAP', chap(start, none - 1))]);
    const output = await updateBuffer(input, { title: 'Title' });
    expect(chapOffsets(output)).toEqual([audioStart(output), none]);
  });

  it('keeps the offsets when padding keeps the size of the tag', async () => {
    const input = await updateBuffer(
      file(start => [frame('CHAP', chap(start, start + 417))]),
      { title: 'Title' },
      { padding: 200 }
    );
    const output = await updateBuffer(input, { title: 'Longer title' }, { padding: 1 });
    expect(audioStart(output)).toBe(audioStart(input));
    expect(bodyOf(output, 'CHAP')).toEqual(bodyOf(input, 'CHAP'));
  });

  it('accounts for padding which is added', async () => {
    const input = file(start => [frame('ASPI', aspi(start))]);
    const output = await updateBuffer(input, { title: 'Title' }, { padding: 500 });
    expect(bodyOf(output, 'ASPI')).toEqual(aspi(audioStart(output)));
  });

  it('corrects an unsynchronised frame with a data length indicator', async () => {
    const input = file(start => {
      const body = chap(start, none);
      const unsynchronised = Buffer.from([...body].flatMap(byte => (byte === 0xff ? [byte, 0] : [byte])));
      const length = Buffer.alloc(4);
      UINT32SYNCSAFE.put(length, 0, body.length);
      return [frame('CHAP', Buffer.concat([length, unsynchronised]), 3)];
    });
    const output = await updateBuffer(input, { title: 'Title' });
    expect(bodyOf(output, 'CHAP')).toEqual(chap(audioStart(output), none));
  });

  it('corrects the offsets when successive tags are merged', async () => {
    const make = (start: number) =>
      Buffer.concat([tag([title('Title'), frame('CHAP', chap(start, start + 417))]), tag([title('Second')])]);
    const input = Buffer.concat([make(make(0).length), audio]);
    const output = await updateBuffer(input, { artist: 'Artist' });
    const start = audioStart(output);
    expect(Buffer.from(output.subarray(start))).toEqual(audio);
    expect(chapOffsets(output)).toEqual([start, start + 417]);
  });

  it('keeps a frame which is too short to hold offsets', async () => {
    const short = Buffer.from('chp0\0\0\0\0\0');
    const input = file(() => [frame('CHAP', short), frame('ASPI', Buffer.of(1))]);
    const output = await updateBuffer(input, { title: 'Title' });
    expect(bodyOf(output, 'CHAP')).toEqual(short);
    expect(bodyOf(output, 'ASPI')).toEqual(Buffer.of(1));
  });

  it('keeps, replaces or removes a chapter frame which cannot be decoded', async () => {
    const input = file(() => [frame('CHAP', Buffer.of(1), 1)]);
    expect(bodyOf(await updateBuffer(input, { title: 'Title' }), 'CHAP')).toEqual(Buffer.of(1));
    const chapters = [{ id: 'chp0', title: 'Chapter', start: 0, end: 1 }];
    expect(chapOffsets(await updateBuffer(input, { chapters }))).toEqual([none, none]);
    expect(Buffer.from(await updateBuffer(input, { chapters: null })).includes('CHAP')).toBe(false);
  });

  it.each(['CHAP', 'ASPI'])('keeps a %s frame of a data length indicator only', async id => {
    const input = file(() => [frame(id, Buffer.alloc(4), 1)]);
    const output = await updateBuffer(input, { title: 'Title' });
    expect(bodyOf(output, id)).toEqual(Buffer.alloc(4));
    // The tag which is written can be updated
    const again = await updateBuffer(output, { title: 'New title' });
    expect(bodyOf(again, 'TIT2')).toEqual(Buffer.from('\x03New title'));
    expect(bodyOf(again, id)).toEqual(Buffer.alloc(4));
  });

  it('writes a raw frame of the caller as it is', async () => {
    const input = file(start => [frame('ASPI', aspi(start))]);
    const output = await updateBuffer(input, { title: 'Title', native: { ASPI: aspi(1234) } });
    expect(bodyOf(output, 'ASPI')).toEqual(aspi(1234));
  });

  it('refuses to move the audio under offsets it cannot read', async () => {
    const input = file(start => [frame('CHAP', Buffer.concat([Buffer.of(1), chap(start, none)]), 0x40)]);
    await expect(updateBuffer(input, { title: 'Title' })).rejects.toThrow('Cannot correct the byte offsets');
  });

  describe.each([3, 4])('replaceId3 of an ID3v2.%i tag', version => {
    const input = file(
      start => [title('Some title', version), frame('CHAP', chap(start + 417, start + 834), 0, version)],
      version
    );

    it.each([3, 4] as const)('keeps the offsets of the chapters in ID3v2.%i', async id3Version => {
      const { common } = await parseBuffer(input);
      const chapters = common.chapters?.map(chapter => ({ ...chapter, title: 'New chapter title' }));
      const output = await updateBuffer(input, { ...common, chapters }, { replaceId3: true, id3Version });
      const start = audioStart(output);
      expect(start).not.toBe(audioStart(input));
      expect(chapOffsets(output)).toEqual([start + 417, start + 834]);
    });

    it('gives no offsets for a chapter whose times changed', async () => {
      const chapters = [{ id: 'chp0', title: 'Chapter', start: 0.5, end: 1 }];
      const output = await updateBuffer(input, { chapters }, { replaceId3: true });
      expect(chapOffsets(output)).toEqual([none, none]);
    });
  });

  it('keeps the offsets of a chapter which is edited', async () => {
    const input = file(start => [frame('CHAP', chap(start + 417, none))]);
    const chapters = [
      { id: 'chp0', title: 'New title', start: 0, end: 1 },
      { id: 'chp1', title: 'New chapter', start: 1, end: 2 }
    ];
    const output = await updateBuffer(input, { chapters });
    expect(chapOffsets(output)).toEqual([audioStart(output) + 417, none]);
    // The added chapter has none
    const second = output.subarray(Buffer.from(output).lastIndexOf('CHAP', undefined, 'latin1'));
    expect(Buffer.from(second).readUInt32BE(10 + 13)).toBe(none);
  });

  it('replaceId3 carries ASPI', async () => {
    const input = file(start => [title('Some title'), frame('ASPI', aspi(start))]);
    const output = await updateBuffer(input, { title: 'A considerably longer title' }, { replaceId3: true });
    expect(audioStart(output)).not.toBe(audioStart(input));
    expect(bodyOf(output, 'ASPI')).toEqual(aspi(audioStart(output)));
  });

  describe('WAV', () => {
    const chunk = (id: string, data: Uint8Array) => {
      const header = Buffer.alloc(8);
      header.write(id, 'latin1');
      header.writeUInt32LE(data.length, 4);
      return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
    };
    const format = Buffer.from('0100010044ac00008858010002001000', 'hex');
    const wav = (make: (start: number) => Buffer[], before: boolean) => {
      const build = (start: number) => {
        const id3 = chunk('id3 ', tag(make(start)));
        const data = chunk('data', Buffer.alloc(2000, 1));
        const chunks = Buffer.concat([chunk('fmt ', format), ...(before ? [id3, data] : [data, id3])]);
        const header = Buffer.from('RIFF\0\0\0\0WAVE', 'latin1');
        header.writeUInt32LE(4 + chunks.length, 4);
        return Buffer.concat([header, chunks]);
      };
      return build(dataStart(build(0)));
    };
    const dataStart = (data: Uint8Array) => Buffer.from(data).indexOf('data', 0, 'latin1') + 8;
    /** A body in the ID3 chunk of a WAV file */
    const wavBody = (data: Uint8Array, id: string) =>
      bodyOf(data.subarray(Buffer.from(data).indexOf('ID3', 0, 'latin1')), id);

    it.each([
      ['before', true, false],
      ['before', true, true],
      ['behind', false, false],
      ['behind', false, true]
    ] as const)(
      'keeps the offsets of an ID3 chunk %s the audio (%s), replaceId3: %s',
      async (_name, before, replaceId3) => {
        const input = wav(start => [frame('CHAP', chap(start + 100, none)), frame('ASPI', aspi(start))], before);
        const { common } = await parseBuffer(input);
        const output = await updateBuffer(input, { ...common, title: 'Title' }, { replaceId3 });
        const start = dataStart(output);
        expect(start !== dataStart(input)).toBe(before);
        expect(wavBody(output, 'CHAP').readUInt32BE(13)).toBe(start + 100);
        expect(wavBody(output, 'CHAP').readUInt32BE(17)).toBe(none);
        expect(wavBody(output, 'ASPI')).toEqual(aspi(start));
      }
    );
  });
});
