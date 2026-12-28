import { runInNewContext } from 'node:vm';
import { fromBuffer } from 'strtok3';
import { decodeBase64 } from '../lib/common/Base64.js';
import { MetadataCollector } from '../lib/common/MetadataCollector.js';
import { FlacParser } from '../lib/flac/FlacParser.js';
import { UnexpectedFileContentError } from '../lib/index.js';
import { PageHeader } from '../lib/ogg/OggToken.js';
import { OpusStream } from '../lib/ogg/opus/OpusStream.js';
import { SpeexStream } from '../lib/ogg/speex/SpeexStream.js';
import { VorbisPictureToken } from '../lib/ogg/vorbis/Vorbis.js';
import { VorbisDecoder } from '../lib/ogg/vorbis/VorbisDecoder.js';
import { VorbisStream } from '../lib/ogg/vorbis/VorbisStream.js';
import {
  DEFAULT_MAX_COMMENT_COUNT,
  parseVorbisComment,
  VorbisDecoder as StructuralVorbisDecoder,
  VorbisCommentError
} from '../lib/tokens/vorbis.js';
import type { IOptions } from '../lib/type.js';

function uint32(value: number): Buffer {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  return data;
}

function text(value: string): Buffer {
  const data = Buffer.from(value);
  return Buffer.concat([uint32(data.length), data]);
}

function commentList(vendor: string, comments: string[]): Buffer {
  return Buffer.concat([text(vendor), uint32(comments.length), ...comments.map(text)]);
}

const readers = [
  {
    name: 'FLAC',
    prefix: Buffer.alloc(0),
    create: (metadata: MetadataCollector, options: IOptions) =>
      new FlacParser(metadata, fromBuffer(Buffer.alloc(0)), options)
  },
  {
    name: 'Vorbis',
    prefix: Buffer.from('\x03vorbis'),
    create: (metadata: MetadataCollector, options: IOptions) => new VorbisStream(metadata, options)
  },
  {
    name: 'Opus',
    prefix: Buffer.from('OpusTags'),
    create: (metadata: MetadataCollector, options: IOptions) =>
      new OpusStream(metadata, options, fromBuffer(Buffer.alloc(0)))
  },
  {
    name: 'Speex',
    prefix: Buffer.alloc(0),
    create: (metadata: MetadataCollector, options: IOptions) =>
      new SpeexStream(metadata, options, fromBuffer(Buffer.alloc(0)))
  }
];

function pictureComment(): string {
  const data = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const mime = Buffer.from('image/jpeg');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(3); // Front cover
  header.writeUInt32BE(mime.length, 4);
  const properties = Buffer.alloc(24);
  // Empty description, width, height, depth, indexed colours, data length.
  properties.writeUInt32BE(1, 4);
  properties.writeUInt32BE(1, 8);
  properties.writeUInt32BE(24, 12);
  properties.writeUInt32BE(data.length, 20);
  return `METADATA_BLOCK_PICTURE=${Buffer.concat([header, mime, properties, data]).toString('base64')}`;
}

describe('Shared Vorbis comment decoding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function useBrowserDecoder() {
    return vi.spyOn(VorbisPictureToken, 'fromBase64').mockImplementation(value => {
      let decoded: Uint8Array;
      try {
        vi.stubGlobal('Buffer', undefined);
        decoded = decodeBase64(value);
      } finally {
        vi.unstubAllGlobals();
      }
      return VorbisPictureToken.fromBuffer(decoded);
    });
  }

  it('recognizes InvalidCharacterError without requiring a particular error prototype', async () => {
    const metadata = new MetadataCollector({});
    const parser = new VorbisStream(metadata, {});
    const error = runInNewContext("Object.assign(new Error('Invalid base64'), { name: 'InvalidCharacterError' })");
    expect(error).not.toBeInstanceOf(Error);
    vi.spyOn(VorbisPictureToken, 'fromBase64').mockImplementation(() => {
      throw error;
    });

    await parser.addTag('METADATA_BLOCK_PICTURE', '!');

    expect(metadata.quality.warnings).toStrictEqual([
      { message: 'Invalid base64 in METADATA_BLOCK_PICTURE; picture skipped' }
    ]);
    expect(metadata.native.vorbis).toBeUndefined();
  });

  for (const error of [null, 'decoder failed', { name: 'TypeError' }]) {
    it(`preserves unexpected thrown values: ${JSON.stringify(error)}`, async () => {
      const metadata = new MetadataCollector({});
      const parser = new VorbisStream(metadata, {});
      vi.spyOn(VorbisPictureToken, 'fromBase64').mockImplementation(() => {
        throw error;
      });

      await expect(parser.addTag('METADATA_BLOCK_PICTURE', '!')).rejects.toSatisfy(caught => caught === error);
      expect(metadata.quality.warnings).toHaveLength(0);
    });
  }

  it('does not suppress InvalidCharacterError from metadata collection', async () => {
    const metadata = new MetadataCollector({});
    const parser = new VorbisStream(metadata, {});
    const error = new DOMException('metadata collection failed', 'InvalidCharacterError');
    vi.spyOn(metadata, 'addTag').mockRejectedValueOnce(error);

    await expect(
      parser.addTag('METADATA_BLOCK_PICTURE', pictureComment().slice('METADATA_BLOCK_PICTURE='.length))
    ).rejects.toSatisfy(caught => caught === error);
    expect(metadata.quality.warnings).toHaveLength(0);
  });

  it('yields comments without consuming format-specific trailing bytes', () => {
    const packet = commentList('Vendor', ['title=Héllo=world', 'ARTIST=Artist']);
    const decoder = new VorbisDecoder(Buffer.concat([Buffer.from([0xaa]), packet, Buffer.from([1, 0xff])]), 1);
    const { vendor, comments } = decoder.parseCommentList();
    expect(vendor).toBe('Vendor');
    expect(comments.next()).toStrictEqual({
      value: { key: 'TITLE', value: 'Héllo=world', len: text('title=Héllo=world').length },
      done: false
    });
    expect(comments.next()).toStrictEqual({
      value: { key: 'ARTIST', value: 'Artist', len: text('ARTIST=Artist').length },
      done: false
    });
    expect(comments.next().done).toBe(true);
    expect(decoder.remaining).toBe(2);
  });

  for (const reader of readers) {
    describe(reader.name, () => {
      function setup(options: IOptions = {}) {
        const metadata = new MetadataCollector(options);
        const parser = reader.create(metadata, options);
        return {
          metadata,
          parser,
          parse: async (data: Uint8Array) => {
            if (parser instanceof FlacParser) {
              await parser.parseComment(data);
            } else {
              await parser.parsePage(
                PageHeader.get(Buffer.alloc(PageHeader.len), 0),
                Buffer.concat([reader.prefix, data])
              );
              await parser.flush();
            }
          }
        };
      }

      it('preserves comment order, UTF-8, embedded equals signs and tool policy', async () => {
        const { metadata, parser, parse } = setup();
        await parse(commentList('Vendor', ['title=Héllo=world', 'ARTIST=First', 'ARTIST=Second', 'ENCODER=Encoder']));
        expect(metadata.common.title).toBe('Héllo=world');
        expect(metadata.common.artists).toStrictEqual(['First', 'Second']);
        expect(metadata.native.vorbis.map(tag => tag.id)).toStrictEqual(['TITLE', 'ARTIST', 'ARTIST', 'ENCODER']);
        expect(metadata.format.tool).toBe(reader.name === 'FLAC' ? 'Encoder' : undefined);
        if (parser instanceof VorbisStream) {
          expect(parser.isMetadataComplete).toBe(true);
        }
      });

      // Picard Tag Mapping: AcoustID Fingerprint uses ACOUSTID_FINGERPRINT.
      for (const key of ['ACOUSTID_FINGERPRINT', 'acoustid_fingerprint', 'ACOUSTID_ID_FINGERPRINT']) {
        it(`maps the AcoustID fingerprint field ${key}`, async () => {
          const { metadata, parse } = setup();
          await parse(commentList('Vendor', [`${key}=AQAAAA`, 'ACOUSTID_ID=keep-id']));
          expect(metadata.common.acoustIdFingerprint).toBe('AQAAAA');
          expect(metadata.common.acoustId).toBe('keep-id');
        });
      }

      // Picard writes the key to KEY; Mp3tag writes it to INITIALKEY.
      for (const key of ['KEY', 'INITIALKEY', 'initialkey']) {
        it(`maps the musical key field ${key}`, async () => {
          const { metadata, parse } = setup();
          await parse(commentList('Vendor', [`${key}=8A`]));
          expect(metadata.common.key).toBe('8A');
        });
      }

      for (const vendor of ['', 'Vendor']) {
        it(`accepts an empty list with vendor=${JSON.stringify(vendor)}`, async () => {
          const { metadata, parse } = setup();
          metadata.setFormat('tool', 'Existing tool');
          await parse(commentList(vendor, []));
          expect(metadata.format.tool).toBe(reader.name === 'FLAC' && vendor ? vendor : 'Existing tool');
          expect(metadata.native.vorbis).toBeUndefined();
        });
      }

      it('decodes picture comments through the existing picture handler', async () => {
        const { metadata, parse } = setup();
        await parse(commentList('Vendor', [pictureComment()]));
        const picture = metadata.common.picture[0];
        expect(picture.format).toBe('image/jpeg');
        expect(picture.type).toBe('Cover (front)');
        expect(picture.data).toStrictEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
      });

      it('skips covers before decoding Base64', async () => {
        const { metadata, parse } = setup({ skipCovers: true });
        const decoder = useBrowserDecoder();
        await parse(commentList('Vendor', ['METADATA_BLOCK_PICTURE=!invalid Base64', 'TITLE=Kept']));
        expect(decoder.mock.calls).toHaveLength(0);
        expect(metadata.common.picture).toBeUndefined();
        expect(metadata.native.vorbis.map(tag => tag.id)).toStrictEqual(['TITLE']);
        expect(metadata.common.title).toBe('Kept');
        expect(metadata.quality.warnings).toHaveLength(0);
      });

      for (const invalid of ['SGVs!bG8=', 'AA=']) {
        it(`warns and continues after browser base64 rejection of ${JSON.stringify(invalid)}`, async () => {
          const { metadata, parser, parse } = setup();
          const data = commentList('Vendor', [
            'TITLE=Before',
            `METADATA_BLOCK_PICTURE=${invalid}`,
            'ARTIST=After',
            pictureComment(),
            'ALBUM=Last'
          ]);
          useBrowserDecoder();

          await parse(data);

          expect(metadata.common.title).toBe('Before');
          expect(metadata.common.artist).toBe('After');
          expect(metadata.common.album).toBe('Last');
          expect(metadata.common.picture).toHaveLength(1);
          expect(metadata.common.picture[0].data).toStrictEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
          expect(metadata.native.vorbis.map(tag => tag.id)).toStrictEqual([
            'TITLE',
            'ARTIST',
            'METADATA_BLOCK_PICTURE',
            'ALBUM'
          ]);
          expect(metadata.quality.warnings).toStrictEqual([
            { message: 'Invalid base64 in METADATA_BLOCK_PICTURE; picture skipped' }
          ]);
          if (parser instanceof VorbisStream) {
            expect(parser.isMetadataComplete).toBe(true);
          }
        });
      }

      it('does not suppress other browser decoder errors', async () => {
        const { metadata, parse } = setup();
        const data = commentList('Vendor', [pictureComment()]);
        const error = new Error('decoder failed');
        useBrowserDecoder();
        vi.spyOn(globalThis, 'atob').mockImplementation(() => {
          throw error;
        });

        await expect(parse(data)).rejects.toSatisfy(caught => caught === error);
        expect(metadata.quality.warnings).toHaveLength(0);
      });

      for (const [decoder, value] of [
        ['Node.js', 'AQID'],
        ['Node.js', '%%%broken%%%'],
        ['Node.js', ''],
        ['browser', 'AQID']
      ]) {
        it(`skips malformed picture data ${JSON.stringify(value)} with a warning (${decoder})`, async () => {
          const { metadata, parse } = setup();
          if (decoder === 'browser') {
            useBrowserDecoder();
          }

          await parse(
            commentList('Vendor', ['TITLE=Before', `METADATA_BLOCK_PICTURE=${value}`, pictureComment(), 'ALBUM=After'])
          );

          expect(metadata.common.title).toBe('Before');
          expect(metadata.common.album).toBe('After');
          expect(metadata.common.picture).toHaveLength(1);
          expect(metadata.quality.warnings).toHaveLength(1);
          expect(metadata.quality.warnings[0].message).toMatch(/^Malformed METADATA_BLOCK_PICTURE; picture skipped: /);
        });
      }

      for (const [name, payload, message, countError] of [
        ['vendor length', Buffer.alloc(3), 'Truncated Vorbis comment length', false],
        ['vendor string', uint32(5), 'Vorbis comment length 5 exceeds remaining data 0', false],
        ['comment count', uint32(0), 'Truncated Vorbis comment length', false],
        [
          'forged count',
          Buffer.concat([uint32(0), uint32(0xffffffff)]),
          'Vorbis comment count 4294967295 exceeds remaining data',
          true
        ],
        [
          'comment string',
          Buffer.concat([uint32(0), uint32(1), uint32(5)]),
          'Vorbis comment length 5 exceeds remaining data 0',
          false
        ],
        [
          'later comment length',
          Buffer.concat([uint32(0), uint32(2), text('a'), Buffer.alloc(3)]),
          'Truncated Vorbis comment length',
          false
        ]
      ] as const) {
        it(`rejects malformed ${name} with a structured error`, async () => {
          const { parser, parse } = setup();
          await expect(parse(payload)).rejects.toSatisfy(error => {
            expect(error).toBeInstanceOf(UnexpectedFileContentError);
            expect(error.message).toBe(message);
            expect(error.fileType).toBe(reader.name === 'FLAC' && countError ? 'FLAC' : 'Vorbis');
            return true;
          });
          if (parser instanceof VorbisStream) {
            expect(parser.isMetadataComplete).toBe(false);
          }
        });
      }
    });
  }
});

describe('Public structural Vorbis decoder', () => {
  it('rejects invalid comment limits before consuming input in every public entry point', () => {
    const data = commentList('Vendor', ['TITLE=One']);
    for (const maxComments of [Number.NaN, -1, 0.5, Number.NEGATIVE_INFINITY, 2 ** 53]) {
      expect(() => new StructuralVorbisDecoder(data, 0, { maxComments })).to.throw(RangeError, 'maxComments');
      expect(() => parseVorbisComment(data, { maxComments })).to.throw(RangeError, 'maxComments');
      const decoder = new StructuralVorbisDecoder(data);
      expect(() => decoder.parseCommentList(undefined, maxComments)).to.throw(RangeError, 'maxComments');
      expect(decoder.remaining).toBe(data.length);
      expect(Array.from(decoder.parseCommentList().comments)[0].value).toBe('One');
    }
  });

  it('accepts zero, safe-integer and unlimited comment limits without bypassing physical bounds', () => {
    expect(parseVorbisComment(commentList('', []), { maxComments: 0 })).toStrictEqual({ vendor: '', comments: [] });
    const data = commentList('Vendor', ['TITLE=One']);
    expect(() => parseVorbisComment(data, { maxComments: 0 })).to.throw(VorbisCommentError, 'entry limit 0');
    for (const maxComments of [1, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY]) {
      expect(parseVorbisComment(data, { maxComments }).comments[0].value).toBe('One');
      const decoder = new StructuralVorbisDecoder(data, 0, { maxComments });
      expect(Array.from(decoder.parseCommentList().comments)[0].value).toBe('One');
      const override = new StructuralVorbisDecoder(data, 0, { maxComments: 0 });
      expect(Array.from(override.parseCommentList(undefined, maxComments).comments)[0].value).toBe('One');
    }
    const forged = Buffer.concat([text(''), uint32(1)]);
    expect(() => parseVorbisComment(forged, { maxComments: Number.POSITIVE_INFINITY })).to.throw(
      VorbisCommentError,
      'count 1 exceeds remaining data'
    );
  });

  it('validates offsets and accepts an empty decoder positioned exactly at the end', () => {
    const data = commentList('Vendor', []);
    for (const offset of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, data.length + 1]) {
      expect(() => new StructuralVorbisDecoder(data, offset)).to.throw(RangeError, 'Invalid Vorbis Comment offset');
    }
    const empty = new StructuralVorbisDecoder(data, data.length);
    expect(empty.remaining).toBe(0);
    expect(() => empty.readInt32()).to.throw(VorbisCommentError, 'Truncated Vorbis comment length');
    const decoder = new StructuralVorbisDecoder(Buffer.concat([Buffer.from([0xaa]), data]), 1);
    expect(decoder.parseCommentList().vendor).toBe('Vendor');
    expect(decoder.remaining).toBe(0);
  });

  it('rejects missing and empty field names by default while allowing explicit permissive decoding', () => {
    for (const field of ['NO_SEPARATOR', '=value', '']) {
      const data = commentList('Vendor', [field]);
      expect(() => parseVorbisComment(data)).to.throw(VorbisCommentError, 'index 0: missing field separator');
      expect(() => parseVorbisComment(data, { createError: message => new SyntaxError(message) })).to.throw(
        SyntaxError,
        'index 0: missing field separator'
      );
      expect(parseVorbisComment(data, { requireFieldSeparator: false })).toStrictEqual({
        vendor: 'Vendor',
        comments: [{ key: '', value: field.startsWith('=') ? field.slice(1) : field }]
      });
    }
    expect(parseVorbisComment(commentList('', []))).toStrictEqual({ vendor: '', comments: [] });
  });

  it('enforces exact comment-count limits and preserves the selected error factory', () => {
    const data = commentList('Vendor', ['TITLE=One', 'ARTIST=Two']);
    expect(parseVorbisComment(data, { maxComments: 2 }).comments.length).toBe(2);
    expect(() =>
      parseVorbisComment(data, { maxComments: 1, createError: message => new SyntaxError(message) })
    ).to.throw(SyntaxError, 'entry limit 1');
    const decoder = new StructuralVorbisDecoder(data);
    expect(() => decoder.parseCommentList(message => new SyntaxError(message), 1)).to.throw(
      SyntaxError,
      'entry limit 1'
    );
    const excessive = Buffer.concat([
      text(''),
      uint32(DEFAULT_MAX_COMMENT_COUNT + 1),
      Buffer.alloc((DEFAULT_MAX_COMMENT_COUNT + 1) * 4)
    ]);
    expect(() => new StructuralVorbisDecoder(excessive).parseCommentList()).to.throw(
      VorbisCommentError,
      `entry limit ${DEFAULT_MAX_COMMENT_COUNT}`
    );
    const forged = Buffer.concat([text(''), uint32(1)]);
    expect(() => new StructuralVorbisDecoder(forged).parseCommentList()).to.throw(
      VorbisCommentError,
      'count 1 exceeds remaining data'
    );
  });

  it('preserves key spelling and duplicates while the reader normalizes keys', () => {
    const data = commentList('Vendor', ['artist=One', 'artist=Two', 'ARTIST=Three', 'empty=', 'Text=a=b']);
    const parsed = parseVorbisComment(data);
    expect(parsed).toStrictEqual({
      vendor: 'Vendor',
      comments: [
        { key: 'artist', value: 'One' },
        { key: 'artist', value: 'Two' },
        { key: 'ARTIST', value: 'Three' },
        { key: 'empty', value: '' },
        { key: 'Text', value: 'a=b' }
      ]
    });
    const decoder = new StructuralVorbisDecoder(data);
    expect(Array.from(decoder.parseCommentList().comments).map(comments => comments.key)).toStrictEqual([
      'artist',
      'artist',
      'ARTIST',
      'empty',
      'Text'
    ]);
    expect(decoder.remaining).toBe(0);
    const reader = new VorbisDecoder(data);
    expect(Array.from(reader.parseCommentList().comments).map(comments => comments.key)).toStrictEqual([
      'ARTIST',
      'ARTIST',
      'ARTIST',
      'EMPTY',
      'TEXT'
    ]);
    expect(() => parseVorbisComment(data, { maxComments: 3 })).toThrow(/entry limit/);
    expect(() => parseVorbisComment(data.subarray(0, -1))).toThrow(/remaining data/);
    expect(() => parseVorbisComment(Buffer.concat([data, Buffer.alloc(1)]))).toThrow(/trailing/);
  });
});
