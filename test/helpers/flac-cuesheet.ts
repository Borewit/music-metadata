export interface ICueTrack {
  number: number;
  /** Offset of the track in samples */
  offset: number;
  /** Index points: number and offset from the start of the track; the lead-out has none */
  indexes?: [number: number, offset: number][];
  isData?: boolean;
}

/** Payload of a FLAC CUESHEET metadata block, of which the last track is the lead-out */
export function cueSheetBlock(tracks: ICueTrack[]): Buffer {
  const header = Buffer.alloc(396);
  header[136] = 0x80; // CD-DA
  header[395] = tracks.length;
  return Buffer.concat([
    header,
    ...tracks.flatMap(({ number, offset, indexes = [], isData }) => {
      const track = Buffer.alloc(36);
      track.writeBigUInt64BE(BigInt(offset), 0);
      track[8] = number;
      track.write('NLABC2600001', 9);
      track[21] = isData ? 0x80 : 0;
      track[35] = indexes.length;
      return [
        track,
        ...indexes.map(([indexNumber, indexOffset]) => {
          const index = Buffer.alloc(12);
          index.writeBigUInt64BE(BigInt(indexOffset), 0);
          index[8] = indexNumber;
          return index;
        })
      ];
    })
  ]);
}
