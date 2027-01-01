import { isLrc, normalizeLyricsTag, parseLrc, parseLyrics } from '../lrc/LyricsParser.js';
import type {
  AnyTagValue,
  IComment,
  ICommonMetadata,
  ILyricsTag,
  IOptions,
  IPicture,
  IRating,
  ISynchronizedLyricsFrame
} from '../type.js';
import { parseOriginationDate } from '../wav/OriginationDate.js';
import { getMaxMemoryAllocation, getMaxMetadataEntries } from './Allocation.js';
import { getArtist, getArtists } from './Artists.js';
import { CombinedTagMapper } from './CombinedTagMapper.js';
import { CommonTagMapper } from './GenericTagMapper.js';
import { type GenericTagId, type IGenericTag, isSingleton, isUnique, type TagType } from './GenericTagTypes.js';
import { detectImageType } from './MediaFileType.js';
import type { IWarningCollector } from './MetadataCollector.js';
import { toRatio } from './Util.js';
import { VorbisMovement } from './VorbisMovement.js';

type SingularArtistId = 'artist' | 'albumArtist';
type PluralArtistId = 'artists' | 'albumArtists';

/**
 * Maps a tag type to a priority. Lower numbers take precedence across all inputs.
 */
const TagPriority: Record<TagType | 'artificial', number> = {
  matroska: 1,
  APEv2: 2,
  vorbis: 3,
  'ID3v2.4': 4,
  'ID3v2.3': 5,
  'ID3v2.2': 6,
  exif: 7,
  asf: 8,
  iTunes: 9,
  AIFF: 10,
  CAF: 11,
  ID3v1: 12, // Consider as the worst because of the field length limit
  artificial: 500 // Filled using alternative tags
};

/** Common tags which are derived from text: any other value, such as an MP4 integer, is kept as a native tag only */
const textTags: ReadonlySet<string> = new Set([
  'date',
  'replayGainTrackGain',
  'replayGainTrackPeak',
  'replayGainAlbumGain',
  'replayGainAlbumPeak',
  'replayGainTrackMinMax',
  'replayGainAlbumMinMax',
  'replayGainUndo'
]);

export interface ICommonMetadataContext extends IWarningCollector {
  /** Count retained entries against the total of the file */
  reserveEntries(count: number): void;
  /** Tells whether a common tag is to be set; all tags by default */
  accepts?(id: GenericTagId): boolean;
  /** Called after each change of a common tag */
  onCommonTag?(tag: IGenericTag): void;
}

export function createCommonMetadata(): ICommonMetadata {
  return Object.defineProperties(
    {},
    {
      getArtist: {
        value(this: ICommonMetadata): string | undefined {
          return getArtist(this);
        }
      },
      getArtists: {
        value(this: ICommonMetadata): string[] | undefined {
          return getArtists(this);
        }
      }
    }
  ) as ICommonMetadata;
}

/**
 * Maps native tags to common metadata, of either the file or a single track.
 * Each instance has its own tag priorities, and other state which depends on the tags seen before.
 */
export class CommonMetadataBuilder {
  public readonly common = createCommonMetadata();

  private readonly vorbisMovement = new VorbisMovement();

  /**
   * Keeps track of origin priority for each mapped id
   */
  private readonly commonOrigin: {
    [id: string]: number;
  } = {};

  /**
   * The selected year tag (e.g. TYER or ID3v1), which applies when the selected date holds no year
   */
  private yearTag?: { priority: number; value: number };

  private readonly tagMapper = new CombinedTagMapper();

  public constructor(
    private readonly context: ICommonMetadataContext,
    private readonly opts: IOptions
  ) {}

  /** Count the lines and words of parsed lyrics, of which the text is already counted as one entry */
  private reserveLyricLines({ lines }: ILyricsTag): void {
    const entries = lines.reduce((count, line) => count + 1 + (line.words?.length ?? 0), 0);
    this.context.reserveEntries(Math.max(0, entries - 1));
  }

  /**
   * Map a common tag. Synchronous: every native tag passes through here, and an asynchronous
   * step per tag would cost more than the mapping itself.
   */
  public mapCommon(tagType: TagType | 'artificial', tag: IGenericTag): void {
    if (textTags.has(tag.id) && typeof tag.value !== 'string') {
      return;
    }
    // Common tag (alias) found

    // check if we need to do something special with common tag
    // if the event has been aliased then we need to clean it before
    // it is emitted to the user. e.g. genre (20) -> Electronic
    switch (tag.id) {
      case 'artist':
        this.handleSingularArtistTag(tagType, tag, 'artist', 'artists');
        return;

      case 'albumArtist':
        this.handleSingularArtistTag(tagType, tag, 'albumArtist', 'albumArtists');
        return;

      case 'artists':
        this.handlePluralArtistTag(tagType, tag, 'artist', 'artists');
        return;

      case 'albumArtists':
        this.handlePluralArtistTag(tagType, tag, 'albumArtist', 'albumArtists');
        return;

      case 'picture': {
        const picture = this.postFixPicture(tag.value as IPicture);
        if (picture !== null) {
          tag.value = picture;
          this.setGenericTag(tagType, tag);
        }
        return;
      }

      case 'trackTotal':
      case 'discTotal':
      case 'movementTotal': {
        const total = CommonTagMapper.toIntOrNull(tag.value as string);
        if (total !== null) {
          this.setGenericTag(tagType, { id: tag.id, value: total });
        }
        return;
      }

      case 'trackNumber':
      case 'discNumber':
      case 'movementNumber': {
        const pair = CommonTagMapper.normalizeTrack(tag.value as string);
        if (pair.no !== null) {
          this.setGenericTag(tagType, { id: tag.id, value: pair.no });
        }
        const totalId =
          tag.id === 'trackNumber' ? 'trackTotal' : tag.id === 'discNumber' ? 'discTotal' : 'movementTotal';
        if (
          pair.of !== null &&
          (this.common[totalId] === undefined || TagPriority[tagType] < this.commonOrigin[totalId])
        ) {
          this.setGenericTag(tagType, { id: totalId, value: pair.of });
        }
        return;
      }

      case 'year': {
        // A number tag which holds no number is kept as a native tag only
        const value = CommonTagMapper.toIntOrNull(tag.value as string);
        if (value === null) {
          return;
        }
        const priority = TagPriority[tagType];
        if (!this.yearTag || priority <= this.yearTag.priority) {
          this.yearTag = { priority, value };
        }
        this.updateYear();
        return;
      }

      case 'bpm': {
        // DJ software writes a decimal bpm, like '128.5'; keep it as written
        const bpm = typeof tag.value === 'number' ? tag.value : Number.parseFloat(tag.value as string);
        tag.value = Number.isFinite(bpm) ? bpm : null;
        break;
      }

      case 'originalYear':
        tag.value = CommonTagMapper.toIntOrNull(tag.value as string);
        break;

      case 'date':
        this.setGenericTag(tagType, tag);
        this.updateYear();
        return;

      case 'recordingDate':
        if (tagType === 'exif') {
          const date = parseOriginationDate(String(tag.value));
          if (date === undefined) {
            return;
          }
          tag.value = date;
        }
        break;

      case 'tvSeason':
      case 'tvEpisode':
      case 'hdVideo':
      case 'stik':
      case 'playCounter':
      case 'discogsLabelId':
      case 'discogsReleaseId':
      case 'discogsMasterReleaseId':
      case 'discogsArtistId':
      case 'discogsVotes':
        tag.value = typeof tag.value === 'string' ? CommonTagMapper.toIntOrNull(tag.value) : tag.value;
        break;

      case 'averageLevel':
      case 'peakLevel': {
        const value = typeof tag.value === 'string' && tag.value.trim() ? Number(tag.value) : tag.value;
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return;
        }
        tag.value = value;
        break;
      }

      case 'discogsRating':
        tag.value = typeof tag.value === 'string' ? Number.parseFloat(tag.value) : tag.value;
        if (Number.isNaN(tag.value)) {
          return;
        }
        break;

      case 'replayGainTrackGain':
      case 'replayGainTrackPeak':
      case 'replayGainAlbumGain':
      case 'replayGainAlbumPeak': {
        const ratio = toRatio(tag.value as string);
        if (!ratio) {
          this.context.addWarning(`Invalid ReplayGain value for ${tagType}.${tag.id}`);
          return;
        }
        tag.value = ratio;
        break;
      }

      case 'replayGainAlbumRange':
      case 'replayGainTrackRange':
      case 'replayGainReferenceLoudness': {
        const unit = tag.id === 'replayGainReferenceLoudness' ? 'dB' : '(?:dB|LU)';
        const match =
          typeof tag.value === 'string'
            ? tag.value
                .trim()
                .match(new RegExp(`^([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?)\\s*(?:${unit})?$`, 'i'))
            : null;
        const value = typeof tag.value === 'number' ? tag.value : match ? Number(match[1]) : Number.NaN;
        if (!Number.isFinite(value) || (tag.id !== 'replayGainReferenceLoudness' && value < 0)) {
          this.context.addWarning(`Invalid ReplayGain value for ${tagType}.${tag.id}`);
          return;
        }
        tag.value = value;
        break;
      }

      case 'replayGainAlbumMinMax':
      case 'replayGainTrackMinMax': {
        const minMax = (tag.value as string).split(',', 2).map(v => Number.parseInt(v, 10));
        if (minMax.length !== 2 || minMax.some(Number.isNaN)) {
          this.context.addWarning(`Invalid ReplayGain value for ${tagType}.${tag.id}`);
          return;
        }
        tag.value = minMax;
        break;
      }

      case 'replayGainUndo': {
        // MP3Gain writes "+004,+004,N", with W in place of N when the gain wrapped; aacgain writes "4,4"
        const [left, right, wrap] = (tag.value as string).split(',', 3);
        const leftChannel = Number.parseInt(left, 10);
        const rightChannel = Number.parseInt(right, 10);
        if (Number.isNaN(leftChannel) || Number.isNaN(rightChannel)) {
          this.context.addWarning(`Invalid ReplayGain value for ${tagType}.${tag.id}`);
          return;
        }
        tag.value = {
          leftChannel,
          rightChannel,
          ...(wrap?.trim().toUpperCase() === 'W' ? { wrap: true } : {})
        };
        break;
      }

      case 'rating': {
        // A rating which is not a number, or out of range, is kept as a native tag only; an unrated entry stays
        if (typeof tag.value !== 'object' || tag.value === null) {
          return;
        }
        const { rating } = tag.value as IRating;
        if (rating !== undefined && !(Number.isFinite(rating) && rating >= 0 && rating <= 1)) {
          return;
        }
        break;
      }

      case 'gapless': // iTunes gap-less flag
      case 'compilation':
      case 'podcast':
      case 'showMovement':
        tag.value = tag.value === '1' || tag.value === 1 || tag.value === true; // boolean
        break;

      case 'isrcs': {
        // Only keep unique values
        const commonTag = this.common[tag.id];
        if (commonTag && commonTag.indexOf(tag.value as string) !== -1) {
          return;
        }
        break;
      }

      case 'comments':
        if (typeof tag.value === 'string') {
          tag.value = { text: tag.value };
        }
        if ((tag.value as IComment).descriptor === 'iTunes_CDDB_1') {
          this.setGenericTag(tagType, { id: 'itunesCddb1', value: (tag.value as IComment).text ?? '' });
        }
        if ((tag.value as IComment).descriptor === 'iTunPGAP') {
          // The iTunes gapless flag is read as gapless only: written back, a comment would duplicate it
          this.setGenericTag(tagType, { id: 'gapless', value: (tag.value as IComment).text === '1' });
          return;
        }
        break;

      case 'lyrics':
        if (typeof tag.value === 'string') {
          tag.value = parseLyrics(tag.value, getMaxMetadataEntries(this.opts), getMaxMemoryAllocation(this.opts));
          this.reserveLyricLines(tag.value as ILyricsTag);
        } else if (tag.value && typeof tag.value === 'object' && !Array.isArray(tag.value)) {
          const lyrics = tag.value as IComment & Partial<ISynchronizedLyricsFrame>;
          if (lyrics.syncText === undefined && typeof lyrics.text === 'string' && isLrc(lyrics.text)) {
            // LRC text embedded in an un-synchronized lyrics frame (ID3 USLT/ULT)
            tag.value = {
              ...lyrics,
              ...parseLrc(lyrics.text, getMaxMetadataEntries(this.opts), getMaxMemoryAllocation(this.opts))
            };
            this.reserveLyricLines(tag.value as ILyricsTag);
          } else {
            tag.value = normalizeLyricsTag(lyrics);
          }
        }
        break;

      default:
      // nothing to do
    }

    if (tag.value !== null) {
      this.setGenericTag(tagType, tag);
    }
  }

  /**
   * Handle singular artist tags (artist, albumartist) and cross-populate to plural form
   */
  private handleSingularArtistTag(
    tagType: TagType | 'artificial',
    tag: IGenericTag,
    singularId: SingularArtistId,
    pluralId: PluralArtistId
  ): void {
    const previousPriority = this.commonOrigin[singularId];
    const priority = TagPriority[tagType];
    if (previousPriority === priority) {
      // Repeated values from one source are individual names, starting with the first value.
      const first = this.common[singularId];
      if (!this.common[pluralId] && typeof first === 'string') {
        this.setGenericTag('artificial', { id: pluralId, value: first });
      }
      this.mapCommon('artificial', { id: pluralId, value: tag.value });
      return;
    }

    // A higher-priority credit starts a new group. Native lists have their own source priority.
    if (priority < previousPriority && this.commonOrigin[pluralId] === TagPriority.artificial) {
      delete this.common[pluralId];
      delete this.commonOrigin[pluralId];
    }

    // A single display credit, such as "A feat. B", is not a list of individual names.
    this.setGenericTag(tagType, tag);
  }

  /**
   * Handle plural artist tags (artists, albumartists) and cross-populate to singular form
   */
  private handlePluralArtistTag(
    tagType: TagType | 'artificial',
    tag: IGenericTag,
    singularId: SingularArtistId,
    pluralId: PluralArtistId
  ): void {
    if (!this.common[singularId] || this.commonOrigin[singularId] === TagPriority.artificial) {
      if (!this.common[pluralId] || this.common[pluralId].indexOf(tag.value as string) === -1) {
        // Fill singular using plural source
        const values = (this.common[pluralId] || []).concat([tag.value as string]);
        const value = joinArtists(values);
        this.setGenericTag('artificial', { id: singularId, value });
      }
    }

    this.setGenericTag(tagType, tag);
  }

  /**
   * Fix some common issues with picture object
   * @param picture Picture
   */
  private postFixPicture(picture: IPicture): IPicture | null {
    if (picture.data && picture.data.length > 0) {
      if (!picture.format) {
        const mimeType = detectImageType(picture.data);
        if (mimeType) {
          picture.format = mimeType;
        } else {
          return null;
        }
      }
      picture.format = picture.format.toLocaleLowerCase();
      switch (picture.format) {
        case 'image/jpg':
          picture.format = 'image/jpeg'; // ToDo: register warning
      }
      return picture;
    }
    this.context.addWarning('Empty picture tag found');
    return null;
  }

  /**
   * Convert native tag to common tags
   */
  public addTag(tagType: TagType, tagId: string, value: AnyTagValue): void {
    // Expand involved-person roles for mapping without adding synthetic native tags.
    if (
      ((tagType === 'ID3v2.2' && tagId === 'IPL') ||
        (tagType === 'ID3v2.3' && tagId === 'IPLS') ||
        (tagType === 'ID3v2.4' && (tagId === 'TIPL' || tagId === 'TMCL'))) &&
      value !== null &&
      typeof value === 'object'
    ) {
      for (const [role, people] of Object.entries(value)) {
        if (Array.isArray(people)) {
          for (const person of people) {
            if (typeof person === 'string' && person.length > 0) {
              const credit = this.tagMapper.mapTag(tagType, { id: `${tagId}:${role}`, value: person }, this.context);
              if (credit) {
                this.mapCommon(tagType, credit);
              } else if (tagId !== 'TIPL') {
                // In ID3v2.3, IPLS combines production roles and instrument
                // credits. In ID3v2.4, TMCL contains only musician credits.
                this.mapCommon(tagType, {
                  id: 'performer:instrument',
                  value: role && role.toLowerCase() !== 'performer' ? `${person} (${role})` : person
                });
              }
            }
          }
        }
      }
      return;
    }

    if (tagType === 'vorbis' && this.vorbisMovement.add(tagId, String(value))) {
      const movement = this.vorbisMovement.value;
      if (movement.name !== undefined) {
        this.mapCommon(tagType, { id: 'movement', value: movement.name });
      }
      // Selection already resolves embedded versus dedicated totals.
      if (movement.index.of === null) {
        delete this.common.movementTotal;
      } else {
        this.mapCommon(tagType, { id: 'movementTotal', value: String(movement.index.of) });
      }
      this.mapCommon(tagType, { id: 'movementNumber', value: String(movement.index.no ?? '') });
      return;
    }

    const tag = { id: tagId, value };

    const genericTag = this.tagMapper.mapTag(tagType, tag, this.context);

    if (genericTag) {
      if (Array.isArray(genericTag.value)) {
        for (const value of genericTag.value) {
          this.mapCommon(tagType, { id: genericTag.id, value });
        }
      } else {
        this.mapCommon(tagType, genericTag);
      }
    }
  }

  /**
   * Set generic tag
   */
  private setGenericTag(tagType: TagType | 'artificial', tag: IGenericTag) {
    if (this.context.accepts && !this.context.accepts(tag.id)) {
      return;
    }
    const prio0 = this.commonOrigin[tag.id] || 1000;
    const prio1 = TagPriority[tagType];

    if (isSingleton(tag.id)) {
      if (prio1 <= prio0) {
        (this.common[tag.id] as unknown) = tag.value;
        this.commonOrigin[tag.id] = prio1;
      } else {
        return; // Ignore native tag (singleton)
      }
    } else {
      if (prio1 === prio0) {
        if (!isUnique(tag.id) || (this.common[tag.id] as unknown[]).indexOf(tag.value) === -1) {
          (this.common[tag.id] as unknown[]).push(tag.value);
        } else {
          return; // Ignore duplicate value
        }
        // no effect? this.commonOrigin[tag.id] = prio1;
      } else if (prio1 < prio0) {
        (this.common[tag.id] as unknown[]) = [tag.value];
        this.commonOrigin[tag.id] = prio1;
      } else {
        return; // Ignore native tag (list)
      }
    }
    this.context.onCommonTag?.(tag);
  }

  /**
   * common.year is derived from the selected tags, in whichever order they arrive:
   * the year of common.date, or else the selected year tag.
   */
  private updateYear(): void {
    // ToDo: be more strict on 'YYYY...'
    const dateYear = Number.parseInt(this.common.date?.substring(0, 4) ?? '', 10);
    const year = Number.isNaN(dateYear) ? this.yearTag?.value : dateYear;
    if (Object.is(year, this.common.year)) {
      return;
    }
    if (year === undefined) {
      delete this.common.year;
    } else {
      this.common.year = year;
      this.context.onCommonTag?.({ id: 'year', value: year });
    }
  }
}

export function joinArtists(artists: string[]): string {
  if (artists.length > 2) {
    return `${artists.slice(0, artists.length - 1).join(', ')} & ${artists[artists.length - 1]}`;
  }
  return artists.join(' & ');
}
