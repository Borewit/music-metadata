import { CaseInsensitiveTagMap } from '../common/CaseInsensitiveTagMap.js';
import type { INativeTagMap } from '../common/GenericTagTypes.js';
import type { ITag } from '../type.js';
import { id3v24TagMap, isCustomTextFrame, toUrlTag } from './ID3v24TagMapper.js';

/**
 * ID3v2.2 tag mappings
 */
export const id3v22TagMap: INativeTagMap = {
  TT2: 'title',
  TP1: 'artist',
  TP2: 'albumArtist',
  TAL: 'album',
  TYE: 'year',
  COM: 'comments',
  ULT: 'lyrics',
  'IPL:arranger': 'arrangers',
  'IPL:engineer': 'engineers',
  'IPL:producer': 'producers',
  'IPL:DJ-mix': 'djMixers',
  'IPL:mix': 'mixers',
  TRK: 'trackNumber',
  TPA: 'discNumber',
  TCO: 'genres',
  PIC: 'picture',
  TCM: 'composers',

  TOR: 'originalDate',
  TOT: 'originalAlbum',
  TXT: 'lyricists',
  TP3: 'conductors',
  TPB: 'labels',
  TT1: 'grouping',
  TT3: 'subtitles',
  TLA: 'language',
  TCR: 'copyright',
  WCP: 'license',
  TEN: 'encodedBy',
  TSS: 'encoderSettings',
  WAR: 'website',

  PCS: 'podcast',
  TCP: 'compilation',
  TDR: 'date',
  TS2: 'albumArtistSort',
  TSA: 'albumSort',
  TSC: 'composerSort',
  TSP: 'artistSort',
  TST: 'titleSort',
  WFD: 'podcastUrl',

  TBP: 'bpm',

  GP1: 'grouping',
  WCM: 'urls',
  WAF: 'urls',
  WAS: 'urls',
  WPB: 'urls',
  WXX: 'urls',

  // A user defined text frame (TXX) maps as TXXX does in ID3v2.3 and ID3v2.4
  ...Object.fromEntries(
    Object.entries(id3v24TagMap)
      .filter(([id]) => id.startsWith('TXXX:'))
      .map(([id, common]) => [`TXX:${id.slice(5)}`, common])
  )
};

export class ID3v22TagMapper extends CaseInsensitiveTagMap {
  public constructor() {
    super(['ID3v2.2'], id3v22TagMap);
  }

  /**
   * A user defined text frame (TXX) which maps to no other common tag, is a custom tag
   */
  protected getCustomName(tag: ITag): string | undefined {
    const id = tag.id === 'TXX' || tag.id.startsWith('TXX:') ? `TXXX${tag.id.slice(3)}` : undefined;
    return id && isCustomTextFrame(id) && typeof tag.value === 'string' ? id.slice(5) : undefined;
  }

  protected postMap(tag: ITag): void {
    tag.value = toUrlTag(tag) ?? tag.value;
  }
}
