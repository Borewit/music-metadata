import { Readable } from 'node:stream';
import { parseStream } from '../../lib/index.js';
import { crc } from '../../lib/ogg/OggCrc.js';
import { PageHeader } from '../../lib/ogg/OggToken.js';

/** Lacing values of the given packets, which all end in the page */
export function laceValues(packets: Uint8Array[]): number[] {
  const laces: number[] = [];
  for (const packet of packets) {
    for (let remaining = packet.length; remaining >= 0; remaining -= 255) {
      laces.push(Math.min(255, remaining));
    }
  }
  return laces;
}

/**
 * An Ogg page with a valid checksum.
 * @param flags Header type: 1 continued packet, 2 first page, 4 last page
 * @param granule Granule position, or -1 when no packet ends in the page
 * @param laces Lacing values; by default those of a single packet which may continue in the next page
 */
export function oggPage(
  serial: number,
  sequence: number,
  flags: number,
  granule: number,
  data: Uint8Array,
  laces = Array.from({ length: Math.ceil(data.length / 255) }, (_, index) => Math.min(255, data.length - index * 255))
): Buffer {
  const result = Buffer.alloc(PageHeader.len + laces.length + data.length);
  result.write('OggS');
  result[5] = flags;
  result.writeBigUInt64LE(granule < 0 ? 0xffffffffffffffffn : BigInt(granule), 6);
  result.writeUInt32LE(serial, 14);
  result.writeUInt32LE(sequence, 18);
  result[26] = laces.length;
  result.set(laces, PageHeader.len);
  result.set(data, PageHeader.len + laces.length);
  result.writeUInt32LE(crc(result), 22);
  return result;
}

/** Parse Ogg data as a stream, which is read page by page, with the duration option */
export async function parseOggSequential(data: Uint8Array, knownSize = false) {
  return parseStream(
    Readable.from([data], { objectMode: false }),
    { mimeType: 'audio/ogg', ...(knownSize ? { size: data.length } : {}) },
    { duration: true }
  );
}
