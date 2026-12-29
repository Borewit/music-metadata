import { isRandomAccessTokenizer } from 'strtok3';
import * as Token from 'token-types';
import {
  countMetadataEntries,
  getMaxChapterCount,
  getMaxMemoryAllocation,
  getMaxMetadataEntries,
  getMaxTotalEntries,
  readBuffer,
  validateAllocation
} from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import type { TagType } from '../common/GenericTagTypes.js';
import { type InflateBudget, inflate } from '../common/Inflate.js';
import type { IWarningCollector } from '../common/MetadataCollector.js';
import { findLast, splitText } from '../common/Util.js';
import type { AnyTagValue, IChapter, ITag } from '../type.js';
import { mergeChainedTags } from './ChainedTags.js';
import {
  getFrameHeaderLength,
  Id3v24FrameLengthResolver,
  type IFrameHeader,
  readFrameHeader,
  removeUnsyncBytes,
  stripFrameInfo
} from './FrameHeader.js';
import {
  type Chapter,
  FrameParser,
  Id3v2ContentError,
  Id3v2LimitError,
  type ITextTag,
  type TableOfContents
} from './FrameParser.js';
import { ID3v2Header, type ID3v2MajorVersion, type IID3v2header, UINT32SYNCSAFE } from './ID3v2Token.js';
import { readBodyWithoutCovers } from './SkipCovers.js';

export interface FrameWarningCollector extends IWarningCollector {
  addWarning(message: string, recovery?: 'plain-frame-length'): void;
}

export class ID3v2Parser extends BasicParser {
  public static readonly removeUnsyncBytes = removeUnsyncBytes;

  private static readFrameData(
    uint8Array: Uint8Array,
    frameHeader: IFrameHeader,
    majorVer: ID3v2MajorVersion,
    includeCovers: boolean,
    warningCollector: IWarningCollector,
    maxEntries: number,
    id3v23Separator: string | undefined
  ) {
    const frameParser = new FrameParser(majorVer, warningCollector, maxEntries, id3v23Separator);
    switch (majorVer) {
      case 2:
        return frameParser.readData(uint8Array, frameHeader.id, includeCovers);
      case 3:
      case 4:
        return frameParser.readData(uint8Array, frameHeader.id, includeCovers);
      default:
        throw makeUnexpectedMajorVersionError(majorVer);
    }
  }

  /**
   * Create a combined tag key, of tag & description
   * @param tag e.g.: COM
   * @param description e.g. iTunPGAP
   * @returns string e.g. COM:iTunPGAP
   */
  private static makeDescriptionTagName(tag: string, description: string): string {
    return tag + (description ? `:${description}` : '');
  }

  private id3Header!: IID3v2header;
  private headerType!: TagType;

  /** The frames of the tags which are read, by major version */
  private readonly tags = new Map<ID3v2MajorVersion, ITag[][]>();

  /** Entries held by the tags which are read: successive tags are kept until they are merged */
  private entryCount = 0;

  /** Major version of the last tag which has chapters */
  private chapterMajor?: ID3v2MajorVersion;

  public async parse(): Promise<void> {
    await this.readTag();
    await this.addTags();
  }

  /**
   * Read a tag, without adding it to the metadata.
   * Of successive tags of the same version, the frames of the last tag replace those of the earlier ones.
   */
  public async readTag(): Promise<void> {
    const id3Header = await this.tokenizer.readToken(ID3v2Header);

    if (id3Header.fileIdentifier !== 'ID3') {
      throw new Id3v2ContentError("expected ID3-header file-identifier 'ID3' was not found");
    }

    const fileSize = this.tokenizer.fileInfo.size;
    if (fileSize !== undefined) {
      const remainingBytes = fileSize - this.tokenizer.position;
      if (id3Header.size > remainingBytes) {
        throw new Id3v2ContentError(`ID3v2 tag size ${id3Header.size} exceeds remaining file size ${remainingBytes}`);
      }
    }

    this.id3Header = id3Header;

    const { major } = id3Header.version;
    const tags = await this.parseId3Data(id3Header.size);
    if (tags.some(({ id }) => id === 'CHAP')) {
      this.chapterMajor = major;
    }
    const earlier = this.tags.get(major);
    if (earlier) {
      earlier.push(tags);
    } else {
      this.tags.set(major, [tags]);
    }
    if (id3Header.version.major === 4 && id3Header.flags.footer) {
      await this.tokenizer.ignore(10); // The footer repeats the header
    }
  }

  /** Add the tags which are read to the metadata */
  public async addTags(): Promise<void> {
    for (const [major, chain] of this.tags) {
      const tags = mergeChainedTags(chain);
      this.headerType = `ID3v2.${major}` as TagType;
      await this.addFrames(tags);
      if (major === 3) {
        await this.mapRecordingDate(tags);
      }
      // The release date frame takes priority over a user defined one, regardless of frame order
      const releaseDate = findLast(tags, tag => tag.id === 'TDRL')?.value;
      if (Array.isArray(releaseDate) && releaseDate.at(-1)) {
        await this.metadata.postMap(this.headerType, { id: 'releaseDate', value: releaseDate.at(-1) });
      }
      if (major === this.chapterMajor) {
        this.metadata.setFormat('chapters', this.mapId3v2Chapters(this.metadata.native[this.headerType]));
      }
    }
    this.tags.clear();
  }

  private static getExtendedHeaderSize(data: Uint8Array, major: ID3v2MajorVersion): number {
    if (data.length < Token.UINT32_BE.len) {
      throw new Id3v2ContentError('ID3v2 extended header size field exceeds tag boundary');
    }
    // The ID3v2.3 size excludes its own 4 bytes, the synchsafe ID3v2.4 size includes them
    const extendedHeaderSize = major === 4 ? UINT32SYNCSAFE.get(data, 0) : Token.UINT32_BE.get(data, 0) + 4;
    // An ID3v2.3 extended header takes at least 10 bytes, an ID3v2.4 one at least 6
    const minimumSize = major === 4 ? 6 : 10;
    if (extendedHeaderSize < minimumSize || extendedHeaderSize > data.length) {
      throw new Id3v2ContentError(`Invalid ID3v2 extended header size: ${extendedHeaderSize}`);
    }
    return extendedHeaderSize;
  }

  private async parseId3Data(dataLen: number): Promise<ITag[]> {
    const { flags, version } = this.id3Header;
    if (
      this.options.skipCovers &&
      isRandomAccessTokenizer(this.tokenizer) &&
      !flags.isExtendedHeader &&
      // In an unsynchronised ID3v2.2 or ID3v2.3 tag, the frame sizes do not match the offsets in the file
      !(flags.unsynchronisation && version.major < 4)
    ) {
      validateAllocation(dataLen, this.options, message => new Id3v2ContentError(message));
      return this.parseMetadata(
        await readBodyWithoutCovers(this.tokenizer, this.id3Header, getMaxMetadataEntries(this.options))
      );
    }
    // Own the complete on-disk body before resynchronising, including custom tokenizer inputs.
    const uint8Array = await readBuffer(
      this.tokenizer,
      dataLen,
      this.options,
      undefined,
      message => new Id3v2ContentError(message)
    );
    return this.parseMetadata(uint8Array);
  }

  private async addFrames(tags: ITag[]): Promise<void> {
    for (const tag of tags) {
      switch (tag.id) {
        case 'TXX':
        case 'TXXX':
          if (tag.value) {
            await this.handleTag(tag, (tag.value as ITextTag).text, () => (tag.value as ITextTag).description);
          }
          break;
        default:
          await (Array.isArray(tag.value)
            ? Promise.all(tag.value.map(value => this.addTag(tag.id, value)))
            : this.addTag(tag.id, tag.value));
      }
    }
  }

  private async mapRecordingDate(tags: ITag[]): Promise<void> {
    const text = (id: string) =>
      (findLast(tags, tag => tag.id === id && (tag.value as string[]).at(-1))?.value as string[] | undefined)?.at(-1);
    // Explicit timestamps take priority over the legacy components, regardless of frame order.
    const discogs = findLast(
      tags,
      tag =>
        tag.id === 'TXXX' &&
        (tag.value as ITextTag).description.toUpperCase() === 'DISCOGS_RELEASED' &&
        (tag.value as ITextTag).text.at(-1)
    );
    const explicit = text('TDRC') ?? text('TDRV') ?? (discogs?.value as ITextTag | undefined)?.text.at(-1);
    if (explicit) {
      await this.metadata.postMap(this.headerType, { id: 'date', value: explicit });
      return;
    }

    const year = text('TYER');
    if (!year || !/^\d{4}$/.test(year)) {
      return;
    }

    let date = year;
    const dayMonth = text('TDAT');
    if (dayMonth && /^\d{4}$/.test(dayMonth)) {
      const day = Number(dayMonth.slice(0, 2));
      const month = Number(dayMonth.slice(2));
      const y = Number(year);
      const leapYear = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
      const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (day >= 1 && day <= daysInMonth[month - 1]) {
        date += `-${dayMonth.slice(2)}-${dayMonth.slice(0, 2)}`;
        const time = text('TIME');
        if (time && /^([01]\d|2[0-3])[0-5]\d$/.test(time)) {
          date += `T${time.slice(0, 2)}:${time.slice(2)}`;
        }
      }
    }
    await this.metadata.postMap(this.headerType, { id: 'date', value: date });
  }

  private async handleTag(
    tag: ITag,
    values: string[],
    descriptor: (x: AnyTagValue) => string,
    resolveValue: (x: string) => string = value => value
  ): Promise<void> {
    await Promise.all(
      values.map(value =>
        this.addTag(ID3v2Parser.makeDescriptionTagName(tag.id, descriptor(value)), resolveValue(value))
      )
    );
  }

  private async addTag(id: string, value: AnyTagValue): Promise<void> {
    await this.metadata.addTag(this.headerType, id, value);
  }

  public static *frames(data: Uint8Array, header: IID3v2header, warnings: FrameWarningCollector, maxEntries: number) {
    // ID3v2.2 and ID3v2.3 unsynchronise the whole tag, ID3v2.4 flags each frame
    if (header.flags.unsynchronisation && header.version.major < 4) {
      data = ID3v2Parser.removeUnsyncBytes(data);
    }
    if (header.flags.isExtendedHeader) {
      data = data.subarray(ID3v2Parser.getExtendedHeaderSize(data, header.version.major));
    }
    const frameLengthResolver = new Id3v24FrameLengthResolver(data, maxEntries);
    let offset = 0;
    let frameCount = 0;
    while (true) {
      if (offset === data.length) {
        break;
      }

      // Padding follows the last frame and consists entirely of zero bytes.
      // Check before requiring a complete frame header: padding can be shorter.
      if (data[offset] === 0) {
        if (data.subarray(offset).some(byte => byte !== 0)) {
          warnings.addWarning('Non-zero bytes found in ID3v2 padding');
        }
        break;
      }

      const frameHeaderLength = getFrameHeaderLength(header.version.major);

      if (offset + frameHeaderLength > data.length) {
        warnings.addWarning('Illegal ID3v2 tag length');
        break;
      }

      const frameHeaderBytes = data.subarray(offset, offset + frameHeaderLength);
      offset += frameHeaderLength;
      const frameHeader = readFrameHeader(frameHeaderBytes, header.version.major, warnings);
      if (header.version.major === 4) {
        const frameLength = frameLengthResolver.getFrameLength(offset, frameHeaderBytes, frameHeader.length);
        if (frameLength !== frameHeader.length) {
          warnings.addWarning(
            `ID3v2.4 frame ${frameHeader.id} size is not a synchsafe integer, read it as a plain 32-bit integer`,
            'plain-frame-length'
          );
          frameHeader.length = frameLength;
        }
      }
      if (++frameCount > maxEntries) {
        throw new Id3v2LimitError('Frame count exceeds entry limit');
      }

      const frameDataBytes = data.subarray(offset, offset + frameHeader.length);
      offset += frameHeader.length;
      yield { frameHeader, frameDataBytes };
    }
  }

  /**
   * Get the body of a frame, as it is without its format flags
   * @param budget Number of bytes which may still be decompressed
   * @returns The body, or undefined, with a warning, when it cannot be read
   */
  private async decodeFrame(
    data: Uint8Array,
    { id, flags }: IFrameHeader,
    budget: InflateBudget
  ): Promise<Uint8Array | undefined> {
    if (flags?.format.encryption) {
      this.metadata.addWarning(`Encrypted ID3v2 frame ${id} skipped`);
      return;
    }
    const body = stripFrameInfo(data, flags, this.id3Header.version.major);
    if (!flags?.format.compression) {
      return body;
    }
    if (id === 'APIC' && this.options.skipCovers) {
      return;
    }
    try {
      return await inflate(body, budget);
    } catch (error) {
      this.metadata.addWarning(
        `Compressed ID3v2 frame ${id} skipped: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async parseMetadata(data: Uint8Array): Promise<ITag[]> {
    const tags: ITag[] = [];
    // The decompressed frames of all tags share the allocation limit, also those of embedded tags
    this.options.inflateBudget ??= { left: getMaxMemoryAllocation(this.options) };
    const { inflateBudget } = this.options;
    for (const { frameHeader, frameDataBytes } of ID3v2Parser.frames(
      data,
      this.id3Header,
      this.metadata,
      getMaxMetadataEntries(this.options)
    )) {
      let body: Uint8Array | undefined = frameDataBytes;
      if (hasFormatFlags(frameHeader)) {
        body = await this.decodeFrame(frameDataBytes, frameHeader, inflateBudget);
        if (!body) {
          continue;
        }
      }
      const values = ID3v2Parser.readFrameData(
        body,
        frameHeader,
        this.id3Header.version.major,
        !this.options.skipCovers,
        this.metadata,
        getMaxMetadataEntries(this.options),
        this.options.id3v23Separator
      );
      if (values) {
        this.entryCount += countMetadataEntries(values);
        if (this.entryCount > getMaxTotalEntries(this.options)) {
          throw new Id3v2LimitError('Total frame value count exceeds limit');
        }
        tags.push({ id: frameHeader.id, value: values });
      }
    }
    return tags;
  }

  /**
   * Convert parsed ID3v2 chapter frames (CHAP / CTOC) to common chapter metadata.
   *
   * This function expects the `native` tags already to contain parsed `CHAP` and `CTOC` frame values,
   * as produced by `FrameParser.readData`.
   */
  private mapId3v2Chapters(id3Tags?: ITag[]): IChapter[] | undefined {
    if (!id3Tags) {
      return;
    }

    const chapFrames = id3Tags.filter(t => t.id === 'CHAP').map(t => t.value as Chapter);
    if (!chapFrames.length) {
      return;
    }

    const tocFrames = id3Tags.filter(t => t.id === 'CTOC').map(t => t.value as TableOfContents);
    const topLevelToc = tocFrames.find(t => t.flags.topLevel);

    const chapterById = new Map<string, Chapter>();
    for (const chap of chapFrames) {
      chapterById.set(chap.label, chap);
    }

    const orderedIds = topLevelToc?.childElementIds;

    const chapters: IChapter[] = [];

    const maxChapterCount = getMaxChapterCount(this.options);
    // Without a CTOC, return the earliest chapters even if CHAP frames arrive out of order.
    const source =
      orderedIds ??
      [...chapterById.keys()].sort(
        (left, right) => (chapterById.get(left)?.info.startTime ?? 0) - (chapterById.get(right)?.info.startTime ?? 0)
      );

    for (const id of source) {
      const chap = chapterById.get(id);
      if (!chap) {
        continue;
      }

      const frames = chap.frames;
      // TIT2 is recommended, not required; keep untitled chapters navigable.
      const title = (frames.get('TIT2') as IChapter['title'] | undefined) ?? '';

      // A text which cannot be decoded has no string value
      const subtitle = frames.get('TIT3');

      if (chapters.length >= maxChapterCount) {
        this.metadata.addWarning(`Chapter count exceeds the ${maxChapterCount} chapter limit`);
        break;
      }
      chapters.push({
        id,
        title,
        subtitles: typeof subtitle === 'string' && subtitle !== '' ? this.splitSubtitles(subtitle) : undefined,
        comments: chap.comments,
        url: frames.get('WXXX') as IChapter['url'],
        start: chap.info.startTime / 1000,
        end: chap.info.endTime / 1000,
        image: frames.get('APIC') as IChapter['image']
      });
    }

    return chapters.length ? chapters : undefined;
  }

  /** Split the subtitles of a chapter, which are separated by NUL characters, within the entry limits */
  private splitSubtitles(text: string): string[] {
    // The text itself is counted as one entry already
    const available = getMaxTotalEntries(this.options) - this.entryCount + 1;
    const limit = Math.min(getMaxMetadataEntries(this.options), available);
    const validateCount = (count: number) => {
      if (count > limit) {
        throw new Id3v2LimitError('Chapter subtitle count exceeds entry limit');
      }
    };
    const subtitles = splitText(text, '\0', 'TIT3', validateCount, { keepEmpty: true });
    this.entryCount += subtitles.length - 1;
    return subtitles;
  }
}

/** Whether the body of a frame is to be decoded. Checked for each frame: allocate nothing. */
function hasFormatFlags({ flags }: IFrameHeader): boolean {
  const format = flags?.format;
  return (
    format !== undefined &&
    (format.grouping_identity ||
      format.compression ||
      format.encryption ||
      format.unsynchronisation ||
      format.data_length_indicator)
  );
}

function makeUnexpectedMajorVersionError(majorVer: number): never {
  throw new Id3v2ContentError(`Unexpected majorVer: ${majorVer}`);
}
