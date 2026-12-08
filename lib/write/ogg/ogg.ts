import { encodeBase64 } from '../../common/Base64.js';
import { crc } from '../../ogg/OggCrc.js';
import { concatBytes, decodeAscii } from '../core/bytes.js';
import type { WriteChunk } from '../core/chunks.js';
import { InvalidFileError, UnsupportedFeatureError } from '../core/errors.js';
import { validatePictures } from '../core/patch.js';
import type { ByteSource } from '../core/source.shared.js';
import type { TagPatch, WriteOptions } from '../core/types.js';
import { applyFlacPatch, BLOCK_TYPE, type FlacBlock } from '../flac/flac.js';
import { serializePicture } from '../flac/picture.js';
import { applyVorbisPatch } from '../mapping/vorbis.js';
import { parseVorbisCommentWithSuffix, serializeVorbisComment } from '../vorbis/comment.js';

export { crc } from '../../ogg/OggCrc.js';

// Match the MP4 parser's 100,000-entry budget. This caps retained page
// headers and source-range descriptors for buffer, file, and dry-run updates.
const MAX_PAGES = 100_000;
const MAX_HEADER_PACKET = 64 * 1024 * 1024;
// Buffer output reads a source range in one piece: keep the ranges of adjacent unchanged pages bounded.
const MAX_SOURCE_RANGE = 1024 * 1024;

type Codec = 'vorbis' | 'opus' | 'speex' | 'flac';

/** Length of the Ogg FLAC mapping header, which precedes the STREAMINFO block in the first packet */
const FLAC_MAPPING_LENGTH = 13;
const FLAC_STREAMINFO_LENGTH = 34;
const MAX_HEADER_PACKETS = 10_000;
const SPEEX_HEADER_LENGTH = 80;

function identifyCodec(packet: Uint8Array): Codec {
  if (decodeAscii(packet.subarray(0, 8)) === 'OpusHead') {
    return 'opus';
  }
  if (packet[0] === 1 && decodeAscii(packet.subarray(1, 7)) === 'vorbis') {
    return 'vorbis';
  }
  if (decodeAscii(packet.subarray(0, 8)) === 'Speex   ') {
    return 'speex';
  }
  if (packet[0] === 0x7f && decodeAscii(packet.subarray(1, 5)) === 'FLAC') {
    return 'flac';
  }
  throw new UnsupportedFeatureError('Expected Ogg Vorbis, Opus, Speex or FLAC headers');
}

/**
 * Validate the last of the header packets read so far.
 *
 * @param codec - Codec of the stream
 * @param packets - Header packets read so far
 * @returns true when the packets are all header packets of the stream
 */
function isHeaderComplete(codec: Codec, packets: readonly Uint8Array[]): boolean {
  const index = packets.length - 1;
  const packet = packets[index];
  switch (codec) {
    case 'opus':
      if (decodeAscii(packet.subarray(0, 8)) !== (index === 0 ? 'OpusHead' : 'OpusTags')) {
        throw new InvalidFileError('Invalid Opus header');
      }
      if (
        index === 0 &&
        (packet.length < 19 ||
          packet[8] > 15 ||
          packet[9] === 0 ||
          (packet[18] !== 0 && packet.length < 21 + packet[9]))
      ) {
        throw new InvalidFileError('Invalid Opus identification header');
      }
      return index === 1;
    case 'vorbis':
      if (packet[0] !== [1, 3, 5][index] || decodeAscii(packet.subarray(1, 7)) !== 'vorbis') {
        throw new UnsupportedFeatureError('Expected Ogg Vorbis, Opus, Speex or FLAC headers');
      }
      if (index === 0 && packet.length < 30) {
        throw new InvalidFileError('Invalid Vorbis identification header');
      }
      return index === 2;
    case 'speex': {
      const first = packets[0];
      if (first.length < SPEEX_HEADER_LENGTH) {
        throw new InvalidFileError('Invalid Speex identification header');
      }
      // The comment packet is followed by the number of extra header packets which the header states
      const extraHeaders = new DataView(first.buffer, first.byteOffset, first.byteLength).getInt32(68, true);
      if (extraHeaders < 0 || extraHeaders > MAX_HEADER_PACKETS) {
        throw new InvalidFileError('Invalid Speex identification header');
      }
      return index === 1 + extraHeaders;
    }
    case 'flac': {
      if (packets.length > MAX_HEADER_PACKETS) {
        throw new UnsupportedFeatureError('Ogg FLAC metadata block count exceeds limit of 10000');
      }
      const block = index === 0 ? packet.subarray(FLAC_MAPPING_LENGTH) : packet;
      if (
        index === 0 &&
        (packet.length !== FLAC_MAPPING_LENGTH + 4 + FLAC_STREAMINFO_LENGTH ||
          packet[5] !== 1 ||
          decodeAscii(packet.subarray(9, 13)) !== 'fLaC')
      ) {
        throw new InvalidFileError('Invalid Ogg FLAC identification header');
      }
      if (block.length < 4) {
        throw new InvalidFileError('Truncated Ogg FLAC metadata block');
      }
      const type = block[0] & 0x7f;
      const length = (block[1] << 16) | (block[2] << 8) | block[3];
      if ((type === BLOCK_TYPE.STREAMINFO) !== (index === 0) || length !== block.length - 4) {
        throw new InvalidFileError('Invalid Ogg FLAC metadata block');
      }
      // The last metadata block is flagged
      return (block[0] & 0x80) !== 0;
    }
  }
}

/**
 * @param codec - Codec of the stream
 * @param packets - Header packets of the stream
 * @param patch - Tags to write
 * @returns The header packets to write
 */
function patchHeaderPackets(codec: Codec, packets: readonly Uint8Array[], patch: TagPatch): Uint8Array[] {
  if (codec === 'flac') {
    return patchFlacPackets(packets, patch);
  }
  const pictures = validatePictures(patch.picture);
  const pictureComments =
    pictures?.map(picture => ({
      key: 'METADATA_BLOCK_PICTURE',
      value: encodeBase64(serializePicture(picture))
    })) ?? [];
  // The comments follow the packet type and codec name in Vorbis, `OpusTags` in Opus, and nothing in Speex
  const prefixLength = { vorbis: 7, opus: 8, speex: 0 }[codec];
  const packet = packets[1];
  const parsed = parseVorbisCommentWithSuffix(packet.subarray(prefixLength));
  // The Vorbis framing bit immediately follows the counted comments,
  // not any optional trailing padding. Only its low bit is defined.
  if (codec === 'vorbis' && (!parsed.suffix.length || !(parsed.suffix[0] & 1))) {
    throw new InvalidFileError('Missing Vorbis comment framing bit');
  }
  const fields = applyVorbisPatch(parsed, patch, { pictureComments });
  const comments = serializeVorbisComment(fields);
  if (prefixLength + comments.length + parsed.suffix.length > MAX_HEADER_PACKET) {
    throw new UnsupportedFeatureError('Ogg header packet exceeds 64 MiB');
  }
  const result = [...packets];
  result[1] = concatBytes(packet.subarray(0, prefixLength), comments, parsed.suffix);
  return result;
}

/** In Ogg, each FLAC metadata block is a packet; the first packet holds the mapping header and the STREAMINFO block. */
function patchFlacPackets(packets: readonly Uint8Array[], patch: TagPatch): Uint8Array[] {
  const mapping = packets[0].slice(0, FLAC_MAPPING_LENGTH);
  const source: FlacBlock[] = packets.map((packet, index) => {
    const block = index === 0 ? packet.subarray(FLAC_MAPPING_LENGTH) : packet;
    return { type: block[0] & 0x7f, data: block.subarray(4) };
  });
  const blocks = applyFlacPatch(source, patch);
  if (blocks.length > MAX_HEADER_PACKETS) {
    throw new UnsupportedFeatureError('Ogg FLAC metadata block count exceeds limit of 10000');
  }
  // Number of header packets which follow the first
  new DataView(mapping.buffer).setUint16(7, blocks.length - 1, false);
  return blocks.map((block, index) => {
    const length = block.data.length;
    if (length > 0xffffff) {
      throw new UnsupportedFeatureError(`FLAC metadata block is too large: ${length} bytes`);
    }
    const header = Uint8Array.of(
      (index === blocks.length - 1 ? 0x80 : 0) | block.type,
      length >>> 16,
      (length >>> 8) & 0xff,
      length & 0xff
    );
    return index === 0 ? concatBytes(mapping, header, block.data) : concatBytes(header, block.data);
  });
}

function checkPageCount(count: number): void {
  if (count >= MAX_PAGES) {
    throw new UnsupportedFeatureError('Ogg page count exceeds limit of 100000');
  }
}

export interface OggUpdate {
  chunks: WriteChunk[];
  paddingBytes: number;
}

export async function buildOggUpdate(
  source: ByteSource,
  patch: TagPatch,
  options: WriteOptions = {}
): Promise<OggUpdate> {
  if (options.padding !== undefined || options.replaceId3 || options.stripFlacId3) {
    throw new UnsupportedFeatureError('Ogg does not support padding or ID3 options');
  }
  const chunks: WriteChunk[] = [];
  let offset = 0;
  let serial: number | undefined;
  let expectedSequence = 0;
  let outputSequence = 0;
  let codec: Codec | undefined;
  let headerPackets: Uint8Array[] = [];
  let headerSize = 0;
  let headersDone = false;
  let pending: Uint8Array[] = [];
  let pendingSize = 0;
  let continued = false;
  let audioPages = 0;
  let ended = false;
  while (offset < source.size) {
    checkPageCount(expectedSequence);
    if (ended) {
      throw new UnsupportedFeatureError('Chained or multiplexed Ogg streams are not supported');
    }
    if (offset + 27 > source.size) {
      throw new InvalidFileError('Truncated Ogg header');
    }
    const header = await source.read(offset, 27);
    if (decodeAscii(header.subarray(0, 4)) !== 'OggS' || header[4] !== 0 || (header[5] & ~7) !== 0) {
      throw new InvalidFileError('Invalid Ogg header');
    }
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const pageSerial = view.getUint32(14, true);
    if (serial !== undefined && pageSerial !== serial) {
      throw new UnsupportedFeatureError('Multiplexed Ogg streams are not supported');
    }
    serial = pageSerial;
    const pageSequence = view.getUint32(18, true);
    const isBos = Boolean(header[5] & 2);
    const isContinued = Boolean(header[5] & 1);
    // RFC 7845 §3 allows the first audio page to continue a packet from
    // before the headers, e.g. when headers were pasted onto a live stream.
    const allowsJoiningContinuation = headersDone && audioPages === 0;
    if (
      pageSequence !== expectedSequence ||
      isBos !== (expectedSequence === 0) ||
      (isContinued !== continued && !(allowsJoiningContinuation && isContinued))
    ) {
      throw new InvalidFileError('Invalid Ogg page sequence or continuation');
    }
    expectedSequence++;
    const laces = await source.read(offset + 27, header[26]);
    const size = laces.reduce((a, b) => a + b, 0);
    if (offset + 27 + laces.length + size > source.size) {
      throw new InvalidFileError('Truncated Ogg page');
    }
    const body = await source.read(offset + 27 + laces.length, size);
    const page = concatBytes(header, laces, body);
    const expectedCrc = view.getUint32(22, true);
    page.fill(0, 22, 26);
    if (crc(page) !== expectedCrc) {
      throw new InvalidFileError('Invalid Ogg checksum');
    }
    if (headersDone) {
      // Keep audio pagination and granule positions exactly as supplied.
      checkPageCount(outputSequence);
      if (outputSequence === pageSequence) {
        // The validated page is written as it is: reference it, extending the range of the pages preceding it.
        const last = chunks[chunks.length - 1];
        if (
          last !== undefined &&
          !(last instanceof Uint8Array) &&
          last.offset + last.length === offset &&
          last.length + page.length <= MAX_SOURCE_RANGE
        ) {
          last.length += page.length;
        } else {
          chunks.push({ source, offset, length: page.length });
        }
      } else {
        // The header pages take another number of pages: renumber the page, which changes its checksum.
        const pageView = new DataView(page.buffer, page.byteOffset, page.byteLength);
        pageView.setUint32(18, outputSequence, true);
        pageView.setUint32(22, crc(page), true);
        chunks.push(page.slice(0, 27 + laces.length), { source, offset: offset + 27 + laces.length, length: size });
      }
      outputSequence++;
      // Empty pages cannot complete a packet started on an earlier page.
      continued = laces.length > 0 ? laces[laces.length - 1] === 255 : isContinued;
      audioPages++;
    } else {
      let position = 0;
      for (let i = 0; i < laces.length; i++) {
        const length = laces[i];
        pending.push(body.subarray(position, position + length));
        pendingSize += length;
        headerSize += length;
        if (headerSize > MAX_HEADER_PACKET) {
          throw new UnsupportedFeatureError('Ogg header packet exceeds 64 MiB');
        }
        position += length;
        if (length === 255) {
          continue;
        }
        // A header can contain hundreds of thousands of laces. Avoid a
        // variadic call, whose argument limit is much lower than 64 MiB.
        const packet = new Uint8Array(pendingSize);
        let packetOffset = 0;
        for (const fragment of pending) {
          packet.set(fragment, packetOffset);
          packetOffset += fragment.length;
        }
        pending = [];
        pendingSize = 0;
        codec ??= identifyCodec(packet);
        const endsPage = i === laces.length - 1;
        if (codec === 'opus' && !endsPage) {
          throw new UnsupportedFeatureError('Shared Opus header/audio pages are not supported');
        }
        headerPackets.push(packet);
        if (!isHeaderComplete(codec, headerPackets)) {
          continue;
        }
        if (!endsPage) {
          throw new UnsupportedFeatureError(
            codec === 'vorbis'
              ? 'Shared setup/audio pages are not supported'
              : 'Shared header/audio pages are not supported'
          );
        }
        const packets = patchHeaderPackets(codec, headerPackets, patch);
        // The headers which are written have to be accepted when they are read again
        if (packets.reduce((sum, packet) => sum + packet.length, 0) > MAX_HEADER_PACKET) {
          throw new UnsupportedFeatureError('Ogg header packet exceeds 64 MiB');
        }
        headerPackets = [];
        headersDone = true;
        // A stream of header packets alone ends on its last header page
        const endOfStream = (header[5] & 4) !== 0;
        packets.forEach((packet, index) => {
          let start = 0;
          const segments = [...new Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255];
          for (let n = 0; n < segments.length; n += 255) {
            checkPageCount(outputSequence);
            const table = Uint8Array.from(segments.slice(n, n + 255));
            const count = table.reduce((a, b) => a + b, 0);
            const h = new Uint8Array(27);
            h.set([79, 103, 103, 83]);
            h[5] = (n ? 1 : 0) | (index === 0 && n === 0 ? 2 : 0);
            // Rewriting the headers may add pages: only the final generated page ends the stream
            if (endOfStream && index === packets.length - 1 && n + 255 >= segments.length) {
              h[5] |= 4;
            }
            if (n + 255 < segments.length) {
              h.fill(255, 6, 14);
            }
            const v = new DataView(h.buffer);
            v.setUint32(14, pageSerial, true);
            v.setUint32(18, outputSequence++, true);
            h[26] = table.length;
            const out = concatBytes(h, table, packet.subarray(start, start + count));
            new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(22, crc(out), true);
            chunks.push(out);
            start += count;
          }
        });
      }
      continued = pending.length > 0;
    }
    ended = Boolean(header[5] & 4);
    offset += page.length;
  }
  if (!ended || continued || !headersDone) {
    throw new InvalidFileError('Incomplete Ogg stream');
  }
  return { chunks, paddingBytes: 0 };
}
