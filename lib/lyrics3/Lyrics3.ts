import { textDecode } from '@borewit/text-codec';

export const endTag2 = 'LYRICS200';

export function getLyricsHeaderLength(beforeID3v1: Uint8Array): number {
  if (beforeID3v1.length >= 15) {
    const txt = textDecode(beforeID3v1.subarray(-15), 'latin1');
    if (txt.substring(6) === endTag2) {
      return Number.parseInt(txt.substring(0, 6), 10) + 15;
    }
  }
  return 0;
}
