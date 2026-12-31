import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EndOfStreamError, fromBuffer, fromStream } from 'strtok3';
import * as mm from '../lib/index.js';
import { Atom } from '../lib/mp4/Atom.js';
import { Header, MdhdAtom, Mp4ContentError, MvhdAtom, StszAtom, TrackHeaderAtom } from '../lib/mp4/AtomToken.js';
import { type IMediaDataTrack, MediaDataTracks } from '../lib/mp4/MediaDataTracks.js';
import { MP4Parser } from '../lib/mp4/MP4Parser.js';
import { Parsers } from './helpers/metadata-parsers.js';
import { box } from './helpers/mp4-boxes.js';
import { samplePath } from './helpers/util.js';

const mp4Samples = path.join(samplePath, 'mp4');

describe('MPEG-4 atoms and limits', () => {
  describe('shared timing header layouts', () => {
    for (const version of [0, 1, 2]) {
      it(`preserves timing and trailing fields for version ${version} at a nonzero offset`, () => {
        const off = 5;
        const wide = version === 1;
        const body = Buffer.alloc(7 + off + 112).subarray(7);
        body[off] = version;
        body.writeUIntBE(0x123456, off + 1, 3);
        if (wide) {
          body.writeBigUInt64BE(2082844801n, off + 4);
          body.writeBigUInt64BE(2082844802n, off + 12);
          body.writeUInt32BE(1000, off + 20);
          body.writeBigUInt64BE(3000n, off + 24);
        } else {
          body.writeUInt32BE(2082844801, off + 4);
          body.writeUInt32BE(2082844802, off + 8);
          body.writeUInt32BE(1000, off + 12);
          body.writeUInt32BE(3000, off + 16);
        }
        const tail = off + (wide ? 32 : 20);
        body.writeUInt32BE(65536, tail);
        body.writeUInt16BE(256, tail + 4);
        for (let i = 0; i < 7; ++i) {
          body.writeUInt32BE(i + 1, tail + 52 + i * 4);
        }
        const movie = new MvhdAtom(wide ? 112 : 100).get(body, off);
        expect(movie).toMatchObject({
          version,
          flags: 0x123456,
          timeScale: 1000,
          duration: 3000,
          preferredRate: 65536,
          preferredVolume: 256,
          previewTime: 1,
          previewDuration: 2,
          posterTime: 3,
          selectionTime: 4,
          selectionDuration: 5,
          currentTime: 6,
          nextTrackID: 7
        });
        expect(movie.creationTime.getTime()).toBe(1000);
        expect(movie.modificationTime.getTime()).toBe(2000);
        body.writeUInt16BE(123, tail);
        body.writeUInt16BE(456, tail + 2);
        const media = new MdhdAtom(wide ? 36 : 24);
        if (version === 2) {
          expect(() => media.get(body, off)).toThrow('Invalid mdhd version header');
        } else {
          expect(media.get(body, off)).toStrictEqual({
            version,
            flags: 0x123456,
            timeScale: 1000,
            duration: 3000,
            creationTime: movie.creationTime,
            modificationTime: movie.modificationTime,
            language: 123,
            quality: 456
          });
        }
      });
    }
  });

  describe('Sample-size aggregation', () => {
    function variableTable(count: number): Buffer {
      const payload = Buffer.alloc(12 + count * 4);
      payload.writeUInt32BE(count, 8);
      for (let index = 0; index < count; ++index) {
        payload.writeUInt32BE(index % 3, 12 + index * 4);
      }
      return payload;
    }

    it('rejects a truncated sample-size header before reading its fields', () => {
      const payload = Buffer.alloc(11);
      expect(() => new StszAtom(payload.length).get(payload, 0)).to.throw(
        Mp4ContentError,
        'Invalid stsz payload length'
      );
    });

    it('sums a large table without retaining individual sample sizes', () => {
      const payload = variableTable(300_000);
      const table = new StszAtom(payload.length).get(payload, 0);
      expect(table.totalSize).toBe(300_000);
      expect(table.numberOfEntries).toBe(300_000);
      expect(table.entries).toHaveLength(0);
    });

    it('keeps only the chapter prefix while summing the entire table at a nonzero offset', () => {
      const payload = variableTable(300_000);
      const table = new StszAtom(payload.length, 1000).get(Buffer.concat([Buffer.alloc(7), payload]), 7);
      expect(table.totalSize).toBe(300_000);
      expect(table.entries).toStrictEqual(Array.from({ length: 1000 }, (_, index) => index % 3));
    });

    it('retains exactly the requested prefix while summing the entire table', () => {
      const payload = variableTable(3);
      const table = new StszAtom(payload.length, 2).get(payload, 0);
      expect(table.entries).toStrictEqual([0, 1]);
      expect(table.totalSize).toBe(3);
    });

    it('leaves the total unknown when variable sample sizes are omitted', () => {
      const payload = Buffer.alloc(12);
      payload.writeUInt32BE(25, 8);
      const table = new StszAtom(payload.length).get(payload, 0);
      expect(table.totalSize).toBeUndefined();
      expect(table.numberOfEntries).toBe(25);
      expect(table.entries).toHaveLength(0);
    });

    it('calculates a constant-size total without expanding the sample count', () => {
      const payload = Buffer.alloc(12);
      payload.writeUInt32BE(500, 4);
      payload.writeUInt32BE(0xffffffff, 8);
      const table = new StszAtom(payload.length).get(payload, 0);
      expect(table.totalSize).toBe(500 * 0xffffffff);
      expect(table.entries).toHaveLength(0);
    });

    for (const delta of [-4, 4]) {
      it(`rejects a declared size table with ${delta} extra bytes in summary mode`, () => {
        const payload = variableTable(3);
        const malformed = Buffer.concat([payload, Buffer.alloc(4)]).subarray(0, payload.length + delta);
        expect(() => new StszAtom(malformed.length).get(malformed, 0)).to.throw(
          Mp4ContentError,
          'mismatch number-of-entries with remaining atom-length'
        );
      });
    }
  });

  describe('supports an extended atom header', () => {
    for (const parser of Parsers) {
      it(parser.description, async () => {
        const filePath = path.join(mp4Samples, 'issue-133.m4a');

        const { format } = await parser.parse(filePath, 'video/mp4');
        expect(format.container, 'format.container').toStrictEqual('M4A/mp42/isom');
        expect(format.audioCodec?.name, 'format.audioCodec.name').toStrictEqual('aac');
        expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
        expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);
      });
    }
  });

  // https://github.com/Borewit/music-metadata/issues/749
  it('handles a 0 length box', async () => {
    const filePath = path.join(mp4Samples, 'issue-749.m4a');

    // The stripped fixture is missing the last 16 bytes declared by moov/udta/meta.
    // Reject that truncation, then restore the tail to exercise its size-zero final box.
    await expect(mm.parseFile(filePath)).rejects.toThrow(/exceeds remaining bytes/);
    const buffer = Buffer.concat([fs.readFileSync(filePath), Buffer.alloc(16)]);
    const { format, common } = await mm.parseBuffer(buffer, 'audio/mp4');

    expect(format.container, 'format.container').toBe('M4A/mp42/isom');
    expect(format.audioCodec?.name, 'format.audioCodec.name').toBe('aac');
    expect(format.numberOfChannels, 'format.numberOfChannels').toBe(2);
    expect(format.sampleRate, 'format.sampleRate').toBe(48000);
    expect(format.bitsPerSample, 'format.bitsPerSample').toBe(16);
    expect(format.duration!, 'format.duration').closeTo(1563.16, 1 / 200);
    expect(format.hasAudio, 'format.hasAudio').toStrictEqual(true);
    expect(format.hasVideo, 'format.hasVideo').toStrictEqual(false);

    expect(common.title, 'common.title').toBe('S2E32 : Audio');
  });

  describe('Track Header (tkhd) atom', () => {
    const MAC_EPOCH_OFFSET = 2082844800; // seconds between 1904-01-01 and 1970-01-01

    // The entries a, b, c and d of the matrix, and the rotation for display, clockwise
    const matrices: [name: string, abcd: number[], rotation: number | undefined, uvw?: number[]][] = [
      ['no rotation', [1, 0, 0, 1], 0],
      ['a quarter turn', [0, 1, -1, 0], 90],
      ['a half turn', [-1, 0, 0, -1], 180],
      ['three quarter turns', [0, -1, 1, 0], 270],
      ['a mirror', [-1, 0, 0, 1], undefined],
      ['a mirror with a quarter turn', [0, 1, 1, 0], undefined],
      ['a scale', [2, 0, 0, 2], undefined],
      // u, v and w, as 2.30 fixed-point numbers
      ['a quarter turn with perspective', [0, 1, -1, 0], undefined, [0x100000, 0, 0x40000000]],
      ['a quarter turn with a scale in w', [0, 1, -1, 0], undefined, [0, 0, 0x20000000]]
    ];

    function writeMatrix(
      view: DataView,
      offset: number,
      [a, b, c, d]: number[],
      [u, v, w]: number[] = [0, 0, 0x40000000]
    ): void {
      [a * 65536, b * 65536, u, c * 65536, d * 65536, v, 0, 0, w].forEach((value, index) => {
        view.setInt32(offset + 4 * index, value);
      });
    }

    describe.each(matrices)('reads the rotation of %s', (_name, abcd, rotation, uvw) => {
      it.each([
        [0, 40],
        [1, 52]
      ])('from a version %s header', (version, matrixOffset) => {
        const buf = new Uint8Array(matrixOffset + 44);
        buf[0] = version;
        const view = new DataView(buf.buffer);
        writeMatrix(view, matrixOffset, abcd, uvw);
        view.setUint32(matrixOffset + 36, 640 * 65536);
        view.setUint32(matrixOffset + 40, 360 * 65536);
        const header = new TrackHeaderAtom(buf.length).get(buf, 0);
        expect(header.rotation).toBe(rotation);
        expect(header.displayWidth).toBe(640);
        expect(header.displayHeight).toBe(360);
      });

      it('in the video track of a file', async () => {
        const data = fs.readFileSync(path.join(mp4Samples, 'mp4-video.mp4'));
        const plain = (await mm.parseBuffer(data)).format.trackInfo.find(track => track.video);
        expect(plain?.video?.rotation, 'rotation of the sample as it is').toBeUndefined();
        const tkhd = data.indexOf('tkhd') + 4;
        expect(data[tkhd], 'version of the track header').toBe(0);
        writeMatrix(new DataView(data.buffer, data.byteOffset), tkhd + 40, abcd, uvw);
        const video = (await mm.parseBuffer(data)).format.trackInfo.find(track => track.video)?.video;
        // No rotation is not reported
        expect(video?.rotation).toBe(rotation || undefined);
        // The sizes are those of the picture as stored
        expect(video?.displayWidth).toBe(plain?.video?.displayWidth);
        expect(video?.displayHeight).toBe(plain?.video?.displayHeight);
      });
    });

    for (const [version, minimumLength] of [
      [0, 38],
      [1, 50]
    ]) {
      it(`rejects truncated version ${version} headers at every field boundary`, () => {
        for (let length = 0; length < minimumLength; ++length) {
          const buf = new Uint8Array(length);
          if (length > 0) {
            buf[0] = version;
          }
          expect(() => new TrackHeaderAtom(length).get(buf, 0)).to.throw(Mp4ContentError, 'Truncated tkhd header');
        }
      });

      it(`respects version ${version} atom and buffer boundaries at a nonzero offset`, () => {
        const off = 8;
        const buf = new Uint8Array(off + minimumLength + 8);
        buf[off] = version;
        new DataView(buf.buffer).setUint16(off + minimumLength - 2, 256);

        expect(new TrackHeaderAtom(minimumLength).get(buf, off).volume).toBe(256);
        expect(() => new TrackHeaderAtom(minimumLength - 1).get(buf, off)).to.throw(
          Mp4ContentError,
          'Truncated tkhd header'
        );
        expect(() => new TrackHeaderAtom(minimumLength).get(buf.subarray(0, off + minimumLength - 1), off)).to.throw(
          Mp4ContentError,
          'Truncated tkhd header'
        );
      });

      it(`rejects issue #2747 version ${version} through parseBuffer with a parse error`, async () => {
        for (const length of [0, 4, 30, minimumLength - 1]) {
          const body = Buffer.alloc(length);
          if (length > 0) {
            body[0] = version;
          }
          const buf = Buffer.concat([
            box('ftyp', Buffer.from('M4A \0\0\0\0M4A isom')),
            box('moov', box('trak', box('tkhd', body)))
          ]);

          await expect(mm.parseBuffer(buf, { mimeType: 'audio/mp4' })).rejects.toSatisfy(
            error => error instanceof mm.UnexpectedFileContentError && /Truncated tkhd header/.test(error.message)
          );
        }
      });
    }

    it('reads version 1 (64-bit) creation time, modification time, track ID and duration at the right offsets', () => {
      const buf = new Uint8Array(64);
      const view = new DataView(buf.buffer);
      buf[0] = 1; // version
      buf[3] = 0x07; // flags (track enabled, in movie, in preview)
      view.setBigUint64(4, BigInt(MAC_EPOCH_OFFSET + 1_500_000_000)); // creation time
      view.setBigUint64(12, BigInt(MAC_EPOCH_OFFSET + 1_600_000_000)); // modification time
      view.setUint32(20, 7); // track ID
      view.setBigUint64(28, BigInt(5_000_000_000)); // duration (exceeds 32 bits)

      const header = new TrackHeaderAtom(buf.length).get(buf, 0);

      expect(header.version, 'version').toBe(1);
      expect(header.trackId, 'trackId').toBe(7);
      expect(header.duration, 'duration').toBe(5_000_000_000);
      expect(header.creationTime.getTime(), 'creationTime').toBe(1_500_000_000 * 1000);
      expect(header.modificationTime.getTime(), 'modificationTime').toBe(1_600_000_000 * 1000);
    });

    it('reads version 0 (32-bit) track ID and duration', () => {
      const buf = new Uint8Array(64);
      const view = new DataView(buf.buffer);
      buf[0] = 0; // version
      buf[3] = 0x07; // flags
      view.setUint32(4, MAC_EPOCH_OFFSET + 1000); // creation time
      view.setUint32(8, MAC_EPOCH_OFFSET + 2000); // modification time
      view.setUint32(12, 3); // track ID
      view.setUint32(20, 12345); // duration

      const header = new TrackHeaderAtom(buf.length).get(buf, 0);

      expect(header.version, 'version').toBe(0);
      expect(header.trackId, 'trackId').toBe(3);
      expect(header.duration, 'duration').toBe(12345);
      expect(header.creationTime.getTime(), 'creationTime').toBe(1000 * 1000);
      expect(header.modificationTime.getTime(), 'modificationTime').toBe(2000 * 1000);
    });

    it('throws on an unsupported version', () => {
      const buf = new Uint8Array(64);
      buf[0] = 2; // version

      expect(() => new TrackHeaderAtom(buf.length).get(buf, 0)).toThrow(/Invalid tkhd version header/);
    });
  });

  describe('MP4 atom size validation (GHSA-qc8q-pw95-mq6c)', () => {
    // https://github.com/Borewit/music-metadata/issues/2552
    it('rejects an M4A file with an atom size exceeding the remaining bytes', async () => {
      // Audio and top-level padding were removed; the malformed metadata is unchanged.
      const filePath = path.join(mp4Samples, 'issue-2552.m4a');

      await expect(mm.parseFile(filePath)).rejects.toSatisfy(
        error => error instanceof Mp4ContentError && /exceeds remaining bytes/.test(error.message)
      );
    });

    function box(name: string, payload: Buffer = Buffer.alloc(0), size?: bigint, extended = false): Buffer {
      const header = Buffer.alloc(extended ? 16 : 8);
      header.writeUInt32BE(extended ? 1 : Number(size ?? BigInt(header.length + payload.length)));
      header.write(name, 4, 'latin1');
      if (extended) {
        header.writeBigUInt64BE(size ?? BigInt(header.length + payload.length), 8);
      }
      return Buffer.concat([header, payload]);
    }

    for (const stream of [false, true]) {
      describe(stream ? 'unknown-size stream' : 'buffer', () => {
        async function rejectBeforeAllocation(buffer: Buffer, message: RegExp): Promise<void> {
          const tokenizer = stream
            ? await fromStream(Readable.from([buffer], { objectMode: false }))
            : fromBuffer(buffer);
          tokenizer.fileInfo.mimeType = 'audio/mp4';
          const readToken = tokenizer.readToken.bind(tokenizer);
          tokenizer.readToken = (token, position) => {
            // Fail safely if a regression attempts to allocate an attacker-sized buffer.
            expect(token.len <= 1024, `Unvalidated allocation: ${token.len}`).toBeTruthy();
            return readToken(token, position);
          };
          try {
            await expect(mm.parseFromTokenizer(tokenizer)).rejects.toSatisfy(
              error => error instanceof Mp4ContentError && message.test(error.message)
            );
          } finally {
            await tokenizer.close();
          }
        }

        for (const name of ['mvhd', 'stsd', 'stsz', 'date', 'ftyp', 'chap']) {
          for (const size of [0xffffffffffffffffn, 0x20000000000000n, 0x10000000n]) {
            it(`rejects ${name} with extended size ${size} before allocation`, async () => {
              await rejectBeforeAllocation(
                box(name, Buffer.alloc(0), size, true),
                /exceeds remaining bytes|size exceeds|buffering limit/
              );
            });
          }
          it(`rejects oversized normal ${name} before allocation`, async () => {
            await rejectBeforeAllocation(
              box(name, Buffer.alloc(0), 0xffffffffn),
              /exceeds remaining bytes|size exceeds|buffering limit/
            );
          });
        }

        for (const size of [2n, 7n]) {
          it(`rejects normal size ${size} smaller than its header`, async () => {
            await rejectBeforeAllocation(box('date', Buffer.alloc(0), size), /Invalid atom size/);
          });
        }
        for (const size of [0n, 1n, 8n, 15n]) {
          it(`rejects extended size ${size} smaller than its header`, async () => {
            await rejectBeforeAllocation(box('date', Buffer.alloc(0), size, true), /Invalid atom size/);
          });
        }

        it('rejects a child crossing its parent even when bytes follow the parent', async () => {
          const parent = box('moov', box('date', Buffer.alloc(0), 32n));
          await rejectBeforeAllocation(
            Buffer.concat([parent, box('free', Buffer.alloc(32))]),
            /exceeds remaining bytes/
          );
        });

        it('rejects a truncated child header', async () => {
          await rejectBeforeAllocation(box('moov', Buffer.alloc(7)), /Truncated atom header/);
        });

        it('rejects an extended header crossing its parent', async () => {
          await rejectBeforeAllocation(
            box('moov', box('date', Buffer.alloc(0), 16n, true).subarray(0, 8)),
            /Truncated extended atom header/
          );
        });

        it('caps a metadata payload even inside a large declared container', async () => {
          const child = box('date', Buffer.alloc(0), 64n * 1024n * 1024n + 9n);
          await rejectBeforeAllocation(
            box('moov', child, 0x10000000n),
            /exceeds remaining bytes|size exceeds|buffering limit/
          );
        });
      });
    }

    it('preserves traversal order, parent identity and paths without retaining siblings', async () => {
      const data = box('moov', box('udta', Buffer.concat([box('free'), box('skip')])));
      const visited: string[] = [];
      let parent: Atom | null = null;
      const root = await Atom.readAtom(
        fromBuffer(data),
        async atom => {
          visited.push(atom.atomPath);
          if (parent) {
            expect(atom.parent).toBe(parent);
          }
          parent = atom.parent;
        },
        null,
        data.length
      );
      expect(visited).toStrictEqual(['moov.udta.free', 'moov.udta.skip']);
      expect(parent?.parent).toBe(root);
    });

    describe('QuickTime user data list ending with a 32-bit zero', () => {
      const date = box('date', Buffer.from('2026'));
      const terminator = Buffer.alloc(4);

      it('reads the user data and the atoms after it', async () => {
        const data = box(
          'moov',
          Buffer.concat([box('udta', Buffer.concat([date, terminator])), box('udta', box('date', Buffer.from('2027')))])
        );
        const { native } = await mm.parseBuffer(data, 'video/quicktime');
        expect(native.iTunes).toStrictEqual([
          { id: 'date', value: '2026' },
          { id: 'date', value: '2027' }
        ]);
      });

      it('accepts a user data list holding the terminator only', async () => {
        await mm.parseBuffer(box('moov', box('udta', terminator)), 'video/quicktime');
      });

      it('rejects 4 other bytes at the end of the user data', async () => {
        const data = box('moov', box('udta', Buffer.concat([date, Buffer.from([0, 0, 0, 1])])));
        await expect(mm.parseBuffer(data, 'video/quicktime')).rejects.toThrow(/Truncated atom header/);
      });

      it('rejects a 32-bit zero at the end of another container', async () => {
        const data = box('moov', Buffer.concat([box('udta', date), terminator]));
        await expect(mm.parseBuffer(data, 'video/quicktime')).rejects.toThrow(/Truncated atom header/);
      });
    });

    it('deduplicates normalized brands in first-seen order', async () => {
      const { format } = await mm.parseBuffer(box('ftyp', Buffer.from('M4A isomM4A mp42isom', 'latin1')), 'audio/mp4');
      expect(format.container).toBe('M4A/isom/mp42');
    });

    describe('open-ended containers', () => {
      async function parseStream(payload: Buffer): Promise<mm.IAudioMetadata> {
        const stream = Readable.from([box('moov', payload, 0n)], { objectMode: false });
        try {
          return await mm.parseStream(stream, { mimeType: 'audio/mp4' });
        } finally {
          stream.destroy();
        }
      }

      it('accepts clean EOF after finite children', async () => {
        const { native, format } = await parseStream(Buffer.concat([box('date', Buffer.from('2026')), box('free')]));
        expect(native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
        expect(format.hasAudio, 'No audio tracks are present').toBe(false);
      });

      it('accepts an empty container', async () => {
        await parseStream(Buffer.alloc(0));
      });

      it('accepts nested open-ended containers', async () => {
        const { native } = await parseStream(box('udta', box('date', Buffer.from('2026')), 0n));
        expect(native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
      });

      it('accepts a 32-bit zero at the end of an open-ended user data list', async () => {
        const { native } = await parseStream(
          box('udta', Buffer.concat([box('date', Buffer.from('2026')), Buffer.alloc(4)]), 0n)
        );
        expect(native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
      });

      for (const length of [1, 2, 3, 5, 6, 7]) {
        it(`rejects ${length} zero bytes at the end of an open-ended user data list`, async () => {
          await expect(parseStream(box('udta', Buffer.alloc(length), 0n))).rejects.toThrow(/Truncated atom header/);
        });
      }

      for (const length of [1, 2, 3, 4, 5, 6, 7]) {
        it(`rejects a partial child header of ${length} bytes`, async () => {
          await expect(parseStream(box('free').subarray(0, length))).rejects.toThrow(/Truncated atom header/);
        });
      }

      it('does not swallow EOF in an extended child header', async () => {
        await expect(parseStream(box('date', Buffer.alloc(0), 16n, true).subarray(0, 12))).rejects.toThrow(
          EndOfStreamError
        );
      });

      it('does not swallow EOF in a child payload', async () => {
        await expect(parseStream(box('date', Buffer.from('abc'), 16n))).rejects.toThrow(EndOfStreamError);
      });
    });

    for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11]) {
      it(`rejects an ftyp payload of ${length} bytes before reading brands`, async () => {
        const tokenizer = fromBuffer(
          Buffer.concat([box('ftyp', Buffer.alloc(length)), box('date', Buffer.from('2026'))]),
          { fileInfo: { mimeType: 'audio/mp4' } }
        );
        await expect(mm.parseFromTokenizer(tokenizer)).rejects.toThrow(/Invalid ftyp payload length/);
        expect(tokenizer.position, 'Only the atom header was consumed').toBe(8);
      });
    }

    for (const name of ['ftyp', 'chap', 'stsd', 'stsz']) {
      it(`rejects an oversized incremental ${name} before consuming its payload`, async () => {
        const tokenizer = await fromStream(
          Readable.from([box(name, Buffer.alloc(8), 64n * 1024n * 1024n + 12n)], { objectMode: false })
        );
        tokenizer.fileInfo.mimeType = 'audio/mp4';
        try {
          await expect(mm.parseFromTokenizer(tokenizer)).rejects.toSatisfy(
            error => error instanceof Mp4ContentError && /buffering limit/.test(error.message)
          );
          expect(tokenizer.position, 'Only the atom header was consumed').toBe(8);
        } finally {
          await tokenizer.close();
        }
      });
    }

    it('accepts an eight-byte ftyp payload and preserves the following sibling', async () => {
      const { format, native } = await mm.parseBuffer(
        Buffer.concat([
          box('ftyp', Buffer.from([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0])),
          box('date', Buffer.from('2026'))
        ]),
        'audio/mp4'
      );
      expect(format.container).toBe('M4A');
      expect(native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
    });

    it('reads each root header once on seekable input, including extended and size-zero boxes', async () => {
      const data = Buffer.concat([
        box('free'),
        box('mdat', Buffer.alloc(4), 20n, true),
        box('date', Buffer.from('2026'), 0n)
      ]);
      const read = vi.spyOn(Header, 'get');
      try {
        const { native } = await mm.parseBuffer(data, 'audio/mp4');
        expect(native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
        expect(read).toHaveBeenCalledTimes(3);
      } finally {
        read.mockRestore();
      }
    });

    it('rejects a short skip of a peeked header before reading the payload', async () => {
      const tokenizer = fromBuffer(box('date', Buffer.from('2026')));
      tokenizer.fileInfo.mimeType = 'audio/mp4';
      const ignore = tokenizer.ignore.bind(tokenizer);
      tokenizer.ignore = length => ignore(length - 1);
      await expect(mm.parseFromTokenizer(tokenizer)).rejects.toThrow(EndOfStreamError);
    });

    it('dispatches large media payloads without applying the metadata limit', async () => {
      const size = 128n * 1024n * 1024n;
      const tokenizer = await fromStream(
        Readable.from([box('mdat', Buffer.alloc(0), size, true)], { objectMode: false })
      );
      tokenizer.fileInfo.mimeType = 'audio/mp4';
      let skipped = 0;
      tokenizer.ignore = async length => {
        skipped += length;
        return length;
      };
      try {
        await mm.parseFromTokenizer(tokenizer);
        expect(skipped).toBe(Number(size) - 16);
      } finally {
        await tokenizer.close();
      }
    });

    it('checks the remaining file bytes at a nonzero offset', async () => {
      const tokenizer = fromBuffer(Buffer.concat([box('free'), box('date', Buffer.alloc(0), 16n)]));
      await tokenizer.ignore(8);
      await expect(Atom.readAtom(tokenizer, async () => expect.fail('Must not dispatch'), null, 100)).rejects.toThrow(
        /exceeds remaining bytes/
      );
    });

    it('accepts a size-zero container and child ending exactly at the boundary', async () => {
      const { native } = await mm.parseBuffer(box('moov', box('date', Buffer.from('2026'), 0n), 0n), 'audio/mp4');
      expect(native.iTunes).toStrictEqual([{ id: 'date', value: '2026' }]);
    });

    it('accepts an extended metadata data atom and preserves the following sibling', async () => {
      const dataHeader = Buffer.alloc(8);
      dataHeader.writeUInt32BE(1); // UTF-8 data type
      const title = box('©nam', box('data', Buffer.concat([dataHeader, Buffer.from('Title')]), undefined, true));
      const { common, native } = await mm.parseBuffer(
        box('moov', Buffer.concat([box('ilst', title), box('date', Buffer.from('2026'))])),
        'audio/mp4'
      );
      expect(common.title).toBe('Title');
      expect(native.iTunes.find(tag => tag.id === 'date')).toStrictEqual({ id: 'date', value: '2026' });
    });

    it('does not apply the metadata buffering limit to media data', async () => {
      const size = 128n * 1024n * 1024n;
      const tokenizer = await fromStream(
        Readable.from([box('mdat', Buffer.alloc(0), size, true)], { objectMode: false })
      );
      try {
        await Atom.readAtom(
          tokenizer,
          async (atom, length) => {
            expect(atom.header.name).toBe('mdat');
            expect(length).toBe(Number(size) - 16);
          },
          null,
          Number.POSITIVE_INFINITY
        );
      } finally {
        await tokenizer.close();
      }
    });
  });
});

describe('Stream with JPEG image tracks and many empty media-data boxes', () => {
  const words = (...values: number[]) => {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => {
      buffer.writeUInt32BE(value, index * 4);
    });
    return buffer;
  };
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);

  const imageTrack = (id: number, offset: number, size: number) =>
    box(
      'trak',
      box('tkhd', words(1, 0, 0, id), Buffer.alloc(68)),
      box(
        'mdia',
        box('mdhd', words(0, 0, 0, 1000, 1000, 0)),
        box('hdlr', words(0, 0), Buffer.from('vide'), Buffer.alloc(13)),
        box(
          'minf',
          box(
            'stbl',
            box('stsd', words(0, 1), box('jpeg', words(0, 1), Buffer.alloc(70))),
            box('stsz', words(0, 0, 1, size)),
            box('stts', words(0, 1, 1, 1000)),
            box('stsc', words(0, 1, 1, 1, 1)),
            box('stco', words(0, 1, offset))
          )
        )
      )
    );

  /**
   * An MP4 with JPEG image tracks, one media-data box holding their pictures, and empty media-data boxes after it.
   * With `leadingMediaData`, an empty media-data box precedes the movie box.
   */
  const craftedMp4 = (trackCount: number, emptyMediaDataBoxes: number, leadingMediaData = false) => {
    const ftyp = box('ftyp', Buffer.from('isom'), words(0), Buffer.from('isom'));
    const leading = leadingMediaData ? box('mdat') : Buffer.alloc(0);
    const samples = Array.from({ length: trackCount }, () => jpeg);
    const mediaData = box('mdat', ...samples);
    const moov = (base: number) =>
      box(
        'moov',
        ...samples.map((sample, index) => imageTrack(index + 1, base + index * sample.length, sample.length))
      );
    const pictureBase = ftyp.length + leading.length + moov(0).length + 8;
    const emptyBoxes = Buffer.concat(Array.from({ length: emptyMediaDataBoxes }, () => box('mdat')));
    return Buffer.concat([ftyp, leading, moov(pictureBase), mediaData, emptyBoxes]);
  };

  const threeJpegs = ['image/jpeg', 'image/jpeg', 'image/jpeg'];

  const parseCounted = async (data: Buffer) => {
    // isImageTrack is only called while the sorted image-track list is built.
    const classify = vi.spyOn(MP4Parser.prototype as unknown as { isImageTrack(): boolean }, 'isImageTrack');
    try {
      const { format } = await mm.parseStream(Readable.from([data], { objectMode: false }), {
        mimeType: 'video/mp4',
        size: data.length
      });
      return { format, classified: classify.mock.calls.length };
    } finally {
      classify.mockRestore();
    }
  };

  it('scans 3 JPEG tracks once, not on each of the 500 empty mdat boxes after them', async () => {
    const { format, classified } = await parseCounted(craftedMp4(3, 500));
    // The pictures are still read for a legitimate file.
    expect(format.trackInfo.map(track => track.video?.picture?.format)).toEqual(threeJpegs);
    // The work no longer grows with the number of media-data boxes.
    expect(classified).toBeLessThanOrEqual(3);
  });

  it('reads the pictures of 3 JPEG tracks when an empty mdat precedes the moov', async () => {
    const { format } = await parseCounted(craftedMp4(3, 500, true));
    expect(format.trackInfo.map(track => track.video?.picture?.format)).toEqual(threeJpegs);
  });
});

interface ITestTrack extends IMediaDataTrack {
  image?: boolean;
}

describe('MP4 tracks which the reading of media data depends on', () => {
  const lookup = (tracks: Map<number, ITestTrack>) => new MediaDataTracks(tracks, track => track.image === true);
  const text = (offset: number): ITestTrack => ({ chunkOffsetTable: [offset], handler: { handlerType: 'text' } });

  describe('image tracks', () => {
    it('are sorted by their first chunk offset, without the tracks which hold no image or no chunk', () => {
      const tracks = new Map<number, ITestTrack>([
        [1, { image: true, chunkOffsetTable: [300] }],
        [2, { chunkOffsetTable: [50] }],
        [3, { image: true, chunkOffsetTable: [] }],
        [4, { image: true, chunkOffsetTable: [100] }]
      ]);
      expect(lookup(tracks).getImageTracks()).toEqual([tracks.get(4), tracks.get(1)]);
    });

    it('are resolved again after a reset', () => {
      const tracks = new Map<number, ITestTrack>([[1, { image: true, chunkOffsetTable: [300] }]]);
      const mediaDataTracks = lookup(tracks);
      expect(mediaDataTracks.getImageTracks()).toHaveLength(1);
      tracks.set(2, { image: true, chunkOffsetTable: [100] });
      expect(mediaDataTracks.getImageTracks(), 'before the reset').toHaveLength(1);
      mediaDataTracks.reset();
      expect(mediaDataTracks.getImageTracks(), 'after the reset').toEqual([tracks.get(2), tracks.get(1)]);
    });

    it('of a stream are each read once, as far as they start in front of the given offset', async () => {
      const tracks = new Map<number, ITestTrack>(
        [100, 200, 300].map((offset, index) => [index + 1, { image: true, chunkOffsetTable: [offset] }])
      );
      const mediaDataTracks = lookup(tracks);
      let position = 0;
      const offsets: number[] = [];
      const read = async (track: ITestTrack) => {
        offsets.push(track.chunkOffsetTable[0]);
        track.picture = {};
        position = track.chunkOffsetTable[0] + 10;
      };
      await mediaDataTracks.readImageTracksBefore(250, () => position, read);
      expect(offsets, 'first media-data box').toEqual([100, 200]);
      await mediaDataTracks.readImageTracksBefore(400, () => position, read);
      expect(offsets, 'second media-data box').toEqual([100, 200, 300]);
      await mediaDataTracks.readImageTracksBefore(500, () => position, read);
      expect(offsets, 'third media-data box').toEqual([100, 200, 300]);
    });

    it('of a stream are offered again while they have no picture and the stream has not passed them', async () => {
      const tracks = new Map<number, ITestTrack>([[1, { image: true, chunkOffsetTable: [100] }]]);
      const mediaDataTracks = lookup(tracks);
      let position = 0;
      let reads = 0;
      const read = async () => {
        ++reads;
      };
      await mediaDataTracks.readImageTracksBefore(150, () => position, read);
      await mediaDataTracks.readImageTracksBefore(300, () => position, read);
      expect(reads, 'while the stream is in front of the track').toBe(2);
      position = 150;
      await mediaDataTracks.readImageTracksBefore(400, () => position, read);
      await mediaDataTracks.readImageTracksBefore(500, () => position, read);
      expect(reads, 'after the stream has passed the track').toBe(3);
    });
  });

  describe('chapter track', () => {
    it('is the first text track another track refers to', () => {
      const tracks = new Map<number, ITestTrack>([
        [1, { chunkOffsetTable: [500], chapterList: [9, 1, 2, 3, 4] }],
        [2, { chunkOffsetTable: [80], handler: { handlerType: 'vide' } }],
        [3, text(200)],
        [4, text(100)]
      ]);
      const mediaDataTracks = lookup(tracks);
      expect(mediaDataTracks.getChapterTrack()).toBe(tracks.get(3));
      // Of all tracks referred to, also those which hold no chapters
      expect(mediaDataTracks.getFirstChapterOffset()).toBe(80);
    });

    it('may have no handler, or hold subtitles', () => {
      const untyped: ITestTrack = { chunkOffsetTable: [10] };
      const subtitles: ITestTrack = { chunkOffsetTable: [10], handler: { handlerType: 'sbtl' } };
      for (const chapterTrack of [untyped, subtitles]) {
        const tracks = new Map<number, ITestTrack>([
          [1, { chunkOffsetTable: [500], chapterList: [2] }],
          [2, chapterTrack]
        ]);
        expect(lookup(tracks).getChapterTrack()).toBe(chapterTrack);
      }
    });

    it('is not set without a reference to a track', () => {
      const tracks = new Map<number, ITestTrack>([
        [1, { chunkOffsetTable: [500], chapterList: [7] }],
        [2, text(100)]
      ]);
      const mediaDataTracks = lookup(tracks);
      expect(mediaDataTracks.getChapterTrack()).toBeUndefined();
      expect(mediaDataTracks.getFirstChapterOffset()).toBe(Number.POSITIVE_INFINITY);
    });

    it('is resolved again after a reset', () => {
      const tracks = new Map<number, ITestTrack>([[1, { chunkOffsetTable: [500], chapterList: [2] }]]);
      const mediaDataTracks = lookup(tracks);
      expect(mediaDataTracks.getChapterTrack()).toBeUndefined();
      tracks.set(2, text(100));
      mediaDataTracks.reset();
      expect(mediaDataTracks.getChapterTrack()).toBe(tracks.get(2));
      expect(mediaDataTracks.getFirstChapterOffset()).toBe(100);
    });
  });
});

describe('Stream with a chapter track and many empty media-data boxes', () => {
  const words = (...values: number[]) => {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => {
      buffer.writeUInt32BE(value, index * 4);
    });
    return buffer;
  };
  const titles = ['One', 'Two', 'Three'].map(title =>
    Buffer.concat([Buffer.from([0, title.length]), Buffer.from(title)])
  );
  const audio = Buffer.alloc(32, 9);

  /** A track with one sample in each chunk */
  const track = (
    id: number,
    handler: string,
    entry: Buffer,
    samples: [offset: number, size: number][],
    ...boxes: Buffer[]
  ) =>
    box(
      'trak',
      box('tkhd', words(1, 0, 0, id), Buffer.alloc(68)),
      ...boxes,
      box(
        'mdia',
        box('mdhd', words(0, 0, 0, 1000, 3000, 0)),
        box('hdlr', words(0, 0), Buffer.from(handler), Buffer.alloc(13)),
        box(
          'minf',
          box(
            'stbl',
            box('stsd', words(0, 1), entry),
            box('stsz', words(0, 0, samples.length, ...samples.map(([, size]) => size))),
            box('stts', words(0, 1, samples.length, 1000)),
            box('stsc', words(0, 1, 1, 1, 1)),
            box('stco', words(0, samples.length, ...samples.map(([offset]) => offset)))
          )
        )
      )
    );

  const audioTrack = (offset: number) =>
    track(
      1,
      'soun',
      box('mp4a', words(0, 1, 0, 0), Buffer.from([0, 2, 0, 16, 0, 0, 0, 0]), words(44100 * 65536)),
      [[offset, audio.length]],
      box('tref', box('chap', words(2)))
    );

  const chapterTrack = (offset: number) => {
    const samples = titles.map((title): [number, number] => {
      const sample: [number, number] = [offset, title.length];
      offset += title.length;
      return sample;
    });
    return track(2, 'text', box('text', words(0, 1), Buffer.alloc(8)), samples);
  };

  /**
   * An MP4 with an audio track and its chapter track.
   * @param leading - Number of empty media-data boxes in front of the chapters
   * @param trailing - Number of empty media-data boxes after the chapters
   * @param split - Whether the chapter track is in a movie box of its own, after the first empty media-data box
   */
  const craftedMp4 = (leading: number, trailing: number, split = false) => {
    const ftyp = box('ftyp', Buffer.from('isom'), words(0), Buffer.from('isom'));
    const empty = (count: number) => Buffer.concat(Array.from({ length: count }, () => box('mdat')));
    const titleBytes = titles.reduce((sum, title) => sum + title.length, 0);
    const layout = (base: number) => {
      const first = split
        ? box('moov', audioTrack(base + titleBytes))
        : box('moov', audioTrack(base + titleBytes), chapterTrack(base));
      const second = split ? [box('mdat'), box('moov', chapterTrack(base))] : [];
      return [ftyp, first, ...second, empty(leading)];
    };
    const base = Buffer.concat(layout(0)).length + 8;
    return Buffer.concat([...layout(base), box('mdat', ...titles, audio), empty(trailing)]);
  };

  const parseCounted = async (data: Buffer) => {
    const walk = vi.spyOn(
      MP4Parser.prototype as unknown as { parseChapterTrack(): Promise<void> },
      'parseChapterTrack'
    );
    try {
      const { format } = await mm.parseStream(
        Readable.from([data], { objectMode: false }),
        { mimeType: 'audio/mp4', size: data.length },
        { includeChapters: true }
      );
      return { chapters: format.chapters?.map(chapter => chapter.title), walks: walk.mock.calls.length };
    } finally {
      walk.mockRestore();
    }
  };

  it('walks the chapter track once for the 500 empty mdat boxes in front of the chapters', async () => {
    const { chapters, walks } = await parseCounted(craftedMp4(500, 0));
    expect(chapters).toEqual(['One', 'Two', 'Three']);
    // Once to find where the chapters start, once to read them
    expect(walks).toBe(2);
  });

  it('does not walk the chapter track for the 500 empty mdat boxes after the chapters', async () => {
    const { chapters, walks } = await parseCounted(craftedMp4(0, 500));
    expect(chapters).toEqual(['One', 'Two', 'Three']);
    expect(walks).toBe(1);
  });

  it('reads the chapters which a movie header after a media-data box adds to the edit of the chapter track', async () => {
    const ftyp = box('ftyp', Buffer.from('isom'), words(0), Buffer.from('isom'));
    const mvhd = (timeScale: number) => box('mvhd', words(0, 0, 0, timeScale, 3000), Buffer.alloc(80));
    // An edit of 3000 ticks of the movie: one of the three chapters of a second at 3000 ticks a second, all at 1000
    const edit = box('edts', box('elst', words(0, 1, 3000, 0, 0x10000)));
    const [first, ...rest] = titles;
    const layout = (base: number) => {
      let offset = base + first.length + 8 + 108 + 8;
      const samples = titles.map((title, index): [number, number] => {
        const sample: [number, number] = [index === 0 ? base : offset, title.length];
        offset += index === 0 ? 0 : title.length;
        return sample;
      });
      const moov = box(
        'moov',
        mvhd(3000),
        audioTrack(offset),
        track(2, 'text', box('text', words(0, 1), Buffer.alloc(8)), samples, edit)
      );
      return [ftyp, moov];
    };
    const base = Buffer.concat(layout(0)).length + 8;
    const data = Buffer.concat([
      ...layout(base),
      box('mdat', first),
      box('moov', mvhd(1000)),
      box('mdat', ...rest, audio)
    ]);
    const { chapters } = await parseCounted(data);
    expect(chapters).toEqual(['One', 'Two', 'Three']);
  });

  it('reads the chapters of a chapter track which is registered after a media-data box', async () => {
    const { chapters } = await parseCounted(craftedMp4(3, 3, true));
    expect(chapters).toEqual(['One', 'Two', 'Three']);
  });
});

describe('Errors where a box at the top level is expected', () => {
  const file = fs.readFileSync(path.join(mp4Samples, 'alac.m4a'));

  it.each([
    ['a failed read', new Error('Service Unavailable')],
    ['an aborted read', new DOMException('The operation was aborted', 'AbortError')]
  ])('rejects with the error of %s of the movie box at the end of the file', async (_name, error) => {
    const moov = file.indexOf('moov') - 4;
    const tokenizer = fromBuffer(file, { fileInfo: { mimeType: 'audio/mp4' } });
    const peekBuffer = tokenizer.peekBuffer.bind(tokenizer);
    tokenizer.peekBuffer = async (buffer, options) => {
      if ((options?.position ?? tokenizer.position) >= moov) {
        throw error;
      }
      return peekBuffer(buffer, options);
    };
    await expect(mm.parseFromTokenizer(tokenizer)).rejects.toBe(error);
  });

  it('warns when the file ends within the header of a box', async () => {
    const { format, common, quality } = await mm.parseBuffer(Buffer.concat([file, Buffer.alloc(4, 1)]), 'audio/mp4');
    expect(format.audioCodec?.name).toBe('alac');
    expect(common.title).toBeDefined();
    expect(quality.warnings).toStrictEqual([{ message: `Error at offset=${file.length}: End-Of-Stream` }]);
  });
});

describe('Parse MP4 with an atom that runs past the end of the file', () => {
  it('reports the atom name, offset and sizes', async () => {
    // A 16-byte ftyp precedes an mdat declaring 32 bytes, with only 12 available.
    const truncated = Buffer.alloc(28);
    truncated.writeUInt32BE(16, 0);
    truncated.write('ftyp', 4);
    truncated.write('isom', 8);
    truncated.writeUInt32BE(32, 16);
    truncated.write('mdat', 20);
    await expect(mm.parseBuffer(truncated, 'video/mp4')).rejects.toSatisfy(
      error =>
        error instanceof Mp4ContentError &&
        error.message === "Atom 'mdat' at offset 16 exceeds remaining bytes: 32 > 12"
    );
  });
});
