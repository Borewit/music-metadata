import { UnexpectedFileContentError } from '../ParseError.js';
import type {
  AnyTagValue,
  AudioCodec,
  IAudioMetadata,
  ICodec,
  ICommonMetadata,
  IFormat,
  INativeTags,
  IOptions,
  IQualityInformation,
  ITag,
  ITagContainer,
  ITrack,
  ITrackCommon,
  ITrackInfo,
  ITypedNativeTags
} from '../type.js';
import { countMetadataEntries, getMaxTotalEntries, getMaxWarnings } from './Allocation.js';
import { CommonMetadataBuilder, createCommonMetadata } from './CommonMetadataBuilder.js';
import { type IGenericTag, isTrackTag, type TagType } from './GenericTagTypes.js';
import { normalizeBitrate } from './TrackInfo.js';
import { toNativeTyped } from './Util.js';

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
   * How long the file plays, in seconds, when the tracks tell this better than the duration of the container.
   * Becomes `format.duration`.
   */
  playbackDuration?: number;

  /**
   * @returns {boolean} true if one or more tags have been found
   */
  hasAny(): boolean;

  setFormat<K extends keyof IFormat>(key: K, value: IFormat[K]): void;

  /** Set properties of the codec of the audio, and keep the others; `undefined` removes a property. */
  setAudioCodec(codec: ICodec<AudioCodec>): void;

  registerTagType(tagType: TagType): void;

  addTag(tagType: TagType, tagId: string, value: AnyTagValue): Promise<void>;

  /** Add a native tag which is not mapped to a common tag. */
  addNativeTag(tagType: TagType, tagId: string, value: AnyTagValue): void;

  /** Count a tag value which is retained outside the native tags, as a tag of a track, against the total. */
  reserveTagValue(value: AnyTagValue): void;

  /** Map a derived common value without adding a synthetic native tag. */
  postMap(tagType: TagType, tag: IGenericTag): Promise<void>;

  addStreamInfo(streamInfo: ITrackInfo): void;

  /**
   * Set the native tags of a track, and map these to the common metadata of that track.
   * Count the values with reserveTagValue when reading them.
   * @param toMappedId Gives the ID by which a native tag is mapped, undefined to keep it as a native tag only; its own ID by default
   */
  addTrackTags(track: ITrackInfo, tagType: TagType, tags: ITag[], toMappedId?: (tag: ITag) => string | undefined): void;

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

  public get nativeTyped(): ITypedNativeTags {
    return toNativeTyped(this.native);
  }

  public readonly quality: IQualityInformation = {
    warnings: []
  };

  public readonly common: ICommonMetadata;

  public playbackDuration?: number;

  private readonly builder: CommonMetadataBuilder;

  /** Tags of a track, by the technical description of that track */
  private readonly trackTags = new Map<ITrackInfo, ITagContainer<ITrackCommon>>();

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
    this.builder = new CommonMetadataBuilder(
      {
        addWarning: warning => this.addWarning(warning),
        reserveEntries: count => this.reserveEntries(count),
        onCommonTag: ({ id, value }) => this.opts?.observer?.({ metadata: this, tag: { type: 'common', id, value } })
      },
      opts ?? {}
    );
    this.common = this.builder.common;
  }

  /**
   * @returns {boolean} true if one or more tags have been found
   */
  public hasAny() {
    return Object.keys(this.native).length > 0;
  }

  public addStreamInfo(streamInfo: ITrackInfo) {
    if (normalizeBitrate(streamInfo.bitrate) === undefined) {
      delete streamInfo.bitrate;
    }
    const limit = this.maxTotalEntries;
    if (this.format.trackInfo.length >= limit) {
      throw new UnexpectedFileContentError('metadata', `Track count exceeds limit ${limit}`);
    }
    this.format.trackInfo.push(streamInfo);
  }

  public addTrackTags(
    track: ITrackInfo,
    tagType: TagType,
    tags: ITag[],
    toMappedId?: (tag: ITag) => string | undefined
  ): void {
    // A tag of a track can be a tag of the file as well: do not repeat its warning
    const reported = new Set(this.quality.warnings.map(({ message }) => message));
    const builder = new CommonMetadataBuilder(
      {
        addWarning: warning => {
          if (!reported.has(warning)) {
            reported.add(warning);
            this.addWarning(warning);
          }
        },
        accepts: isTrackTag,
        reserveEntries: count => this.reserveEntries(count)
      },
      this.opts ?? {}
    );
    for (const tag of tags) {
      const id = toMappedId ? toMappedId(tag) : tag.id;
      if (id !== undefined) {
        builder.addTag(tagType, id, tag.value);
      }
    }
    this.trackTags.set(track, { common: builder.common, native: { [tagType]: tags } });
  }

  /** Tracks as found so far, composed on each access: parsers complete the technical description afterwards */
  public get tracks(): ITrack[] {
    return this.format.trackInfo.map(track => {
      const { tags: _tags, comment: _comment, description: _description, ...info } = track;
      return { ...info, ...(this.trackTags.get(track) ?? { common: createCommonMetadata(), native: {} }) };
    });
  }

  public setFormat<K extends keyof IFormat>(key: K, value: IFormat[K]): void {
    // Objects may have been mutated in place, so only skip unchanged primitives.
    if ((value === null || typeof value !== 'object') && Object.is(this.format[key], value)) {
      return;
    }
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

  public setAudioCodec(codec: ICodec<AudioCodec>): void {
    const current = this.format.audioCodec;
    // Parsers set the codec for each frame: leave an unchanged codec as it is
    if ((Object.keys(codec) as (keyof ICodec)[]).every(key => current?.[key] === codec[key])) {
      return;
    }
    const merged: ICodec<AudioCodec> = { ...current, ...codec };
    for (const key of Object.keys(merged) as (keyof ICodec)[]) {
      if (merged[key] === undefined) {
        delete merged[key];
      }
    }
    this.setFormat('audioCodec', Object.keys(merged).length > 0 ? merged : undefined);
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
    this.builder.addTag(tagType, tagId, value);
  }

  public reserveTagValue(value: AnyTagValue): void {
    this.reserveEntries(countMetadataEntries(value));
  }

  public addNativeTag(tagType: TagType, tagId: string, value: AnyTagValue): void {
    this.reserveEntries(countMetadataEntries(value));
    if (!this.native[tagType]) {
      this.registerTagType(tagType);
      this.native[tagType] = [];
    }
    this.native[tagType].push({ id: tagId, value });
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
    this.builder.mapCommon(tagType, tag);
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
      common: this.common,
      tracks: this.tracks
    };
  }
}
