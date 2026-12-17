import { createDebug } from 'obug';
import { isLrc, normalizeLyricsTag, parseLrc, parseLyrics } from '../lrc/LyricsParser.js';
import { UnexpectedFileContentError } from '../ParseError.js';
import {
  type AnyTagValue,
  type IAudioMetadata,
  type IComment,
  type ICommonMetadata,
  type IFormat,
  type ILyricsTag,
  type INativeTags,
  type IOptions,
  type IPicture,
  type IQualityInformation,
  type IRating,
  type ITrackInfo,
  type ITypedNativeTags,
  TrackTypeValueToKeyMap
} from '../type.js';
import { parseOriginationDate } from '../wav/OriginationDate.js';
import {
  countMetadataEntries,
  getMaxMemoryAllocation,
  getMaxMetadataEntries,
  getMaxTotalEntries,
  getMaxWarnings
} from './Allocation.js';
import { getArtist, getArtists } from './Artists.js';
import { CombinedTagMapper } from './CombinedTagMapper.js';
import { CommonTagMapper } from './GenericTagMapper.js';
import { type IGenericTag, isSingleton, isUnique, type TagType } from './GenericTagTypes.js';
import { detectImageType } from './MediaFileType.js';
import { normalizeBitrate } from './TrackInfo.js';
import { toNativeTyped, toRatio } from './Util.js';
import { VorbisMovement } from './VorbisMovement.js';

const debug = createDebug('music-metadata:collector');

type SingularArtistId = 'artist' | 'albumArtist';
type PluralArtistId = 'artists' | 'albumArtists';

const TagPriority: TagType[] = [
  'matroska',
  'APEv2',
  'vorbis',
  'ID3v2.4',
  'ID3v2.3',
  'ID3v2.2',
  'exif',
  'asf',
  'iTunes',
  'AIFF',
  'CAF',
  'ID3v1'
];

/**
 * Combines all generic-tag-mappers for each tag type
 */

export interface IWarningCollector {
  /**
   * Register parser warning
   * @param warning
   */
  addWarning(warning: string): void;
}

export interface INativeMetadataCollector extends IWarningCollector {
  /**
   * Only use this for reading
   */
  readonly format: IFormat;

  readonly common: ICommonMetadata;

  readonly native: INativeTags;

  readonly quality: IQualityInformation;

  /**
   * @returns {boolean} true if one or more tags have been found
   */
  hasAny(): boolean;

  setFormat<K extends keyof IFormat>(key: K, value: IFormat[K]): void;

  registerTagType(tagType: TagType): void;

  addTag(tagType: TagType, tagId: string, value: AnyTagValue): Promise<void>;

  /** Add a native tag which is not mapped to a common tag. */
  addNativeTag(tagType: TagType, tagId: string, value: AnyTagValue): void;

  /** Map a derived common value without adding a synthetic native tag. */
  postMap(tagType: TagType, tag: IGenericTag): Promise<void>;

  addStreamInfo(streamInfo: ITrackInfo): void;

  setAudioOnly(): void;
}

/**
 * Provided to the parser to update the metadata result.
 * Responsible for notifying observers synchronously after updates.
 */
export class MetadataCollector implements INativeMetadataCollector {
  public readonly format: IFormat = {
    tagTypes: [],
    trackInfo: []
  };

  public readonly native: INativeTags = {};

  private readonly vorbisMovement = new VorbisMovement();

  public get nativeTyped(): ITypedNativeTags {
    return toNativeTyped(this.native);
  }

  public readonly common: ICommonMetadata = Object.defineProperties(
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

  public readonly quality: IQualityInformation = {
    warnings: []
  };

  /**
   * Keeps track of origin priority for each mapped id
   */
  private readonly commonOrigin: {
    [id: string]: number;
  } = {};

  /**
   * Maps a tag type to a priority
   */
  private readonly originPriority: {
    [tagType: string]: number;
  } = {};

  /**
   * The selected year tag (e.g. TYER or ID3v1), which applies when the selected date holds no year
   */
  private yearTag?: { priority: number; value: number };

  private tagMapper = new CombinedTagMapper();

  private opts?: IOptions;

  /** Entries retained by all tags together */
  private entryCount = 0;

  /** The limits are read once, not for each tag or warning */
  private readonly maxTotalEntries: number;

  private readonly maxWarnings: number;

  public constructor(opts?: IOptions) {
    this.opts = opts;
    this.maxTotalEntries = getMaxTotalEntries(opts ?? {});
    this.maxWarnings = getMaxWarnings(opts ?? {});
    let priority = 1;
    for (const tagType of TagPriority) {
      this.originPriority[tagType] = priority++;
    }
    this.originPriority.artificial = 500; // Filled using alternative tags
    this.originPriority.id3v1 = 600; // Consider as the worst because of the field length limit
  }

  /**
   * @returns {boolean} true if one or more tags have been found
   */
  public hasAny() {
    return Object.keys(this.native).length > 0;
  }

  public addStreamInfo(streamInfo: ITrackInfo) {
    debug(
      `streamInfo: type=${streamInfo.type ? TrackTypeValueToKeyMap[streamInfo.type] : '?'}, codec=${streamInfo.codecName}`
    );
    if (normalizeBitrate(streamInfo.bitrate) === undefined) {
      delete streamInfo.bitrate;
    }
    const limit = this.maxTotalEntries;
    if (this.format.trackInfo.length >= limit) {
      throw new UnexpectedFileContentError('metadata', `Track count exceeds limit ${limit}`);
    }
    this.format.trackInfo.push(streamInfo);
  }

  public setFormat<K extends keyof IFormat>(key: K, value: IFormat[K]): void {
    // Objects may have been mutated in place, so only skip unchanged primitives.
    if ((value === null || typeof value !== 'object') && Object.is(this.format[key], value)) {
      return;
    }
    debug('format: %s = %s', key, value);
    // Allow internal writes while preserving each property's value type.
    (this.format as { -readonly [P in keyof IFormat]: IFormat[P] })[key] = value;

    if (key === 'chapters') {
      // Keep the legacy format field while exposing writable, container-neutral metadata.
      this.common.chapters = this.format.chapters;
      this.opts?.observer?.({ metadata: this, tag: { type: 'common', id: 'chapters', value } });
    }

    if (this.opts?.observer) {
      this.opts.observer({ metadata: this, tag: { type: 'format', id: key, value } });
    }
  }

  public setAudioOnly() {
    this.setFormat('hasAudio', true);
    this.setFormat('hasVideo', false);
  }

  public registerTagType(tagType: TagType): void {
    if (!this.format.tagTypes.includes(tagType)) {
      this.format.tagTypes.push(tagType);
    }
  }

  public async addTag(tagType: TagType, tagId: string, value: AnyTagValue): Promise<void> {
    this.addNativeTag(tagType, tagId, value);
    this.toCommon(tagType, tagId, value);
  }

  public addNativeTag(tagType: TagType, tagId: string, value: AnyTagValue): void {
    debug('tag %s.%s = %o', tagType, tagId, value);
    this.reserveEntries(countMetadataEntries(value));
    if (!this.native[tagType]) {
      this.registerTagType(tagType);
      this.native[tagType] = [];
    }
    this.native[tagType].push({ id: tagId, value });
  }

  /** Count the lines of parsed lyrics, of which the text is already counted as one entry */
  private reserveLyricLines({ syncText }: ILyricsTag): void {
    this.reserveEntries(Math.max(0, syncText.length - 1));
  }

  private reserveEntries(count: number): void {
    const limit = this.maxTotalEntries;
    this.entryCount += count;
    if (this.entryCount > limit) {
      throw new UnexpectedFileContentError('metadata', `Total metadata entry count exceeds limit ${limit}`);
    }
  }

  public addWarning(warning: string) {
    const { warnings } = this.quality;
    if (warnings.length < this.maxWarnings) {
      warnings.push({ message: warning });
    } else if (warnings.length === this.maxWarnings) {
      warnings.push({ message: `Warning limit of ${this.maxWarnings} exceeded, further warnings are omitted` });
    }
  }

  public async postMap(tagType: TagType | 'artificial', tag: IGenericTag): Promise<void> {
    this.mapCommon(tagType, tag);
  }

  /**
   * Map a common tag. Synchronous: every native tag passes through here, and an asynchronous
   * step per tag would cost more than the mapping itself.
   */
  private mapCommon(tagType: TagType | 'artificial', tag: IGenericTag): void {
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
          (this.common[totalId] === undefined || this.originPriority[tagType] < this.commonOrigin[totalId])
        ) {
          this.setGenericTag(tagType, { id: totalId, value: pair.of });
        }
        return;
      }

      case 'year': {
        const priority = this.originPriority[tagType];
        if (!this.yearTag || priority <= this.yearTag.priority) {
          this.yearTag = { priority, value: Number.parseInt(tag.value as string, 10) };
        }
        this.updateYear();
        return;
      }

      case 'bpm':
      case 'originalYear':
        tag.value = Number.parseInt(tag.value as string, 10);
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
        tag.value = typeof tag.value === 'string' ? Number.parseInt(tag.value, 10) : tag.value;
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
        break;

      case 'replayGainTrackGain':
      case 'replayGainTrackPeak':
      case 'replayGainAlbumGain':
      case 'replayGainAlbumPeak': {
        const ratio = toRatio(tag.value as string);
        if (!ratio) {
          this.addWarning(`Invalid ReplayGain value for ${tagType}.${tag.id}`);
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
          this.addWarning(`Invalid ReplayGain value for ${tagType}.${tag.id}`);
          return;
        }
        tag.value = value;
        break;
      }

      case 'replayGainAlbumMinMax':
      case 'replayGainTrackMinMax':
        tag.value = (tag.value as string).split(',', 2).map(v => Number.parseInt(v, 10));
        break;

      case 'replayGainUndo': {
        // MP3Gain writes "+004,+004,N", with W in place of N when the gain wrapped; aacgain writes "4,4"
        const [left, right, wrap] = (tag.value as string).split(',', 3);
        tag.value = {
          leftChannel: Number.parseInt(left, 10),
          rightChannel: Number.parseInt(right, 10),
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
          tag.value = parseLyrics(
            tag.value,
            getMaxMetadataEntries(this.opts ?? {}),
            getMaxMemoryAllocation(this.opts ?? {})
          );
          this.reserveLyricLines(tag.value as ILyricsTag);
        } else if (tag.value && typeof tag.value === 'object' && !Array.isArray(tag.value)) {
          const lyrics = tag.value as IComment & Partial<ILyricsTag>;
          if (lyrics.syncText === undefined && typeof lyrics.text === 'string' && isLrc(lyrics.text)) {
            // LRC text embedded in an un-synchronized lyrics frame (ID3 USLT/ULT)
            tag.value = {
              ...lyrics,
              ...parseLrc(lyrics.text, getMaxMetadataEntries(this.opts ?? {}), getMaxMemoryAllocation(this.opts ?? {}))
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
   * Convert native tags to common tags
   * @returns {IAudioMetadata} Native + common tags
   */
  public toCommonMetadata(): IAudioMetadata {
    return {
      format: this.format,
      native: this.native,
      get nativeTyped() {
        return toNativeTyped(this.native);
      },
      quality: this.quality,
      common: this.common
    };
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
    const priority = this.originPriority[tagType];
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
    if (priority < previousPriority && this.commonOrigin[pluralId] === this.originPriority.artificial) {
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
    if (!this.common[singularId] || this.commonOrigin[singularId] === this.originPriority.artificial) {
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
    this.addWarning('Empty picture tag found');
    return null;
  }

  /**
   * Convert native tag to common tags
   */
  private toCommon(tagType: TagType, tagId: string, value: AnyTagValue): void {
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
              const credit = this.tagMapper.mapTag(tagType, { id: `${tagId}:${role}`, value: person }, this);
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

    const genericTag = this.tagMapper.mapTag(tagType, tag, this);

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
    debug('common.%s = %s', tag.id, tag.value);
    const prio0 = this.commonOrigin[tag.id] || 1000;
    const prio1 = this.originPriority[tagType];

    if (isSingleton(tag.id)) {
      if (prio1 <= prio0) {
        (this.common[tag.id] as unknown) = tag.value;
        this.commonOrigin[tag.id] = prio1;
      } else {
        return debug('Ignore native tag (singleton): %s.%s = %s', tagType, tag.id, tag.value);
      }
    } else {
      if (prio1 === prio0) {
        if (!isUnique(tag.id) || (this.common[tag.id] as unknown[]).indexOf(tag.value) === -1) {
          (this.common[tag.id] as unknown[]).push(tag.value);
        } else {
          return debug('Ignore duplicate value: %s.%s = %s', tagType, tag.id, tag.value);
        }
        // no effect? this.commonOrigin[tag.id] = prio1;
      } else if (prio1 < prio0) {
        (this.common[tag.id] as unknown[]) = [tag.value];
        this.commonOrigin[tag.id] = prio1;
      } else {
        return debug('Ignore native tag (list): %s.%s = %s', tagType, tag.id, tag.value);
      }
    }
    this.notifyCommonTag(tag);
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
      this.notifyCommonTag({ id: 'year', value: year });
    }
  }

  private notifyCommonTag(tag: IGenericTag): void {
    if (this.opts?.observer) {
      this.opts.observer({ metadata: this, tag: { type: 'common', id: tag.id, value: tag.value } });
    }
  }
}

export function joinArtists(artists: string[]): string {
  if (artists.length > 2) {
    return `${artists.slice(0, artists.length - 1).join(', ')} & ${artists[artists.length - 1]}`;
  }
  return artists.join(' & ');
}
