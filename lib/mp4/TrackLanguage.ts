import { textDecode } from '@borewit/text-codec';

/**
 * Macintosh Script Manager codes, expressed as ISO 639-2/T or a language tag for a specific script.
 * Ref: https://developer.apple.com/documentation/quicktime-file-format/language_code_values
 * QuickTime File Format (2001), table 4-1 also lists Tigrinya (86).
 * Script distinctions: https://developer.apple.com/fonts/TrueType-Reference-Manual/RM06/Chap6name.html
 */
const macintoshLanguages = (
  'eng fra deu ita nld swe spa dan por nor ' + // 0
  'heb jpn ara fin ell isl mlt tur hrv zh-Hant ' + // 10
  'urd hin tha kor lit pol hun est lav smi ' + // 20
  'fao fas rus zh-Hans nld gle sqi ron ces slk ' + // 30
  'slv yid srp mkd bul ukr bel uzb kaz az-Cyrl ' + // 40
  'az-Arab hye kat ron kir tgk tuk mn-Mong mn-Cyrl pus ' + // 50
  'kur kas snd bod nep san mar ben asm guj ' + // 60
  'pan ori mal kan tam tel sin mya khm lao ' + // 70
  'vie ind tgl ms-Latn ms-Arab amh tir orm som swa ' + // 80
  'kin run nya mlg epo'
).split(' ');

// The table resumes at 128 after Esperanto (94).
const macintoshLanguages128 = 'cym eus cat lat que grn aym tat uig dzo jv-Latn'.split(' ');

export function mediaLanguage(code: number, quickTime: boolean): string | undefined {
  if (code < 0x400) {
    // In particular, zero means English only in QuickTime.
    if (!quickTime) {
      return;
    }
    return code < 128 ? macintoshLanguages[code] : macintoshLanguages128[code - 128];
  }

  // ISO BMFF stores three lowercase letters in three 5-bit fields with the high bit clear.
  if (code >= 0x8000) {
    return;
  }
  const letters = [10, 5, 0].map(shift => (code >> shift) & 0x1f);
  if (letters.every(letter => letter >= 1 && letter <= 26)) {
    return String.fromCharCode(...letters.map(letter => letter + 0x60));
  }
}

// The irregular grandfathered tags in RFC 5646 section 2.1 do not follow the usual grammar.
const irregularTags = new Set(
  (
    'en-gb-oed i-ami i-bnn i-default i-enochian i-hak i-klingon i-lux i-mingo ' +
    'i-navajo i-pwn i-tao i-tay i-tsu sgn-be-fr sgn-be-nl sgn-ch-de'
  ).split(' ')
);

/** Ref: https://developer.apple.com/documentation/quicktime-file-format/extended_language_tag_atom */
export function readExtendedLanguage(data: Uint8Array): string | undefined {
  // Version and flags must be zero, followed by a null-terminated ASCII language tag.
  if (data.length < 7 || data.subarray(0, 4).some(byte => byte !== 0) || data.at(-1) !== 0) {
    return;
  }
  const tag = textDecode(data.subarray(4, -1), 'latin1');
  if (irregularTags.has(tag.toLowerCase()) || /^x(?:-[a-z0-9]{1,8})+$/i.test(tag)) {
    return tag;
  }

  // BCP 47 allows extlangs and four-letter primary subtags that Unicode locale IDs exclude.
  // Validate the remaining subtags with a placeholder, keeping the spelling from the file.
  const locale = tag.replace(/^(?:[a-z]{2,3}(?:-[a-z]{3}){1,3}|[a-z]{4})(?=-|$)/i, 'und');
  try {
    Intl.getCanonicalLocales(locale);
    return tag;
  } catch {
    return;
  }
}
