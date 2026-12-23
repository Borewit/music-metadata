import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { EndOfStreamError, fromBuffer, fromStream, type ITokenizer } from 'strtok3';
import { assert, expect } from 'vitest';

import { EbmlContentError, EbmlIterator, ParseAction } from '../lib/ebml/EbmlIterator.js';
import { DataType, type IElementType } from '../lib/ebml/types.js';
import { type IOptions, parseFile, parseStream, parseWebStream } from '../lib/index.js';

const listener = {
  startNext: () => ParseAction.ReadNext,
  elementValue: async () => undefined
};

function leafDtd(value: DataType): IElementType {
  return { name: 'root', container: { 0x81: { name: 'leaf', value } } };
}

describe('EBML random-access header reads', () => {
  it('reads each skipped cluster header once and preserves trailing metadata', async () => {
    const cluster = [0x1f, 0x43, 0xb6, 0x75, 0x83, 1, 2, 3];
    const sample = new Uint8Array([...cluster, ...cluster, 0x81, 0x81, 42]);
    const tokenizer = fromBuffer(sample);
    const peek = tokenizer.peekBuffer.bind(tokenizer);
    const positions: number[] = [];
    tokenizer.peekBuffer = (buffer, options) => {
      positions.push(options?.position ?? tokenizer.position);
      return peek(buffer, options);
    };
    const dtd: IElementType = {
      name: 'root',
      container: { ...leafDtd(DataType.uint).container, 0x1f43b675: { name: 'cluster', container: {} } }
    };
    const tree = await new EbmlIterator(tokenizer).iterate(dtd, sample.length, {
      ...listener,
      startNext: element => (element.name === 'cluster' ? ParseAction.IgnoreElement : ParseAction.ReadNext)
    });
    assert.strictEqual(tree.leaf, 42);
    assert.deepEqual(positions, [0, 8, 16, 18]);
    assert.strictEqual(tokenizer.position, sample.length);
  });

  it('reads a four-byte ID and eight-byte size together', async () => {
    const sample = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 1, 0, 0, 0, 0, 0, 0, 1, 42]);
    const tokenizer = fromBuffer(sample);
    const dtd: IElementType = { name: 'root', container: { 0x1f43b675: { name: 'leaf', value: DataType.uint } } };
    const tree = await new EbmlIterator(tokenizer).iterate(dtd, sample.length, listener);
    assert.strictEqual(tree.leaf, 42);
    assert.strictEqual(tokenizer.position, sample.length);
  });

  it('supports allocation limits smaller than a complete header lookahead', async () => {
    const sample = new Uint8Array([0x81, 0x81, 42]);
    const tokenizer = fromBuffer(sample, { maxBufferSize: 1 });
    const tree = await new EbmlIterator(tokenizer, { maxMemoryAllocation: 1 }).iterate(
      leafDtd(DataType.uint),
      sample.length,
      listener
    );
    assert.strictEqual(tree.leaf, 42);
  });

  it('bounds the number of retained EBML values independently of their byte length', async () => {
    const sample = Uint8Array.from({ length: 34 }, (_, index) => (index % 2 === 0 ? 0x81 : 0x80));
    const tokenizer = fromBuffer(sample);
    const dtd: IElementType = {
      name: 'root',
      container: { 0x81: { name: 'leaves', value: DataType.binary, multiple: true } }
    };
    await expect(
      new EbmlIterator(tokenizer, { maxMetadataEntries: 16 }).iterate(dtd, sample.length, listener)
    ).rejects.toThrowError({
      asymmetricMatch: (error: Error) =>
        error instanceof EbmlContentError &&
        expect.stringContaining('Collected EBML element count exceeds entry limit').asymmetricMatch(error.message)
    });
  });

  it('does not interpret stale bytes after a truncated final header', async () => {
    const sample = new Uint8Array([0x81, 0x81, 42, 0x81, 0x40]);
    const tokenizer = fromBuffer(sample);
    const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(DataType.uint), sample.length, listener);
    assert.strictEqual(tree.leaf, 42);
    assert.strictEqual(tokenizer.position, 3);
  });

  it('accepts collected payloads whose total exceeds the per-buffer byte limit', async () => {
    const sample = new Uint8Array([0x81, 0x84, 1, 2, 3, 4, 0x81, 0x84, 5, 6, 7, 8]);
    const tokenizer = fromBuffer(sample);
    const tree = await new EbmlIterator(tokenizer, { maxMemoryAllocation: 4 }).iterate(
      leafDtd(DataType.binary),
      sample.length,
      listener
    );
    assert.deepEqual(tree.leaf, new Uint8Array([5, 6, 7, 8]));
    assert.strictEqual(tokenizer.position, sample.length);
  });
});

describe('EBML element widths', () => {
  const inputs: {
    name: string;
    tokenizer: (sample: Uint8Array) => ITokenizer | Promise<ITokenizer>;
    options?: IOptions;
  }[] = [
    { name: 'buffer', tokenizer: sample => fromBuffer(sample) },
    // Below 12 bytes the ID and the size are read one by one, as on a stream
    {
      name: 'buffer, maxMemoryAllocation 8',
      tokenizer: sample => fromBuffer(sample),
      options: { maxMemoryAllocation: 8 }
    },
    { name: 'stream', tokenizer: sample => fromStream(Readable.from([sample], { objectMode: false })) }
  ];

  for (const { name, tokenizer, options } of inputs) {
    const parse = async (hex: string, type: DataType) => {
      const sample = Buffer.from(hex, 'hex');
      return new EbmlIterator(await tokenizer(sample), options).iterate(leafDtd(type), sample.length, listener);
    };

    it(`reads a four-byte ID and an eight-byte size (${name})`, async () => {
      // An unknown element with a four-byte ID and an eight-byte size of 0, followed by the leaf
      const tree = await parse('1f43b6750100000000000000' + '81812a', DataType.uint);
      assert.strictEqual(tree.leaf, 42);
    });

    it(`rejects a five-byte ID (${name})`, async () => {
      await expect(parse('0800000000' + '80' + '81812a', DataType.uint)).rejects.toThrow(
        'VINT value exceeding maximum size'
      );
    });

    it(`rejects a nine-byte size (${name})`, async () => {
      await expect(parse('81' + '008000000000000000' + '81812a', DataType.uint)).rejects.toThrow(
        'VINT value exceeding maximum size'
      );
    });

    it(`reads a float of 4 and of 8 bytes (${name})`, async () => {
      assert.strictEqual((await parse('81843fc00000', DataType.float)).leaf, 1.5);
      assert.strictEqual((await parse('81883ff8000000000000', DataType.float)).leaf, 1.5);
    });

    it(`rejects a float of 10 bytes (${name})`, async () => {
      // RFC 8794, section 7.3: a float is 0, 4 or 8 bytes
      await expect(parse('818a00000000000000000000' + '82812a', DataType.float)).rejects.toThrow(
        'Invalid IEEE-754 float length: 10'
      );
    });
  }
});

describe('EBML physical EOF while skipping', () => {
  const leafValueDtd: IElementType = {
    name: 'root',
    container: { 0x81: { name: 'leaf', value: DataType.uint } }
  };
  const sample = new Uint8Array([0x81, 0x81, 42]);

  function truncatedStream(trailing: number[]): Promise<ITokenizer> {
    return fromStream(Readable.from([Uint8Array.from([...sample, ...trailing])], { objectMode: false }));
  }

  it('stops when a leaf without a value reader reaches physical EOF', async () => {
    const tokenizer = await truncatedStream([0x82, 0x85]);
    const dtd: IElementType = {
      name: 'root',
      container: { ...leafValueDtd.container, 0x82: { name: 'unread' } }
    };
    try {
      const tree = await new EbmlIterator(tokenizer).iterate(dtd, Number.MAX_SAFE_INTEGER, listener);
      assert.deepEqual(tree, { leaf: 42 });
    } finally {
      await tokenizer.close();
    }
  });

  it('stops when skipping the remaining siblings reaches physical EOF', async () => {
    const tokenizer = await truncatedStream([0x82, 0x85]);
    const dtd: IElementType = {
      name: 'root',
      container: { ...leafValueDtd.container, 0x82: { name: 'group', multiple: true } }
    };
    try {
      const tree = await new EbmlIterator(tokenizer).iterate(dtd, 64, {
        ...listener,
        startNext: element => (element.id === 0x82 ? ParseAction.SkipSiblings : ParseAction.ReadNext)
      });
      assert.deepEqual(tree, { leaf: 42 });
    } finally {
      await tokenizer.close();
    }
  });

  it('stops when skipping a void element reaches physical EOF', async () => {
    const tokenizer = await truncatedStream([0xec, 0x85]);
    try {
      const tree = await new EbmlIterator(tokenizer).iterate(leafValueDtd, 64, listener);
      assert.deepEqual(tree, { leaf: 42 });
    } finally {
      await tokenizer.close();
    }
  });

  it('stops when skipping an unknown element reaches physical EOF', async () => {
    const tokenizer = await truncatedStream([0x9a, 0x85]);
    try {
      const tree = await new EbmlIterator(tokenizer).iterate(leafValueDtd, 64, listener);
      assert.deepEqual(tree, { leaf: 42 });
    } finally {
      await tokenizer.close();
    }
  });
});

describe('EBML binary prefix reads and unknown-size masters', () => {
  for (const [size, trailing] of [
    [0x88, []],
    [0x88, [0x81]],
    [0x84, [0x81]]
  ] as const) {
    it(`marks early EOF inside a known-size master as truncated (size=${size}, trailing bytes=${trailing.length})`, async () => {
      const data = Uint8Array.from([0x82, size, 0x81, 0x81, 42, ...trailing]);
      const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
      const dtd: IElementType = {
        name: 'root',
        container: { 0x82: { name: 'master', container: leafDtd(DataType.uint).container } }
      };
      try {
        const iterator = new EbmlIterator(tokenizer);
        const tree = await iterator.iterate(dtd, Number.MAX_SAFE_INTEGER, listener);
        assert.deepEqual(tree, { master: { leaf: 42 } });
        assert.isTrue(iterator.hasTruncatedPayload);
      } finally {
        await tokenizer.close();
      }
    });
  }

  for (const size of [0x83, 0xff]) {
    it(`does not mark normal stream EOF as truncated (master size=${size})`, async () => {
      const data = Uint8Array.from([0x82, size, 0x81, 0x81, 42]);
      const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
      const dtd: IElementType = {
        name: 'root',
        container: { 0x82: { name: 'master', container: leafDtd(DataType.uint).container } }
      };
      try {
        const iterator = new EbmlIterator(tokenizer);
        const tree = await iterator.iterate(dtd, Number.MAX_SAFE_INTEGER, listener);
        assert.deepEqual(tree, { master: { leaf: 42 } });
        assert.isFalse(iterator.hasTruncatedPayload);
      } finally {
        await tokenizer.close();
      }
    });
  }

  it('marks a known-size master extending beyond its enclosing container as truncated', async () => {
    const data = Uint8Array.from([0x82, 0x85, 0x83, 0x85, 0x81, 0x81, 42, 0x81, 0x81, 43]);
    const dtd: IElementType = {
      name: 'root',
      container: {
        ...leafDtd(DataType.uint).container,
        0x82: {
          name: 'outer',
          container: { 0x83: { name: 'inner', container: leafDtd(DataType.uint).container } }
        }
      }
    };
    const iterator = new EbmlIterator(fromBuffer(data));
    const tree = await iterator.iterate(dtd, data.length, listener);
    assert.deepEqual(tree, { outer: { inner: { leaf: 42 } }, leaf: 43 });
    assert.isTrue(iterator.hasTruncatedPayload);
  });

  it('preserves full binary decoding without a prefix callback', async () => {
    const data = Uint8Array.from([0x81, 0x84, 1, 2, 3, 4]);
    const tree = await new EbmlIterator(fromBuffer(data)).iterate(leafDtd(DataType.binary), data.length, listener);
    assert.deepEqual(tree.leaf, Uint8Array.from([1, 2, 3, 4]));
  });

  for (const prefix of [0, 2, 10]) {
    it(`emits only the requested prefix after skipping the remainder (prefix=${prefix})`, async () => {
      const data = Uint8Array.from([0x81, 0x84, 1, 2, 3, 4]);
      const tokenizer = fromBuffer(data);
      const values: unknown[] = [];
      const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(DataType.binary), data.length, {
        ...listener,
        binaryPrefixLength: () => prefix,
        elementValue: async (_, value) => {
          assert.strictEqual(tokenizer.position, data.length);
          values.push(value);
        }
      });
      const expected = data.subarray(2, 2 + Math.min(prefix, 4));
      assert.deepEqual(tree.leaf, expected);
      assert.deepEqual(values, [expected]);
    });
  }

  for (const prefix of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects an invalid prefix before reading the payload (prefix=${prefix})`, async () => {
      const tokenizer = fromBuffer(Uint8Array.from([0x81, 0x81, 42]));
      await expect(
        new EbmlIterator(tokenizer).iterate(leafDtd(DataType.binary), 3, {
          ...listener,
          binaryPrefixLength: () => prefix
        })
      ).rejects.toThrow('Invalid binary prefix length');
      assert.strictEqual(tokenizer.position, 2);
    });
  }

  for (const leafInside of [false, true]) {
    it(`stops all traversal when a nested prefix read fails without advancing the tokenizer (leaf inside=${leafInside})`, async () => {
      const leaf = [0x81, 0x81, 42];
      const data = Uint8Array.from([
        ...(leafInside ? [] : leaf),
        0x82,
        leafInside ? 0x8b : 0x88,
        ...(leafInside ? leaf : []),
        0x83,
        0x86,
        0x81,
        0x84
      ]);
      const tokenizer = await fromStream(Readable.from([data], { objectMode: false }));
      const read = tokenizer.readBuffer.bind(tokenizer);
      tokenizer.readBuffer = (buffer, options) => {
        if (buffer.length === 4) {
          throw new EndOfStreamError();
        }
        return read(buffer, options);
      };
      const dtd: IElementType = {
        name: 'root',
        container: {
          ...leafDtd(DataType.uint).container,
          0x82: {
            name: 'master',
            container: {
              ...leafDtd(DataType.uint).container,
              0x83: { name: 'prefix', value: DataType.binary }
            }
          }
        }
      };
      try {
        const iterator = new EbmlIterator(tokenizer);
        const tree = await iterator.iterate(dtd, Number.MAX_SAFE_INTEGER, {
          ...listener,
          binaryPrefixLength: () => 4,
          elementValue: async element => assert.strictEqual(element.id, 0x81, 'only complete leaves must be emitted')
        });
        assert.deepEqual(tree, leafInside ? { master: { leaf: 42 } } : { leaf: 42, master: {} });
        assert.isTrue(iterator.hasTruncatedPayload);
        assert.strictEqual(tokenizer.position, 7, 'must not interpret the incomplete prefix as sibling headers');
      } finally {
        await tokenizer.close();
      }
    });
  }

  it('does not emit a prefix when the skipped stream payload is truncated', async () => {
    const tokenizer = await fromStream(Readable.from([Uint8Array.from([0x81, 0x85, 42])], { objectMode: false }));
    try {
      const iterator = new EbmlIterator(tokenizer);
      const tree = await iterator.iterate(leafDtd(DataType.binary), Number.MAX_SAFE_INTEGER, {
        ...listener,
        binaryPrefixLength: () => 1,
        elementValue: async () => assert.fail('truncated payload must not emit a value')
      });
      assert.deepEqual(tree, {});
      assert.isTrue(iterator.hasTruncatedPayload);
    } finally {
      await tokenizer.close();
    }
  });

  for (const stream of [false, true]) {
    it(`processes an ancestor's empty final sibling after an unknown-size master (stream=${stream})`, async () => {
      const data = Uint8Array.from([0x82, 0xff, 0x81, 0x81, 42, 0x83, 0x80]);
      const tokenizer = stream ? await fromStream(Readable.from([data], { objectMode: false })) : fromBuffer(data);
      const dtd: IElementType = {
        name: 'root',
        container: {
          0x82: { name: 'master', container: leafDtd(DataType.uint).container },
          0x83: { name: 'final', value: DataType.string }
        }
      };
      try {
        const tree = await new EbmlIterator(tokenizer).iterate(dtd, data.length, listener);
        assert.deepEqual(tree, { master: { leaf: 42 }, final: '' });
      } finally {
        await tokenizer.close();
      }
    });
  }
});

describe('EBML leaf lengths (GHSA-5gfj-9q3v-qfp3)', () => {
  for (const action of [ParseAction.IgnoreElement, ParseAction.SkipSiblings]) {
    it(`bounds an unknown-size EBML skip by known input before calling the tokenizer (action ${action})`, async () => {
      // Eight-byte unknown-size VINT: its numeric representation exceeds Number.MAX_SAFE_INTEGER.
      const sample = new Uint8Array([0x81, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3]);
      const tokenizer = fromBuffer(sample);
      const ignore = tokenizer.ignore.bind(tokenizer);
      tokenizer.ignore = length => {
        assert.strictEqual(length, 3);
        return ignore(length);
      };
      const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(DataType.binary), Number.MAX_SAFE_INTEGER, {
        startNext: () => action,
        elementValue: async () => undefined
      });
      assert.deepEqual(tree, {});
      assert.strictEqual(tokenizer.position, sample.length);
    });

    for (const [name, sample, boundary] of [
      [
        'unsafe length without a known boundary',
        [0x81, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
        Number.POSITIVE_INFINITY
      ],
      ['header extending past its container', [0x81, 0x81, 42], 1]
    ] as const) {
      it(`rejects a skipped ${name} before calling the tokenizer (action ${action})`, async () => {
        const tokenizer = await fromStream(Readable.from([Uint8Array.from(sample)], { objectMode: false }));
        tokenizer.ignore = async () => assert.fail('must reject before passing an invalid skip to the tokenizer');
        try {
          await expect(
            new EbmlIterator(tokenizer).iterate(leafDtd(DataType.binary), boundary, {
              startNext: () => action,
              elementValue: async () => undefined
            })
          ).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof EbmlContentError &&
              expect.stringContaining('Invalid element length').asymmetricMatch(error.message)
          });
        } finally {
          await tokenizer.close();
        }
      });
    }
  }

  for (const [name, type] of Object.entries(DataType)) {
    it(`rejects a ${name} leaf extending past the file`, async () => {
      const tokenizer = fromBuffer(new Uint8Array([0x81, 0x84, 1]));
      const iterator = new EbmlIterator(tokenizer);
      await expect(iterator.iterate(leafDtd(type), 100, listener)).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof EbmlContentError &&
          expect.stringContaining('Invalid element length: 4').asymmetricMatch(error.message)
      });
      assert.strictEqual(tokenizer.position, 2, 'must reject before reading the leaf');
    });

    it(`rejects a ${name} leaf extending past its container`, async () => {
      const tokenizer = fromBuffer(new Uint8Array([0x81, 0x84, 0, 0, 0, 0]));
      const iterator = new EbmlIterator(tokenizer);
      await expect(iterator.iterate(leafDtd(type), 3, listener)).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof EbmlContentError &&
          expect.stringContaining('Invalid element length: 4').asymmetricMatch(error.message)
      });
      assert.strictEqual(tokenizer.position, 2, 'must reject before reading the leaf');
    });
  }

  it('checks the container boundary when the stream size is unknown', async () => {
    const tokenizer = await fromStream(Readable.from([new Uint8Array([0x81, 0x84, 1])], { objectMode: false }));
    try {
      assert.isUndefined(tokenizer.fileInfo.size);
      await expect(new EbmlIterator(tokenizer).iterate(leafDtd(DataType.binary), 3, listener)).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof EbmlContentError &&
          expect.stringContaining('Invalid element length: 4').asymmetricMatch(error.message)
      });
    } finally {
      await tokenizer.close();
    }
  });

  it('accepts a leaf ending exactly at the file and container boundary', async () => {
    const tokenizer = fromBuffer(new Uint8Array([0x81, 0x81, 42]));
    const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(DataType.uint), 3, listener);
    assert.strictEqual(tree.leaf, 42);
  });

  it('accepts an empty leaf at the end of the file', async () => {
    const tokenizer = fromBuffer(new Uint8Array([0x81, 0x80]));
    const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(DataType.string), 2, listener);
    assert.strictEqual(tree.leaf, '');
  });

  it('preserves the ancestor boundary when a nested container claims a larger size', async () => {
    const tokenizer = await fromStream(
      Readable.from([new Uint8Array([0x82, 0x85, 0x83, 0xff, 0x81, 0x84, 1, 2, 3, 4])], { objectMode: false })
    );
    const dtd: IElementType = {
      name: 'root',
      container: {
        0x82: {
          name: 'outer',
          container: {
            0x83: { name: 'inner', container: leafDtd(DataType.binary).container }
          }
        }
      }
    };
    try {
      await expect(new EbmlIterator(tokenizer).iterate(dtd, Number.MAX_SAFE_INTEGER, listener)).rejects.toThrowError({
        asymmetricMatch: (error: Error) =>
          error instanceof EbmlContentError &&
          expect.stringContaining('Invalid element length: 4').asymmetricMatch(error.message)
      });
      assert.strictEqual(tokenizer.position, 6);
    } finally {
      await tokenizer.close();
    }
  });

  for (const size of [undefined, 64 * 1024 ** 3]) {
    for (const type of [DataType.binary, DataType.string]) {
      it(`reads a valid multi-chunk ${type === DataType.string ? 'string' : 'binary'} leaf from a stream (${size === undefined ? 'unknown size' : 'advertised size'})`, async () => {
        const payload = new Uint8Array(65539).fill(0x61);
        // Put a multibyte UTF-8 character across the chunk boundary.
        payload.set([0xe2, 0x82, 0xac], 65535);
        const tokenizer = await fromStream(
          Readable.from([new Uint8Array([0x81, 0x21, 0x00, 0x03]), payload], { objectMode: false }),
          { fileInfo: { size } }
        );
        const readBuffer = tokenizer.readBuffer.bind(tokenizer);
        tokenizer.readBuffer = async (buffer, options) => {
          assert.isAtMost(buffer.length, 64 * 1024, 'stream reads must use bounded buffers');
          return readBuffer(buffer, options);
        };
        try {
          const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(type), Number.MAX_SAFE_INTEGER, listener);
          assert.deepEqual(tree.leaf, type === DataType.string ? `${'a'.repeat(65535)}€a` : payload);
        } finally {
          await tokenizer.close();
        }
      });
    }
  }

  for (const api of ['parseStream', 'parseWebStream']) {
    for (const size of [undefined, 64 * 1024 ** 3]) {
      for (const [name, id] of [
        ['uint', [0x2a, 0xd7, 0xb1]],
        ['string', [0x7b, 0xa9]],
        ['uid', [0x73, 0xa4]]
      ] as const) {
        it(`${api} rejects a truncated 32 GiB ${name} leaf inside oversized containers (${size === undefined ? 'unknown size' : 'advertised size'})`, async () => {
          // Exercise both unknown and untrustworthy advertised sizes through the public APIs.
          // Both Segment and Info claim 64 GiB; the leaf claims 32 GiB.
          const bytes = [
            0x1a,
            0x45,
            0xdf,
            0xa3,
            0x87,
            0x42,
            0x82,
            0x84,
            0x77,
            0x65,
            0x62,
            0x6d,
            0x18,
            0x53,
            0x80,
            0x67,
            0x02,
            0x00,
            0x10,
            0,
            0,
            0,
            0,
            0x15,
            0x49,
            0xa9,
            0x66,
            0x02,
            0x00,
            0x10,
            0,
            0,
            0,
            0,
            ...id,
            0x04,
            0x08,
            0,
            0,
            0,
            0,
            1
          ];
          const payload = new Uint8Array(bytes);
          const fileInfo = { mimeType: 'video/webm', size };
          const result =
            api === 'parseStream'
              ? parseStream(Readable.from([payload], { objectMode: false }), fileInfo)
              : parseWebStream(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(payload);
                      controller.close();
                    }
                  }),
                  fileInfo
                );
          await expect(result).rejects.toThrowError({
            asymmetricMatch: (error: Error) =>
              error instanceof EbmlContentError &&
              expect.stringContaining('allocation limit').asymmetricMatch(error.message)
          });
        });
      }
    }
  }

  for (const [name, id] of [
    ['uint', 0xf7],
    ['string', 0x82]
  ] as const) {
    it(`parseFile rejects a 32 GiB ${name} leaf without aborting the process`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'music-metadata-ebml-'));
      const filePath = path.join(directory, 'oversized.webm');
      try {
        // An EBML header, a valid WebM docType, then a leaf
        // claiming 32 GiB with only one payload byte present.
        await writeFile(
          filePath,
          new Uint8Array([
            0x1a,
            0x45,
            0xdf,
            0xa3,
            0x90,
            0x42,
            0x82,
            0x84,
            0x77,
            0x65,
            0x62,
            0x6d,
            0x42,
            id,
            0x04,
            0x08,
            0x00,
            0x00,
            0x00,
            0x00,
            0x01
          ])
        );
        await expect(parseFile(filePath)).rejects.toThrowError({
          asymmetricMatch: (error: Error) =>
            error instanceof EbmlContentError &&
            expect.stringContaining('Invalid element length: 34359738368').asymmetricMatch(error.message)
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

  it('reads a large leaf incrementally when random access size is unknown', async () => {
    const payload = new Uint8Array(65539).fill(0x61);

    const data = new Uint8Array(4 + payload.length);
    data.set([0x81, 0x21, 0x00, 0x03]);
    data.set(payload, 4);

    const tokenizer = fromBuffer(data);
    tokenizer.fileInfo.size = undefined;

    const tree = await new EbmlIterator(tokenizer).iterate(leafDtd(DataType.binary), Number.MAX_SAFE_INTEGER, listener);

    assert.deepEqual(tree.leaf, payload);
  });
});
