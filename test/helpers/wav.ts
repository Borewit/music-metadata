/** A metadata-free, playable mono PCM WAV containing four silent samples. */
export function makeWav(): Uint8Array {
  const buffer = Buffer.alloc(52);
  buffer.write('RIFF');
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(8, 40);
  return buffer;
}

/** A RIFF chunk; an odd-sized chunk is followed by the padding byte */
export function riffChunk(id: string, data: Uint8Array, pad = 0): Buffer {
  const header = Buffer.alloc(8);
  header.write(id);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, ...(data.length % 2 ? [Buffer.from([pad])] : [])]);
}

/** A mono PCM WAV with an odd-sized JUNK chunk, the given chunks and 1600 bytes of audio */
export function makeWavWithChunks(extra: Buffer[] = []): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(8000, 4);
  fmt.writeUInt32LE(16000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const body = Buffer.concat([
    Buffer.from('WAVE'),
    riffChunk('fmt ', fmt),
    riffChunk('JUNK', Buffer.from('odd'), 127),
    ...extra,
    riffChunk('data', Buffer.alloc(1600, 42))
  ]);
  return riffChunk('RIFF', body);
}
