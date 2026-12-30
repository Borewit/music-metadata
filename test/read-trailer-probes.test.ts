import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { EndOfStreamError, fromBuffer } from 'strtok3';
import { TagFooter } from '../lib/apev2/APEv2Token.js';
import { parseFromTokenizer, scanAppendingHeaders } from '../lib/core.js';
import { hasID3v1Header, isID3v1Header } from '../lib/id3v1/ID3v1Header.js';
import { parseFile } from '../lib/index.js';
import type { IOptions, IPrivateOptions } from '../lib/type.js';
import { samplePath } from './helpers/util.js';

function apeFooter(isHeader = false): Buffer {
  const footer = Buffer.alloc(32);
  footer.write('APETAGEX');
  footer.writeUInt32LE(2000, 8);
  footer.writeUInt32LE(32, 12);
  footer.writeUInt32LE(isHeader ? 0x20000000 : 0, 20);
  return footer;
}

function id3v1(): Buffer {
  const tag = Buffer.alloc(128);
  tag.write('TAGTrailer title');
  return tag;
}

describe('Seekable trailer probes', () => {
  it.each([0, 1, 31, 32])('clears stale discovery without reading a %i-byte input', async size => {
    const tokenizer = fromBuffer(Buffer.alloc(size));
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const options: IPrivateOptions = {
      hasID3v1: true,
      apeHeader: { footer: TagFooter.get(apeFooter(), 0), offset: 0 }
    };

    await scanAppendingHeaders(tokenizer, options);

    expect(options.hasID3v1).toBe(false);
    expect(options.apeHeader).toBeUndefined();
    expect(tokenizer.position).toBe(0);
    expect(peek).not.toHaveBeenCalled();
  });

  it('takes a 131-byte APEv2 tag for APEv2, not for an ID3v1 tag', async () => {
    // Header, 67 bytes of items and footer: the 'TAG' of the header's 'APETAGEX' is 128 bytes before the end
    const footer = apeFooter();
    footer.writeUInt32LE(99, 12);
    const data = Buffer.concat([Buffer.alloc(200), apeFooter(true), Buffer.alloc(67), footer]);
    expect(isID3v1Header(data, data.length - 128)).toBe(true);
    const options: IPrivateOptions = {};

    await scanAppendingHeaders(fromBuffer(data), options);

    expect(options.hasID3v1).toBe(false);
    expect(options.apeHeader?.offset).toBe(data.length - 99);
  });

  it('allows omitted private options', async () => {
    const tokenizer = fromBuffer(Buffer.alloc(32));
    await expect(scanAppendingHeaders(tokenizer)).resolves.toBeUndefined();
  });

  it.each([33, 127, 128, 143, 159, 160, 256])('uses one bounded peek for an untagged %i-byte input', async size => {
    const tokenizer = fromBuffer(Buffer.alloc(size));
    tokenizer.setPosition(7);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const read = vi.spyOn(tokenizer, 'readBuffer');
    const options: IPrivateOptions = {};

    await scanAppendingHeaders(tokenizer, options);

    expect(options).toEqual({ hasID3v1: false, apeHeader: undefined });
    expect(tokenizer.position).toBe(7);
    expect(peek).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), { position: Math.max(0, size - 160) });
    expect(peek.mock.calls[0][0].length).toBe(Math.min(size, 160));
    expect(read).not.toHaveBeenCalled();
  });

  it.each([0, 14, 15, 32])('detects ID3v1 with only %i preceding bytes', async prefix => {
    const tokenizer = fromBuffer(Buffer.concat([Buffer.alloc(prefix), id3v1()]));
    tokenizer.setPosition(7);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const options: IPrivateOptions = {};

    await scanAppendingHeaders(tokenizer, options);

    expect(options).toEqual({ hasID3v1: true, apeHeader: undefined });
    expect(tokenizer.position).toBe(7);
    expect(peek).toHaveBeenCalledTimes(1);
  });

  for (const isHeader of [false, true]) {
    for (const tagged of [false, true]) {
      it(`reuses the initial peek for APE ${isHeader ? 'headers' : 'footers'} (ID3v1=${tagged})`, async () => {
        const footer = apeFooter(isHeader);
        const tokenizer = fromBuffer(Buffer.concat([Buffer.alloc(64), footer, ...(tagged ? [id3v1()] : [])]));
        tokenizer.setPosition(7);
        const peek = vi.spyOn(tokenizer, 'peekBuffer');
        const options: IPrivateOptions = {};

        await scanAppendingHeaders(tokenizer, options);

        expect(options.hasID3v1).toBe(tagged);
        expect(options.apeHeader).toEqual({ footer: TagFooter.get(footer, 0), offset: isHeader ? 96 : 64 });
        expect(tokenizer.position).toBe(7);
        expect(peek).toHaveBeenCalledTimes(1);
      });
    }
  }

  it.each([0, 20, 200])('finds the APE footer before a %i-byte Lyrics3 body with one extra peek', async length => {
    const footer = apeFooter();
    const lyrics = Buffer.concat([Buffer.alloc(length), Buffer.from(`${length.toString().padStart(6, '0')}LYRICS200`)]);
    const tokenizer = fromBuffer(Buffer.concat([Buffer.alloc(64), footer, lyrics, id3v1()]));
    tokenizer.setPosition(7);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const options: IPrivateOptions = {};

    await scanAppendingHeaders(tokenizer, options);

    expect(options).toEqual({ hasID3v1: true, apeHeader: { footer: TagFooter.get(footer, 0), offset: 64 } });
    expect(tokenizer.position).toBe(7);
    expect(peek).toHaveBeenCalledTimes(2);
    expect(peek.mock.calls[0][0].length).toBe(160);
    expect(peek.mock.calls[1]).toEqual([new Uint8Array(footer), { position: 64 }]);
  });

  it.each(['broken', '999999'])('does not probe an invalid Lyrics3 offset (%s)', async length => {
    const tokenizer = fromBuffer(
      Buffer.concat([Buffer.alloc(64), apeFooter(), Buffer.from(`${length}LYRICS200`), id3v1()])
    );
    tokenizer.setPosition(7);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const options: IPrivateOptions = {};

    await scanAppendingHeaders(tokenizer, options);

    expect(options).toEqual({ hasID3v1: true, apeHeader: undefined });
    expect(tokenizer.position).toBe(7);
    expect(peek).toHaveBeenCalledTimes(1);
  });

  it('propagates a failed initial peek without moving the tokenizer or retaining stale discovery', async () => {
    const tokenizer = fromBuffer(Buffer.alloc(256));
    tokenizer.setPosition(7);
    const error = new Error('Transport failure');
    vi.spyOn(tokenizer, 'peekBuffer').mockRejectedValueOnce(error);
    const options: IPrivateOptions = {
      hasID3v1: true,
      apeHeader: { footer: TagFooter.get(apeFooter(), 0), offset: 0 }
    };

    await expect(scanAppendingHeaders(tokenizer, options)).rejects.toBe(error);

    expect(options).toEqual({ hasID3v1: false, apeHeader: undefined });
    expect(tokenizer.position).toBe(7);
  });

  it('propagates a failed Lyrics3 fallback peek without moving the tokenizer', async () => {
    const tokenizer = fromBuffer(
      Buffer.concat([Buffer.alloc(64), apeFooter(), Buffer.from('000000LYRICS200'), id3v1()])
    );
    tokenizer.setPosition(7);
    const peek = tokenizer.peekBuffer.bind(tokenizer);
    vi.spyOn(tokenizer, 'peekBuffer').mockImplementationOnce(peek).mockRejectedValueOnce(new EndOfStreamError());
    const options: IPrivateOptions = {};

    await expect(scanAppendingHeaders(tokenizer, options)).rejects.toThrow(EndOfStreamError);

    expect(options).toEqual({ hasID3v1: true, apeHeader: undefined });
    expect(tokenizer.position).toBe(7);
  });
});

describe('ID3v1 header probe', () => {
  it.each([0, 127])('does not read inputs shorter than ID3v1 (%i bytes)', async size => {
    const tokenizer = fromBuffer(Buffer.alloc(size));
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    expect(await hasID3v1Header(tokenizer)).toBe(false);
    expect(peek).not.toHaveBeenCalled();
  });

  it.each([false, true])('peeks only the signature and preserves position (ID3v1=%s)', async tagged => {
    const tokenizer = fromBuffer(Buffer.concat([Buffer.alloc(64), tagged ? id3v1() : Buffer.alloc(128)]));
    tokenizer.setPosition(7);
    const peek = vi.spyOn(tokenizer, 'peekBuffer');
    const read = vi.spyOn(tokenizer, 'readBuffer');

    expect(await hasID3v1Header(tokenizer)).toBe(tagged);
    expect(tokenizer.position).toBe(7);
    expect(peek).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array), { position: 64 });
    expect(peek.mock.calls[0][0].length).toBe(3);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['', 'T', 'TA', 'TAX', 'TXG', 'XAG'])('rejects incomplete or mismatching signatures (%s)', signature => {
    expect(isID3v1Header(Buffer.from(signature), 0)).toBe(false);
  });

  it('checks the supplied signature offset', () => {
    const bytes = Buffer.from('xTAG');
    expect(isID3v1Header(bytes, 0)).toBe(false);
    expect(isID3v1Header(bytes, 1)).toBe(true);
  });
});

describe('Trailing tag scan while parsing', () => {
  const samples = samplePath;

  /** Parse a sample from a random-access tokenizer and count the 160-byte peeks of the trailing tag scan. */
  async function tailScans(file: string, options: IOptions = {}): Promise<number> {
    const data = await readFile(path.join(samples, file));
    const tokenizer = fromBuffer(data);
    let scans = 0;
    for (const method of ['peekBuffer', 'readBuffer'] as const) {
      const original = tokenizer[method].bind(tokenizer);
      vi.spyOn(tokenizer, method).mockImplementation((buffer, readOptions) => {
        if ((readOptions?.position ?? tokenizer.position) === data.length - 160 && buffer.length === 160) {
          ++scans;
        }
        return original(buffer, readOptions);
      });
    }
    await parseFromTokenizer(tokenizer, options);
    return scans;
  }

  it.each(['mp4/aac-faststart.m4a', 'matroska/02 - Poxfil - Solid Ground (5 sec).mka'])(
    'does not look for ID3v1 or APEv2 tags at the end of %s',
    async file => {
      expect(await tailScans(file)).toBe(0);
    }
  );

  it('does not look for ID3v1 or APEv2 tags at the end once other tags were found', async () => {
    // The Info header tells the duration
    expect(await tailScans('mp3/04-Strawberry.mp3', { duration: false })).toBe(0);
  });

  it('finds the end of the audio without includePostHeaders when the duration follows from the file size', async () => {
    const file = 'mp3/regress-GH-56.mp3';
    const all = await parseFile(path.join(samples, file), { includePostHeaders: true });
    const { format, native } = await parseFile(path.join(samples, file), {});
    expect(all.native.APEv2).toBeDefined();
    expect(native.APEv2).toBeUndefined();
    expect(format.duration).toBe(all.format.duration);
    expect(format.bitrate).toBe(all.format.bitrate);
    expect(await tailScans(file, {})).toBe(1);
  });

  it('still looks for trailing tags when no other tags were found', async () => {
    const data = await readFile(path.join(samples, 'mp3/id3v1_Blood_Sugar.mp3'));
    const { common } = await parseFromTokenizer(fromBuffer(data), {});
    expect(common.title).toBe('Blood Sugar');
  });

  it('rejects when the trailing tag scan fails without includePostHeaders', async () => {
    const data = await readFile(path.join(samples, 'mp3/silence-2s-16000 [no-tags].CBR-128.mp3'));
    const tokenizer = fromBuffer(data);
    const peekBuffer = tokenizer.peekBuffer.bind(tokenizer);
    vi.spyOn(tokenizer, 'peekBuffer').mockImplementation((buffer, readOptions) =>
      readOptions?.position === data.length - 160
        ? Promise.reject(new EndOfStreamError())
        : peekBuffer(buffer, readOptions)
    );
    await expect(parseFromTokenizer(tokenizer, {})).rejects.toThrow(EndOfStreamError);
  });

  it('reads trailing tags of an MPEG file with includePostHeaders', async () => {
    expect(await tailScans('mp3/04-Strawberry.mp3', { includePostHeaders: true })).toBe(1);
  });
});
