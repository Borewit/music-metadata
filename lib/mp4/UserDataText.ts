import { textDecode } from '@borewit/text-codec';
import * as Token from 'token-types';
import { decodeString, trimRightNull } from '../common/Util.js';

/** The characters 0x80 - 0xff of the Mac OS Roman character set */
const macRoman =
  'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ';

/** Each text starts with a 16-bit size and a 16-bit language code */
const headerLength = 4;

/**
 * Read the first text of a QuickTime user data text list, which holds the same text in one or more languages
 * Ref: https://developer.apple.com/documentation/quicktime-file-format/user_data_atoms
 * @returns The text, or undefined if the list does not hold a complete text
 */
export function readUserDataText(list: Uint8Array): string | undefined {
  if (list.length < headerLength) {
    return undefined;
  }
  // The size includes the header according to the specification, while FFmpeg for one writes the length of the text
  const start = sizesIncludeHeader(list) ? 0 : headerLength;
  const end = start + Token.UINT16_BE.get(list, 0);
  if (end > list.length) {
    return undefined;
  }
  return trimRightNull(decodeText(list.subarray(headerLength, end), Token.UINT16_BE.get(list, 2)));
}

/** Whether the texts fill the list exactly if each size includes the header */
function sizesIncludeHeader(list: Uint8Array): boolean {
  let offset = 0;
  while (offset + headerLength <= list.length) {
    const size = Token.UINT16_BE.get(list, offset);
    if (size < headerLength) {
      return false;
    }
    offset += size;
  }
  return offset === list.length;
}

function decodeText(text: Uint8Array, language: number): string {
  if (language < 0x400 || language === 0x7fff) {
    // A Macintosh language code: the text has a Macintosh encoding
    return textDecode(text, 'latin1').replace(/[\x80-\xff]/g, character => macRoman[character.charCodeAt(0) - 0x80]);
  }
  if (text[0] === 0xfe && text[1] === 0xff) {
    return decodeString(text.subarray(2, text.length & ~1), 'utf-16be');
  }
  return textDecode(text);
}
