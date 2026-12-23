/** A size as the four bytes of a synchsafe integer, as ID3v2 stores it */
export function syncSafe(size: number): Buffer {
  return Buffer.from([(size >>> 21) & 0x7f, (size >>> 14) & 0x7f, (size >>> 7) & 0x7f, size & 0x7f]);
}

/** Read a synchsafe integer; independent of the decoder of the library */
export function readSyncSafe(data: Uint8Array, offset: number): number {
  return (data[offset] << 21) | (data[offset + 1] << 14) | (data[offset + 2] << 7) | data[offset + 3];
}
