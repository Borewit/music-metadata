import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import { DsdiffContentParseError } from '../lib/dsdiff/DsdiffParser.js';
import * as mm from '../lib/index.js';
import { UnexpectedFileContentError } from '../lib/index.js';
import { dff, dffChunk } from './helpers/dsdiff-util.js';
import { samplePath } from './helpers/util.js';

describe('Parse Philips DSDIFF', () => {
  const dsdiffamplePath = path.join(samplePath, 'dsdiff');

  it('parse: DSD64.dff', async () => {
    const filePath = path.join(dsdiffamplePath, 'DSD64.dff');

    const { format, common } = await mm.parseFile(filePath, { duration: false });

    // format chunk information
    expect(format.container).toBe('DSDIFF/DSD');
    expect(format.lossless).toStrictEqual(true);
    expect(format.tagTypes).toStrictEqual(['ID3v2.3']);
    expect(format.numberOfChannels, 'format.numberOfChannels').toStrictEqual(2);
    expect(format.bitsPerSample, 'format.bitsPerSample').toStrictEqual(1);
    expect(format.sampleRate, 'format.sampleRate [Hz]').toStrictEqual(2822400);
    expect(format.numberOfSamples, 'format.numberOfSamples').toStrictEqual(300800);
    expect(format.duration, 'format.duration').toStrictEqual(300800 / 2822400);
    expect(format.bitrate, 'format.bitrate').toStrictEqual(5644800);
    expect(format.tagTypes, 'TAG headers').toStrictEqual(['ID3v2.3']);

    // ID3v2 chunk information
    expect(common.artist, 'common.artist').toBe('CANTUS (Tove Ramlo-Ystad) & Frode Fjellheim');
    expect(common.title, 'common.title').toBe('Kyrie');
    expect(common.album, 'common.album').toBe('SPES');
    expect(common.genres, 'common.genre').toStrictEqual(['Choral']);
    expect(common.trackNumber, 'common.track').toStrictEqual(4);
  });

  // DSDIFF 1.5, sections 3.2 and 3.4: http://www.sonicstudio.com/pdf/dsd/DSDIFF_1.5_Spec.pdf
  describe('DST compression', () => {
    const chunk = (id: string, ...payload: Buffer[]) => {
      const data = Buffer.concat(payload);
      return dffChunk(id, BigInt(data.length), Buffer.concat([data, Buffer.alloc(data.length % 2)]));
    };
    const uint32 = (value: number) => Buffer.from([value >>> 24, value >>> 16, value >>> 8, value]);
    const uint16 = (value: number) => Buffer.from([value >>> 8, value]);

    /** A stereo DSD64 file with the given chunks in its DST Sound Data Chunk */
    const dstFile = (...soundData: Buffer[]) =>
      dff(
        Buffer.concat([
          chunk('FVER', uint32(0x01050000)),
          chunk(
            'PROP',
            Buffer.from('SND '),
            chunk('FS  ', uint32(2822400)),
            chunk('CHNL', uint16(2), Buffer.from('SLFTSRGT')),
            chunk('CMPR', Buffer.from('DST \x0bDST Encoded'))
          ),
          chunk('DST ', ...soundData)
        ])
      );
    const frames = Array.from({ length: 6 }, (_, index) => chunk('DSTF', Buffer.alloc(1001 + index, 0x55)));

    it.each([
      ['a terminating zero', 'DSD ', 'not compressed\0', 'dsd_msbf', 'not compressed'],
      ['padding spaces', 'DST ', 'DST Encoded   ', 'dst', 'DST Encoded']
    ])('reads a compression name with %s counted in its length', async (_name, id, name, codec, description) => {
      const file = dff(
        Buffer.concat([
          chunk('FVER', uint32(0x01050000)),
          chunk(
            'PROP',
            Buffer.from('SND '),
            chunk('FS  ', uint32(2822400)),
            chunk('CHNL', uint16(1), Buffer.from('C   ')),
            chunk('CMPR', Buffer.from(id), Buffer.from([name.length]), Buffer.from(name, 'latin1'))
          )
        ])
      );
      const { format } = await mm.parseBuffer(file, 'audio/dsd');
      expect(format.audioCodec).toEqual({ name: codec, id, description });
    });

    it('reads the duration from the frame information', async () => {
      const { format } = await mm.parseBuffer(dstFile(chunk('FRTE', uint32(6), uint16(75)), ...frames), 'audio/dsd');
      expect(format.container).toBe('DSDIFF/DSD');
      expect(format.audioCodec).toEqual({ name: 'dst', id: 'DST ', description: 'DST Encoded' });
      expect(format.lossless).toBe(true);
      expect(format.duration).toBe(6 / 75);
      expect(format.numberOfSamples).toBe((6 * 2822400) / 75);
      const soundDataSize = 18 + frames.reduce((sum, frame) => sum + frame.length, 0);
      expect(format.bitrate).toBe((soundDataSize * 8) / (6 / 75));
    });

    it.each([
      ['no chunks', []],
      ['no frames', [chunk('FRTE', uint32(0), uint16(75))]],
      ['no frame rate', [chunk('FRTE', uint32(6), uint16(0)), ...frames]],
      ['no frame information', frames]
    ])('gives no duration with %s', async (_name, soundData) => {
      const { format } = await mm.parseBuffer(dstFile(...soundData), 'audio/dsd');
      expect(format.sampleRate).toBe(2822400);
      expect(format.duration).toBeUndefined();
      expect(format.bitrate).toBeUndefined();
    });

    it('rejects frame information which exceeds the sound data', async () => {
      await expect(mm.parseBuffer(dstFile(dffChunk('FRTE', 7n, Buffer.alloc(6))), 'audio/dsd')).rejects.toThrowError(
        DsdiffContentParseError
      );
    });
  });

  describe('DSDIFF chunk lengths (GHSA-5pwx-m48f-hw27)', () => {
    const poc = dff(dffChunk('ID3 ', 0x7fffffffffffffffn), 256n);

    it('rejects the exact 28-byte advisory PoC through all public input APIs', async () => {
      expect(poc).toHaveLength(28);
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-dsdiff-'));
      const filePath = path.join(directory, 'poc.dff');
      try {
        await writeFile(filePath, poc);
        for (const parse of [
          () => mm.parseBuffer(poc, 'audio/dsd'),
          () => mm.parseFile(filePath),
          () => mm.parseStream(Readable.from([poc], { objectMode: false }), 'audio/dsd'),
          () => mm.parseWebStream(new Blob([Uint8Array.from(poc)]).stream(), 'audio/dsd'),
          () => mm.parseBlob(new Blob([Uint8Array.from(poc)], { type: 'audio/dsd' }))
        ]) {
          await expect(parse()).rejects.toThrowError(DsdiffContentParseError);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    for (const chunkID of ['ID3 ', 'PROP', 'DSD ', 'JUNK']) {
      for (const size of [-1n, 0x20000000000000n, 0x7fffffffffffffffn]) {
        it(`validates the signed 64-bit ${chunkID} size ${size} on unknown-size streams`, async () => {
          const sample = dff(dffChunk(chunkID, size), 256n);
          await expect(
            mm.parseStream(Readable.from([sample], { objectMode: false }), 'audio/dsd')
          ).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof DsdiffContentParseError &&
              expect.stringContaining('Invalid chunk size').asymmetricMatch(error.message)
          });
        });
      }
    }

    for (const size of [2n * 1024n ** 3n, 4n * 1024n ** 3n]) {
      it(`rejects an ID3 payload of ${size} bytes inside a matching declared container before allocation`, async () => {
        const sample = dff(dffChunk('ID3 ', size), size + 16n);
        const tokenizer = await fromStream(Readable.from([sample], { objectMode: false }), {
          fileInfo: { mimeType: 'audio/dsd' }
        });
        const originalReadToken = tokenizer.readToken.bind(tokenizer);
        tokenizer.readToken = (token, position) => {
          expect(token.len, 'reject attacker-sized tokens before the tokenizer allocates').toBeLessThanOrEqual(
            64 * 1024
          );
          return originalReadToken(token, position);
        };
        const originalReadBuffer = tokenizer.readBuffer.bind(tokenizer);
        tokenizer.readBuffer = (buffer, options) => {
          expect(buffer.length).toBeLessThanOrEqual(64 * 1024);
          return originalReadBuffer(buffer, options);
        };
        try {
          await expect(mm.parseFromTokenizer(tokenizer)).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof UnexpectedFileContentError &&
              expect.stringContaining('allocation limit').asymmetricMatch(error.message)
          });
        } finally {
          await tokenizer.close();
        }
      });
    }

    it('checks a nested sound-property chunk against its PROP boundary', async () => {
      const prop = dffChunk('PROP', 16n, Buffer.concat([Buffer.from('SND '), dffChunk('CHNL', 1024n)]));
      await expect(mm.parseBuffer(dff(prop), 'audio/dsd')).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof DsdiffContentParseError &&
          expect.stringContaining('exceeds its enclosing chunk').asymmetricMatch(error.message)
      });
    });

    it('rejects a short fixed-field chunk even when bytes follow it', async () => {
      const prop = dffChunk('PROP', 16n, Buffer.concat([Buffer.from('SND '), dffChunk('FS  ', 0n)]));
      await expect(mm.parseBuffer(dff(prop), 'audio/dsd')).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof DsdiffContentParseError &&
          expect.stringContaining('too small').asymmetricMatch(error.message)
      });
    });

    for (const [id, payload] of [
      ['ABSS', Buffer.alloc(7)],
      ['LSCO', Buffer.alloc(1)],
      ['CMPR', Buffer.from('DSD ')],
      ['CMPR', Buffer.from([0x44, 0x53, 0x44, 0x20, 3, 0x61])]
    ] as const) {
      it(`rejects a ${payload.length}-byte ${id} sound property before reading past its boundary`, async () => {
        const soundProperty = dffChunk(id, BigInt(payload.length), payload);
        const propPayload = Buffer.concat([
          Buffer.from('SND '),
          soundProperty,
          Buffer.alloc(payload.length & 1),
          dffChunk('FS  ', 4n, Buffer.alloc(4))
        ]);
        await expect(
          mm.parseBuffer(dff(dffChunk('PROP', BigInt(propPayload.length), propPayload)), 'audio/dsd')
        ).rejects.toThrowError({
          asymmetricMatch: (error: Error) =>
            error instanceof DsdiffContentParseError &&
            expect.stringContaining(`Chunk ${id} is too small`).asymmetricMatch(error.message)
        });
      });
    }

    it('preserves alignment after optional, padded and unknown sound properties', async () => {
      const sampleRate = Buffer.alloc(4);
      sampleRate.writeUInt32BE(2822400);
      const propPayload = Buffer.concat([
        Buffer.from('SND '),
        dffChunk('ABSS', 10n, Buffer.from([0, 1, 2, 3, 0, 0, 0, 4, 0xff, 0xff])),
        dffChunk('LSCO', 2n, Buffer.from([0, 1])),
        dffChunk('JUNK', 3n, Buffer.from([42, 43, 44, 0])),
        dffChunk('CHNL', 6n, Buffer.concat([Buffer.from([0, 1]), Buffer.from('C   ')])),
        dffChunk('CMPR', 8n, Buffer.concat([Buffer.from('DSD '), Buffer.from([3]), Buffer.from('raw')])),
        dffChunk('FS  ', 4n, sampleRate)
      ]);
      const sample = dff(
        Buffer.concat([
          dffChunk('PROP', BigInt(propPayload.length), propPayload),
          dffChunk('DSD ', 16n, Buffer.alloc(16))
        ])
      );
      const metadata = await mm.parseBuffer(sample, 'audio/dsd');
      expect(metadata.format.sampleRate).toBe(2822400);
      expect(metadata.format.numberOfChannels).toBe(1);
      expect(metadata.format.bitsPerSample).toBe(1);
      expect(metadata.format.audioCodec).toEqual({ name: 'dsd_msbf', id: 'DSD ', description: 'raw' });
      expect(metadata.format.numberOfSamples).toBe(128);
      expect(metadata.format.duration).toBe(128 / 2822400);
      expect(metadata.format.bitrate).toBe(2822400);
    });

    it('rejects an incomplete sound-property header', async () => {
      const prop = dffChunk('PROP', 5n, Buffer.concat([Buffer.from('SND '), Buffer.from([0, 0])]));
      await expect(mm.parseBuffer(dff(prop), 'audio/dsd')).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof DsdiffContentParseError &&
          expect.stringContaining('Incomplete sound-property chunk header').asymmetricMatch(error.message)
      });
    });

    for (const [name, sample] of [
      ['audio payload', dff(dffChunk('DSD ', 4n, Buffer.from([42])), 20n)],
      ['padding byte', dff(dffChunk('JUNK', 1n, Buffer.from([42])), 18n)]
    ] as const) {
      it(`rejects a truncated skipped ${name} on an unknown-size stream`, async () => {
        await expect(mm.parseStream(Readable.from([sample], { objectMode: false }), 'audio/dsd')).rejects.toThrowError(
          EndOfStreamError
        );
      });

      it(`rejects a short ${name} skip returned by a custom tokenizer`, async () => {
        const tokenizer = await fromStream(Readable.from([sample], { objectMode: false }), {
          fileInfo: { mimeType: 'audio/dsd' }
        });
        tokenizer.ignore = length => tokenizer.readBuffer(new Uint8Array(length), { mayBeLess: true });
        try {
          await expect(mm.parseFromTokenizer(tokenizer)).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof DsdiffContentParseError &&
              expect.stringContaining('Unexpected end of chunk').asymmetricMatch(error.message)
          });
        } finally {
          await tokenizer.close();
        }
      });
    }

    it('does not apply the metadata cap to skipped audio payloads', async () => {
      const sample = dff(dffChunk('DSD ', 128n, Buffer.alloc(128)));
      const metadata = await mm.parseBuffer(sample, 'audio/dsd', { maxMemoryAllocation: 64 });
      expect(metadata.format.container).toBe('DSDIFF/DSD');
    });

    for (const streamed of [false, true]) {
      it(`leaves the source open after nested chunk traversal (stream=${streamed})`, async () => {
        const prop = Buffer.concat([Buffer.from('SND '), dffChunk('JUNK', 1n, Buffer.from([42, 0]))]);
        const sample = dff(dffChunk('PROP', BigInt(prop.length), prop));
        const data = Buffer.concat([sample, Buffer.from([99])]);
        const tokenizer = streamed ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
        tokenizer.fileInfo.mimeType = 'audio/dsd';
        let closed = false;
        const close = tokenizer.close.bind(tokenizer);
        tokenizer.close = async () => {
          closed = true;
          await close();
        };
        try {
          await mm.parseFromTokenizer(tokenizer);
          expect(closed).toBe(false);
          expect(tokenizer.position).toBe(sample.length);
          const following = new Uint8Array(1);
          await tokenizer.readBuffer(following);
          expect(following[0]).toBe(99);
        } finally {
          await tokenizer.close();
        }
      });
    }

    it('preserves tolerance of an incomplete final top-level header', async () => {
      const sample = dff(Buffer.alloc(2));
      await mm.parseBuffer(sample, 'audio/dsd');
    });

    it('handles odd-sized chunk padding before the next chunk', async () => {
      const sample = dff(
        Buffer.concat([dffChunk('JUNK', 1n, Buffer.from([1, 0])), dffChunk('FVER', 4n, Buffer.alloc(4))])
      );
      const metadata = await mm.parseBuffer(sample, 'audio/dsd');
      expect(metadata.format.container).toBe('DSDIFF/DSD');
    });
  });
});
