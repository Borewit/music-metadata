import { textEncode } from '@borewit/text-codec';
import { riffInfoTagMap } from '../../riff/RiffInfoTagMap.js';
import { originationDate, parseOriginationDate } from '../../wav/OriginationDate.js';
import { decodeAscii } from '../core/bytes.js';
import type { WriteChunk } from '../core/chunks.js';
import { InvalidFileError, UnsupportedFeatureError } from '../core/errors.js';
import { normalizeNumberPair, textValues } from '../core/patch.js';
import { type ByteSource, openSource } from '../core/source.browser.js';
import type { TextPatch, WriteOptions } from '../core/types.js';
import { buildId3Update } from '../id3v2/id3v2.js';
import type { InternalPatch } from '../mapping/common.js';

const MAX_INFO_BYTES = 16 * 1024 * 1024;
const MAX_CHUNKS = 100_000;

/** Rebuild RIFF framing while streaming all non-ID3 chunks unchanged. */
export async function buildWavUpdate(source: ByteSource, patch: InternalPatch, options: WriteOptions) {
  const header = await source.read(0, 12);
  if (
    String.fromCharCode(...header.subarray(0, 4)) !== 'RIFF' ||
    String.fromCharCode(...header.subarray(8, 12)) !== 'WAVE'
  ) {
    throw new UnsupportedFeatureError('Only RIFF/WAVE containers are supported');
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const end = view.getUint32(4, true) + 8;
  if (end < 12 || end > source.size) {
    throw new InvalidFileError('Invalid RIFF size');
  }
  const chunks: WriteChunk[] = [];
  const info: InfoList[] = [];
  let tag: Uint8Array = new Uint8Array(0);
  let hasTag = false;
  let hasFormat = false;
  let dataChunk: Extract<WriteChunk, { source: ByteSource }> | undefined;
  let count = 0;
  for (let offset = 12; offset < end; ) {
    if (++count > MAX_CHUNKS) {
      throw new InvalidFileError('Too many RIFF chunks');
    }
    if (offset + 8 > end) {
      throw new InvalidFileError('Truncated RIFF chunk header');
    }
    const chunk = await source.read(offset, 8);
    const id = String.fromCharCode(...chunk.subarray(0, 4));
    const size = new DataView(chunk.buffer, chunk.byteOffset, 8).getUint32(4, true);
    const length = 8 + size + (size % 2);
    if (offset + length > end) {
      throw new InvalidFileError('RIFF chunk exceeds container size');
    }
    if (id === 'id3 ' || id === 'ID3 ') {
      if (hasTag) {
        throw new UnsupportedFeatureError('Multiple WAV ID3 chunks are not supported');
      }
      if (size > 64 * 1024 * 1024 + 20) {
        throw new InvalidFileError('WAV ID3 chunk exceeds 64 MiB');
      }
      tag = await source.read(offset + 8, size);
      if (size < 10 || String.fromCharCode(...tag.subarray(0, 3)) !== 'ID3') {
        throw new InvalidFileError('Invalid WAV ID3 chunk');
      }
      hasTag = true;
    } else {
      if (id === 'fmt ') {
        if (size < 16) {
          throw new InvalidFileError('Truncated WAV format chunk');
        }
        hasFormat = true;
      }
      if (id === 'LIST' && size >= 4 && decodeAscii(await source.read(offset + 8, 4)) === 'INFO') {
        info.push({ index: chunks.length, offset: offset + 8, size });
      }
      const bextDate = offset + 8 + originationDate.offset;
      if (
        id === 'bext' &&
        patch.recordingDate !== undefined &&
        size >= originationDate.offset + originationDate.length
      ) {
        const date = updateOriginationDate(await source.read(bextDate, originationDate.length), patch.recordingDate);
        const dateEnd = bextDate + originationDate.length;
        chunks.push({ source, offset, length: bextDate - offset }, date, {
          source,
          offset: dateEnd,
          length: offset + length - dateEnd
        });
      } else {
        const chunk = { source, offset, length };
        chunks.push(chunk);
        if (id === 'data') {
          dataChunk ??= chunk;
        }
      }
    }
    offset += length;
  }
  if (!hasFormat || !dataChunk) {
    throw new InvalidFileError('WAV requires fmt and data chunks');
  }
  patch = await removeInfoFields(source, chunks, info, patch);
  // The ID3 chunk is written behind the audio: only what is removed before the audio moves it
  const dataOffset = chunks
    .slice(0, chunks.indexOf(dataChunk))
    .reduce((sum, chunk) => sum + chunk.length, header.length);
  const move = { offset: dataChunk.offset + 8, shift: dataOffset - dataChunk.offset };
  const tagSource = await openSource(tag);
  let update: Awaited<ReturnType<typeof buildId3Update>>;
  try {
    update = await buildId3Update(tagSource, patch, options, move);
    // Zero bytes may follow the tag within its chunk, as padding
    if (tag.subarray(tag.length - update.audioLength).some(byte => byte !== 0)) {
      throw new InvalidFileError('Unexpected bytes after WAV ID3 tag');
    }
  } finally {
    await tagSource.close();
  }
  const id3Header = new Uint8Array(8);
  id3Header.set([105, 100, 51, 32]);
  new DataView(id3Header.buffer).setUint32(4, update.metadata.length, true);
  chunks.push(id3Header, update.metadata);
  if (update.metadata.length % 2) {
    chunks.push(new Uint8Array(1));
  }
  const riffSize = 4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (riffSize > 0xffffffff) {
    throw new UnsupportedFeatureError('WAV exceeds RIFF 32-bit size limit');
  }
  view.setUint32(4, riffSize, true);
  // Bytes outside the declared RIFF container remain outside it.
  if (end < source.size) {
    chunks.push({ source, offset: end, length: source.size - end });
  }
  return { chunks: [header, ...chunks], paddingBytes: update.paddingBytes };
}

/**
 * The origination date is read when the ID3 chunk holds no recording date: keep it the same as the one which is written,
 * or clear it when the recording date is removed, or is not a full date.
 */
function updateOriginationDate(stored: Uint8Array, patch: TextPatch): Uint8Array {
  // Of several values, the reader uses the last one
  const date = parseOriginationDate(textValues(patch)?.at(-1) ?? '');
  if (date !== undefined && date === parseOriginationDate(decodeAscii(stored))) {
    return stored;
  }
  return date === undefined ? new Uint8Array(originationDate.length) : textEncode(date, 'ascii');
}

/** An INFO list: its place in the chunks which are written, and its data in the source. */
interface InfoList {
  index: number;
  offset: number;
  size: number;
}

/** The RIFF INFO fields by the common field they are read as. */
const infoFields = new Map<string, string[]>();
for (const [id, field] of Object.entries(riffInfoTagMap) as [string, string][]) {
  infoFields.set(field, [...(infoFields.get(field) ?? []), id]);
}

/** Look for fields in an INFO list which is too large to rebuild, reading the headers of its fields only. */
async function hasInfoField(source: ByteSource, start: number, listSize: number, ids: Set<string>): Promise<boolean> {
  const end = start + listSize;
  let count = 0;
  for (let offset = start + 4; offset + 8 <= end; ) {
    if (++count > MAX_CHUNKS) {
      throw new InvalidFileError('Too many RIFF INFO fields');
    }
    const header = await source.read(offset, 8);
    const size = new DataView(header.buffer, header.byteOffset, 8).getUint32(4, true);
    if (size > end - offset - 8) {
      // Damaged: the parser reads no field from here on
      return false;
    }
    if (ids.has(String.fromCharCode(...header.subarray(0, 4)))) {
      return true;
    }
    offset += 8 + size + (size % 2);
  }
  return false;
}

/**
 * RIFF INFO is read next to the ID3 chunk, which is the one written: an INFO value shows when the ID3 field is removed,
 * and an INFO date keeps supplying the year. Remove the INFO fields which the patch sets or clears.
 * @returns The patch to write to ID3: when half of the track is cleared, the other half is the one which the parser
 *   reads from the file, as the INFO track field holds both
 */
async function removeInfoFields(
  source: ByteSource,
  chunks: WriteChunk[],
  info: InfoList[],
  patch: InternalPatch
): Promise<InternalPatch> {
  const fields = new Set<string>();
  for (const [field, value] of Object.entries(patch)) {
    if (field !== 'native' && value !== undefined) {
      fields.add(field);
    }
  }
  // An INFO track field holds the number and the total. A half which is set shows over it, so the field is removed
  // only when the track is replaced or cleared, or half of it is cleared.
  const track = normalizeNumberPair(patch.track, 'track');
  const partial = !!track && (track.no === undefined) !== (track.of === undefined);
  if (
    track === null ||
    (track && (track.no === null || track.of === null || (track.no !== undefined && track.of !== undefined)))
  ) {
    fields.add('trackNumber');
  }
  // A date supplies the year.
  for (const [field, alias] of [
    ['date', 'year'],
    ['year', 'date']
  ]) {
    if (fields.has(field)) {
      fields.add(alias);
    }
  }
  const ids = new Set([...fields].flatMap(field => infoFields.get(field) ?? []));
  let trackRemoved = false;
  // A list is read only when the patch can affect it, one at a time.
  for (const { index, offset: start, size: listSize } of ids.size > 0 ? info : []) {
    if (listSize > MAX_INFO_BYTES) {
      if (await hasInfoField(source, start, listSize, ids)) {
        // The value would stay in the file
        throw new InvalidFileError('RIFF INFO list exceeds 16 MiB');
      }
      continue;
    }
    const data = await source.read(start, listSize);
    const kept: Uint8Array[] = [];
    let removed = false;
    let removedTrack = false;
    let offset = 4;
    while (offset + 8 <= data.length) {
      const id = String.fromCharCode(...data.subarray(offset, offset + 4));
      const size = new DataView(data.buffer, data.byteOffset + offset + 4, 4).getUint32(0, true);
      if (size > data.length - offset - 8) {
        break;
      }
      const end = Math.min(data.length, offset + 8 + size + (size % 2));
      if (ids.has(id)) {
        removed = true;
        removedTrack ||= riffInfoTagMap[id] === 'trackNumber';
      } else {
        kept.push(data.subarray(offset, end));
      }
      offset = end;
    }
    if (!removed) {
      continue;
    }
    if (offset < data.length) {
      // Keep what follows the last field which can be read as it is.
      kept.push(data.subarray(offset));
    }
    trackRemoved ||= removedTrack;
    const length = kept.reduce((sum, field) => sum + field.length, 0);
    const list = new Uint8Array(length === 0 ? 0 : 12 + length + (length % 2));
    if (length > 0) {
      list.set([76, 73, 83, 84]);
      new DataView(list.buffer).setUint32(4, 4 + length, true);
      list.set([73, 78, 70, 79], 8);
      let position = 12;
      for (const field of kept) {
        list.set(field, position);
        position += field.length;
      }
    }
    chunks[index] = list;
  }
  if (!trackRemoved || !track || !partial) {
    return patch;
  }
  // The parser combines the track of the INFO fields and the ID3 chunk: keep the half which it reads.
  const { parseFromTokenizer } = await import('../../core.js');
  source.tokenizer.setPosition(0);
  try {
    const { common } = await parseFromTokenizer(source.tokenizer, { skipCovers: true });
    const kept = track.no === undefined ? { no: common.trackNumber } : { of: common.trackTotal };
    // A number which cannot be written, such as a negative one, is not kept.
    return { ...patch, track: { ...track, ...normalizeNumberPair(kept, 'track') } };
  } catch {
    // A file which the parser does not read, or a number which cannot be written: there is no half to keep.
    return patch;
  }
}
