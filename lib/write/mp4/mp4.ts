import * as Token from 'token-types';
import type { WriteChunk } from '../core/chunks.js';
import { InvalidFileError, UnsupportedFeatureError } from '../core/errors.js';
import type { ByteSource } from '../core/source.shared.js';
import type { WriteOptions } from '../core/types.js';
import type { InternalPatch } from '../mapping/common.js';
import { type AtomBudget, atom, type Box, boxes, copyBox, fourcc, header, limit, maxAtoms, zeros } from './atoms.js';
import { chapterUpdate } from './chapters.js';
import { relocateFragments, replacedRange } from './fragments.js';
import { editItems, replacedItemKeys } from './tags.js';

/**
 * Rebuild moov and optionally insert chapter media immediately after it; copy source media unchanged.
 * Relocate stco/co64 offsets after the movie by the combined metadata and chapter-media size delta.
 * The fragments of a fragmented file move as well, see relocateFragments.
 * https://developer.apple.com/documentation/quicktime-file-format/chunk_offset_atom
 * @param changed The fields of the patch which differ from the file: the user data text of others is kept
 */
export async function buildMp4Update(
  source: ByteSource,
  patch: InternalPatch,
  options: WriteOptions,
  changed = patch
): Promise<{ chunks: WriteChunk[]; paddingBytes: number }> {
  if (options.padding !== undefined) {
    throw new UnsupportedFeatureError('MP4 padding options are not supported');
  }
  if (options.replaceId3) {
    throw new UnsupportedFeatureError('replaceId3 is not supported for MP4');
  }
  const top: Box[] = [];
  let start = 0;
  while (start < source.size) {
    const bytes = await source.read(start, Math.min(16, source.size - start));
    // Parse the header against the physical file boundary, without reading payloads.
    if (bytes.length < 8) {
      throw new InvalidFileError('Truncated MP4 header');
    }
    const raw = Token.UINT32_BE.get(bytes, 0);
    const size =
      raw === 1
        ? bytes.length < 16
          ? 0
          : Number(Token.UINT64_BE.get(bytes, 8))
        : raw === 0
          ? source.size - start
          : raw;
    const h = raw === 1 ? 16 : 8;
    if (!Number.isSafeInteger(size) || size < h || size > source.size - start) {
      throw new InvalidFileError('Invalid MP4 top-level size');
    }
    const box = { type: fourcc(bytes, 4), start, end: start + size, header: h };
    if (['meta', 'meco', 'iloc', 'saio', 'cmov'].includes(box.type)) {
      throw new UnsupportedFeatureError('Top-level MP4 metadata is not supported');
    }
    if (top.length >= maxAtoms) {
      throw new UnsupportedFeatureError('MP4 atom count exceeds limit');
    }
    top.push(box);
    start += size;
  }
  const movies = top.filter(b => b.type === 'moov');
  if (movies.length !== 1 || !top.some(b => b.type === 'mdat')) {
    throw new InvalidFileError('MP4 requires one moov and media data');
  }
  const movie = movies[0];
  // A segment index locates its fragments relative to its own end, which a movie in between would move apart.
  // https://www.w3.org/TR/mse-byte-stream-format-isobmff/
  if (top.some(b => (b.type === 'sidx' || b.type === 'ssix') && b.start < movie.start)) {
    throw new UnsupportedFeatureError('MP4 segment index preceding the movie is not supported');
  }
  const fragmented = top.some(b => b.type === 'moof');
  if (movie.end - movie.start > limit) {
    throw new UnsupportedFeatureError('MP4 movie metadata exceeds 64 MiB');
  }
  const original = await source.read(movie.start, movie.end - movie.start);
  // The samples of a chapter track are in the fragments, and a chapter list is bound to the duration of the movie
  if (fragmented && patch.chapters?.length) {
    throw new UnsupportedFeatureError('Chapter writing is not supported for fragmented MP4');
  }
  const chapterEdit =
    patch.chapters === undefined
      ? undefined
      : chapterUpdate(
          original,
          header(original, 0, original.length),
          patch.chapters,
          options.mp4ChapterFormat ?? 'nero'
        );
  if (fragmented && chapterEdit?.removedTrackStarts.size) {
    throw new UnsupportedFeatureError('Chapter removal is not supported for fragmented MP4');
  }
  // Chapters are not written to a fragmented file: no chapter media is inserted before its fragments
  const chapterTrack = chapterEdit?.quickTime;
  const chapterMediaLength = chapterTrack?.media.length ?? 0;
  const containers = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta']);
  let metadataCount = 0;
  let budget: AtomBudget = { remaining: maxAtoms };
  let offsetTables = 0;
  let offsetCount = 0;
  /** Whether a chunk offset of the current build refers to media following the movie, which moves by the size delta */
  let relocates = false;
  const media = top.filter(b => b.type === 'mdat');
  const containsMedia = (offset: number) => {
    let low = 0;
    let high = media.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const box = media[mid];
      if (offset < box.start + box.header) {
        high = mid - 1;
      } else if (offset >= box.end) {
        low = mid + 1;
      } else {
        return true;
      }
    }
    return false;
  };
  const preflightBudget = { remaining: maxAtoms };
  const rootChildren = boxes(original, movie.header, original.length, preflightBudget);
  const userData = rootChildren.filter(b => b.type === 'udta');
  const existingMeta =
    rootChildren.some(b => b.type === 'meta') ||
    userData.some(b => boxes(original, b.start + b.header, b.end, preflightBudget).some(c => c.type === 'meta'));
  const newMeta = () => {
    const handler = atom(
      'hdlr',
      zeros,
      zeros,
      Uint8Array.from('mdir', c => c.charCodeAt(0)),
      new Uint8Array(12),
      new Uint8Array(1)
    );
    return atom('meta', zeros, handler, editItems(new Uint8Array(), patch, budget));
  };
  const replacedKeys = replacedItemKeys(changed);
  const rebuild = (bytes: Uint8Array, box: Box, delta: number, depth = 0, path = ''): Uint8Array => {
    path = `${path}/${box.type}`;
    if (depth > 32) {
      throw new InvalidFileError('MP4 nesting exceeds limit');
    }
    if (chapterEdit) {
      if (path === '/moov/trak' && chapterEdit.removedTrackStarts.has(box.start)) {
        return new Uint8Array();
      }
      // Every place the reader takes a Nero list from
      if (path === '/moov/udta/chpl' || path === '/moov/chpl') {
        return new Uint8Array();
      }
      if (path === '/moov/trak/tref') {
        const references = boxes(bytes, box.start + box.header, box.end, budget).filter(ref => ref.type !== 'chap');
        const parts = references.map(ref => copyBox(bytes, ref));
        if (chapterTrack?.referenceStarts.has(box.start)) {
          parts.push(chapterTrack.reference);
        }
        return parts.length ? atom('tref', ...parts) : new Uint8Array();
      }
      // Only the movie header the offset was taken from: an atom of that name may occur elsewhere
      if (path === '/moov/mvhd' && chapterTrack) {
        const updated = new Uint8Array(copyBox(bytes, box));
        Token.UINT32_BE.put(updated, chapterTrack.nextTrackIdOffset - box.start, chapterTrack.nextTrackId);
        return updated;
      }
    }
    // User data text has the name of the metadata item, except '©com', which is the composer in user data:
    // https://developer.apple.com/documentation/quicktime-file-format/user_data_atoms
    if (path.startsWith('/moov/udta/©') && replacedKeys.has(box.type === '©com' ? '©wrt' : box.type)) {
      return new Uint8Array();
    }
    if (['iloc', 'saio', 'cmov', 'meco'].includes(box.type)) {
      throw new UnsupportedFeatureError(`Unsupported MP4 offset structure: ${box.type}`);
    }
    if (box.type === 'dref') {
      const start = box.start + box.header;
      if (box.end - start < 8 || Token.UINT32_BE.get(bytes, start) !== 0) {
        throw new InvalidFileError('Invalid MP4 data reference');
      }
      const references = boxes(bytes, start + 8, box.end, budget);
      if (references.length !== Token.UINT32_BE.get(bytes, start + 4)) {
        throw new InvalidFileError('Invalid MP4 data reference count');
      }
      for (const ref of references) {
        if (
          ref.type !== 'url ' ||
          ref.end - ref.start !== ref.header + 4 ||
          Token.UINT32_BE.get(bytes, ref.start + ref.header) !== 1
        ) {
          throw new UnsupportedFeatureError('External MP4 data references are not supported');
        }
      }
    }
    if (box.type === 'stco' || box.type === 'co64') {
      offsetTables++;
      const body = bytes.subarray(box.start + box.header, box.end);
      if (body.length < 8 || Token.UINT32_BE.get(body, 0) !== 0) {
        throw new InvalidFileError('Invalid chunk-offset table');
      }
      const count = Token.UINT32_BE.get(body, 4);
      const width = box.type === 'stco' ? 4 : 8;
      if (count > (body.length - 8) / width || body.length !== 8 + count * width) {
        throw new InvalidFileError('Truncated chunk-offset table');
      }
      offsetCount += count;
      if (offsetCount > 5_000_000) {
        throw new UnsupportedFeatureError('MP4 chunk-offset count exceeds limit');
      }
      let wide = width === 8;
      for (let i = 0; i < count; i++) {
        const pos = 8 + i * width;
        const offset = width === 4 ? BigInt(Token.UINT32_BE.get(body, pos)) : Token.UINT64_BE.get(body, pos);
        if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new UnsupportedFeatureError('MP4 offset exceeds safe range');
        }
        const physical = Number(offset);
        if (!containsMedia(physical)) {
          throw new UnsupportedFeatureError('MP4 chunk references external or non-media data');
        }
        if (physical >= movie.end) {
          relocates = true;
        }
        const updated = offset + BigInt(physical >= movie.end ? delta + chapterMediaLength : 0);
        if (updated > 0xffffffffn) {
          wide = true;
        }
      }
      const output = new Uint8Array(8 + count * (wide ? 8 : 4));
      Token.UINT32_BE.put(output, 4, count);
      for (let i = 0; i < count; i++) {
        const pos = 8 + i * width;
        const original = width === 4 ? BigInt(Token.UINT32_BE.get(body, pos)) : Token.UINT64_BE.get(body, pos);
        const offset = original + BigInt(original >= BigInt(movie.end) ? delta + chapterMediaLength : 0);
        if (wide) {
          Token.UINT64_BE.put(output, 8 + i * 8, offset);
        } else {
          Token.UINT32_BE.put(output, 8 + i * 4, Number(offset));
        }
      }
      return atom(wide ? 'co64' : 'stco', output);
    }
    if (box.type === 'meta') {
      if (!['/moov/meta', '/moov/udta/meta'].includes(path)) {
        throw new UnsupportedFeatureError('Track-level MP4 metadata is not supported');
      }
      if (++metadataCount > 1) {
        throw new UnsupportedFeatureError('Multiple MP4 metadata containers are not supported');
      }
      const body = box.start + box.header;
      if (box.end - body < 4 || Token.UINT32_BE.get(bytes, body) !== 0) {
        throw new UnsupportedFeatureError('Unsupported MP4 meta version');
      }
      const children = boxes(bytes, body + 4, box.end, budget);
      if (children.some(child => ['iloc', 'saio', 'keys'].includes(child.type))) {
        throw new UnsupportedFeatureError('Unsupported MP4 metadata offset/key structure');
      }
      const handler = children.find(c => c.type === 'hdlr');
      if (
        !handler ||
        handler.end - handler.start < handler.header + 12 ||
        fourcc(bytes, handler.start + handler.header + 8) !== 'mdir'
      ) {
        throw new UnsupportedFeatureError('Only iTunes mdir metadata is writable');
      }
      const lists = children.filter(c => c.type === 'ilst');
      if (lists.length > 1) {
        throw new InvalidFileError('Duplicate MP4 item lists');
      }
      return atom(
        'meta',
        zeros,
        ...children.map(c =>
          c.type === 'ilst' ? editItems(bytes.subarray(c.start + c.header, c.end), patch, budget) : copyBox(bytes, c)
        ),
        ...(lists.length ? [] : [editItems(new Uint8Array(), patch, budget)])
      );
    }
    if (containers.has(box.type)) {
      const parts = boxes(bytes, box.start + box.header, box.end, budget).map(c =>
        rebuild(bytes, c, delta, depth + 1, path)
      );
      if (
        path === '/moov/trak' &&
        chapterTrack?.ownerStarts.has(box.start) &&
        !chapterTrack.ownersWithReferences.has(box.start)
      ) {
        parts.push(atom('tref', chapterTrack.reference));
      }
      if (path === '/moov' && chapterTrack) {
        const offset = movie.end + delta + 8;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(source.size + delta + chapterMediaLength)) {
          throw new UnsupportedFeatureError('QuickTime chapter offset exceeds safe range');
        }
        // The chapter media follows the movie: its chunk offset depends on the size delta
        relocates = true;
        parts.push(chapterTrack.buildTrack(offset));
      }
      if (path === '/moov/udta' && box.start === userData[0]?.start) {
        if (!existingMeta) {
          parts.push(newMeta());
        }
        if (chapterEdit?.list) {
          parts.push(chapterEdit.list);
        }
      }
      if (path === '/moov' && userData.length === 0 && (chapterEdit?.list || !existingMeta)) {
        parts.push(
          atom('udta', ...(chapterEdit?.list ? [chapterEdit.list] : []), ...(!existingMeta ? [newMeta()] : []))
        );
      }
      return atom(box.type, ...parts);
    }
    return copyBox(bytes, box);
  };
  const build = (delta: number) => {
    metadataCount = 0;
    budget = { remaining: maxAtoms };
    offsetTables = 0;
    offsetCount = 0;
    relocates = false;
    const result = rebuild(original, header(original, 0, original.length), delta);
    if (!offsetTables) {
      throw new UnsupportedFeatureError('MP4 requires a chunk-offset table');
    }
    if (result.length > limit) {
      throw new UnsupportedFeatureError('MP4 movie metadata exceeds 64 MiB');
    }
    return result;
  };
  // The movie is built for an assumed size delta, as its chunk offsets depend on its own size.
  // Rebuild until the assumed delta is the delta of the result: promoting stco to co64 grows the movie again.
  let delta = 0;
  let updated = build(delta);
  for (let pass = 0; relocates && updated.length - original.length !== delta; pass++) {
    if (pass === 16) {
      throw new UnsupportedFeatureError('MP4 chunk offset promotion did not converge');
    }
    delta = updated.length - original.length;
    updated = build(delta);
  }
  delta = updated.length - original.length;
  const replacements = fragmented && delta ? await relocateFragments(source, top, movie.end, delta) : [];
  return {
    chunks: [
      ...replacedRange(source, 0, movie.start, replacements),
      updated,
      ...(chapterTrack ? [chapterTrack.media] : []),
      ...replacedRange(source, movie.end, source.size, replacements)
    ],
    paddingBytes: 0
  };
}
