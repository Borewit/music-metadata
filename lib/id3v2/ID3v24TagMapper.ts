import { UINT32_LE } from 'token-types';
import { CaseInsensitiveTagMap } from '../common/CaseInsensitiveTagMap.js';
import { CommonTagMapper } from '../common/GenericTagMapper.js';
import type { GenericTagId, INativeTagMap } from '../common/GenericTagTypes.js';
import type { INativeMetadataCollector } from '../common/MetadataCollector.js';
import { discogsTags, musicBrainzDescriptions, prefixTags, replayGainTags } from '../common/SharedTagMaps.js';
import { decodeString } from '../common/Util.js';
import type { IRating, ITag, IUrl, IUrlTag, UrlType } from '../type.js';
import type { ICustomDataTag, IIdentifierTag, IPopularimeter } from './FrameParser.js';

export const involvedPeopleTags: Record<string, GenericTagId> = {
  arranger: 'arrangers',
  engineer: 'engineers',
  producer: 'producers',
  'DJ-mix': 'djMixers',
  mix: 'mixers'
};

export const userTextTags: Record<string, GenericTagId> = {
  ...musicBrainzDescriptions,
  ...replayGainTags,
  DIRECTOR: 'directors',
  iTunes_CDDB_1: 'itunesCddb1',
  WORK: 'work',
  TECHNICIAN: 'technicians',
  LONGDESCRIPTION: 'longDescription',
  TVSHOW: 'tvShow',
  TVSHOWSORT: 'tvShowSort',
  TVSEASON: 'tvSeason',
  TVEPISODE: 'tvEpisode',
  TVEPISODEID: 'tvEpisodeId',
  TVNETWORK: 'tvNetwork',
  GAPLESS: 'gapless',
  PERFORMER: 'performer:instrument',
  'PERFORMER:INSTRUMENT': 'performer:instrument',
  NOTES: 'notes',
  HDVIDEO: 'hdVideo',
  SHOWMOVEMENT: 'showMovement',
  STIK: 'stik',
  Artists: 'artists',
  ALBUMARTISTS: 'albumArtists',
  Writer: 'writers',
  CATALOGNUMBER: 'catalogNumber',
  /**
   * Release country as implemented // ToDo: report
   */
  RELEASECOUNTRY: 'releaseCountry',
  SCRIPT: 'script',
  LICENSE: 'license',
  BARCODE: 'barcode',
  ISRC: 'isrcs',
  ASIN: 'asin',
  originalyear: 'originalYear',
  ACOUSTID_ID: 'acoustId',
  'Acoustid Id': 'acoustId',
  'Acoustid Fingerprint': 'acoustIdFingerprint',
  'MusicIP PUID': 'musicIpPuid',
  'MusicMagic Fingerprint': 'musicIpFingerprint',
  // ID3v2.3 has no TMOO: Picard writes the mood as TXXX:mood
  MOOD: 'mood',
  // ID3v2.3 has no TDRL: it is written as user defined text
  RELEASEDATE: 'releaseDate',
  // Discogs
  ...discogsTags,
  CATALOGID: 'catalogNumber',
  STYLE: 'genres',
  MP3GAIN_MINMAX: 'replayGainTrackMinMax',
  MP3GAIN_ALBUM_MINMAX: 'replayGainAlbumMinMax',
  MP3GAIN_UNDO: 'replayGainUndo',
  RECORDINGDATE: 'recordingDate'
};

/**
 * ID3v2.3/ID3v2.4 tag mappings
 */
export const id3v24TagMap: INativeTagMap = {
  TOFN: 'originalFilename',
  // id3v2.3
  TIT2: 'title',
  TPE1: 'artist',
  TPE2: 'albumArtist',
  TALB: 'album',
  TDRV: 'date', // [ 'date', 'year' ] ToDo: improve 'year' mapping
  /**
   * Original release year
   */
  TORY: 'originalYear',
  TPOS: 'discNumber',
  TCON: 'genres',
  APIC: 'picture',
  TCOM: 'composers',
  USLT: 'lyrics',
  TSOA: 'albumSort',
  TSOT: 'titleSort',
  TOAL: 'originalAlbum',
  TSOP: 'artistSort',
  TSO2: 'albumArtistSort',
  TSOC: 'composerSort',
  TEXT: 'lyricists',
  TPE3: 'conductors',
  TPE4: 'remixers',
  ...prefixTags('IPLS:', involvedPeopleTags),
  TPUB: 'labels',
  TIT1: 'grouping',
  TIT3: 'subtitles',
  TRCK: 'trackNumber',
  TCMP: 'compilation',
  POPM: 'rating',
  TBPM: 'bpm',
  TMED: 'media',
  TLAN: 'language',
  TCOP: 'copyright',
  TENC: 'encodedBy',
  TSSE: 'encoderSettings',
  'UFID:http://musicbrainz.org': 'mbRecordingId',
  WOAR: 'website',

  // id3v2.4
  // ToDo: In same sequence as defined at http://id3.org/id3v2.4.0-frames
  TDRC: 'date', // date YYYY-MM-DD
  TYER: 'year',
  TDOR: 'originalDate',
  ...prefixTags('TIPL:', involvedPeopleTags),
  TMOO: 'mood',
  ...prefixTags('TXXX:', userTextTags),
  WCOP: 'license',
  TSRC: 'isrcs',

  // additional mappings:
  SYLT: 'lyrics',

  TSST: 'discSubtitle',
  TKEY: 'key',
  COMM: 'comments',
  TOPE: 'originalArtist',

  // Windows Media Player
  'PRIV:AverageLevel': 'averageLevel',
  'PRIV:PeakValue': 'peakLevel',
  'PRIV:PeakLevel': 'peakLevel',

  MVNM: 'movement',
  MVIN: 'movementNumber',
  PCST: 'podcast',
  TCAT: 'categories',
  TDES: 'description',
  TDRL: 'releaseDate',
  TGID: 'podcastId',
  TKWD: 'keywords',
  WFED: 'podcastUrl',
  // Further links, see ID3v24TagMapper.postMap
  WCOM: 'urls',
  WOAF: 'urls',
  WOAS: 'urls',
  WORS: 'urls',
  WPAY: 'urls',
  WPUB: 'urls',
  WXXX: 'urls',

  GRP1: 'grouping',

  PCNT: 'playCounter'
};

/** The type of the link of each URL link frame with a fixed meaning, which maps to `urls` */
export const urlTypes: Record<string, UrlType> = {
  WCOM: 'commercial',
  WOAF: 'audioFile',
  WOAS: 'audioSource',
  WORS: 'radioStation',
  WPAY: 'payment',
  WPUB: 'publisher',
  // ID3v2.2
  WCM: 'commercial',
  WAF: 'audioFile',
  WAS: 'audioSource',
  WPB: 'publisher'
};

/**
 * The value of a URL link frame which maps to `urls`, as a link
 * @param tag URL link frame
 * @return The link, or undefined for another frame
 */
export function toUrlTag(tag: ITag): IUrlTag | undefined {
  if (tag.id === 'WXXX' || tag.id === 'WXX') {
    const { url, description } = tag.value as IUrl;
    return { type: 'user', url, description };
  }
  return Object.hasOwn(urlTypes, tag.id) ? { type: urlTypes[tag.id], url: tag.value as string } : undefined;
}

const mappedIds = new Set(Object.keys(id3v24TagMap).map(id => id.toUpperCase()));

/**
 * @param id Native tag ID, `TXXX` followed by the description of the frame
 * @return True for a user defined text frame which maps to no other common tag
 */
export function isCustomTextFrame(id: string): boolean {
  return (id === 'TXXX' || id.startsWith('TXXX:')) && !mappedIds.has(id.toUpperCase());
}

export class ID3v24TagMapper extends CaseInsensitiveTagMap {
  public static toRating(popm: IPopularimeter): IRating {
    return {
      source: popm.email,
      rating: popm.rating > 0 ? ((popm.rating - 1) / 254) * CommonTagMapper.maxRatingScore : undefined
    };
  }

  public constructor() {
    super(['ID3v2.3', 'ID3v2.4'], id3v24TagMap);
  }

  /**
   * A user defined text frame (TXXX) which maps to no other common tag, is a custom tag
   */
  protected getCustomName(tag: ITag): string | undefined {
    return isCustomTextFrame(tag.id) && typeof tag.value === 'string' ? tag.id.slice(5) : undefined;
  }

  /**
   * Handle post mapping exceptions / correction
   * @param tag to post map
   * @param warnings Wil be used to register (collect) warnings
   */
  protected postMap(tag: ITag, warnings: INativeMetadataCollector): void {
    switch (tag.id) {
      case 'UFID':
        {
          // decode MusicBrainz Recording Id
          const idTag = tag.value as IIdentifierTag;
          if (idTag.owner_identifier === 'http://musicbrainz.org') {
            tag.id += `:${idTag.owner_identifier}`;
            tag.value = decodeString(idTag.identifier, 'latin1'); // latin1 == iso-8859-1
          }
        }
        break;

      case 'PRIV':
        {
          const customTag = tag.value as ICustomDataTag;
          switch (customTag.owner_identifier) {
            // decode Windows Media Player
            case 'AverageLevel':
            case 'PeakValue':
            case 'PeakLevel':
              tag.id += `:${customTag.owner_identifier}`;
              tag.value = customTag.data.length === 4 ? UINT32_LE.get(customTag.data, 0) : null;
              if (tag.value === null) {
                warnings.addWarning(`Failed to parse PRIV:${customTag.owner_identifier}`);
              }
              break;
            default:
              warnings.addWarning(`Unknown PRIV owner-identifier: ${customTag.owner_identifier.slice(0, 128)}`);
          }
        }
        break;

      case 'POPM':
        tag.value = ID3v24TagMapper.toRating(tag.value as IPopularimeter);
        break;

      default:
        tag.value = toUrlTag(tag) ?? tag.value;
        break;
    }
  }
}
