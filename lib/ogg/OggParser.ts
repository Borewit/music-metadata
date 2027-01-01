import { EndOfStreamError, type ITokenizer, isRandomAccessTokenizer } from 'strtok3';
import * as Token from 'token-types';

import { getMaxMemoryAllocation, getMaxMetadataEntries, readToken } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { type INativeMetadataCollector, MetadataCollector } from '../common/MetadataCollector.js';
import { createAudioTrackInfo, normalizeBitrate } from '../common/TrackInfo.js';
import { findLast } from '../common/Util.js';
import { FieldDecodingError, makeUnexpectedFileContentError, UnexpectedFileContentError } from '../ParseError.js';
import { type Codec, type IOptions, TrackType } from '../type.js';
import { OggStreamMetadata } from './OggStreamMetadata.js';

import type * as Ogg from './OggToken.js';
import { type IPageConsumer, type IPageHeader, PageHeader, SegmentTable } from './OggToken.js';
import { OpusStream } from './opus/OpusStream.js';
import { SpeexStream } from './speex/SpeexStream.js';
import { TheoraStream } from './theora/TheoraStream.js';
import { mapVorbisChapters } from './vorbis/VorbisChapters.js';
import { VorbisStream } from './vorbis/VorbisStream.js';

export class OggContentError extends makeUnexpectedFileContentError('Ogg') {}

const maxPageSize = PageHeader.len + 255 + 255 * 255;

class OggStream {
  public readonly metadata: OggStreamMetadata;
  public readonly streamSerial: number;
  public lastPageHeader?: IPageHeader;
  public payloadBytes = 0;
  /** Bytes of the pages of this stream, including their headers and lacing tables */
  public pageBytes = 0;
  /** Bytes of the pages up to the first audio page */
  private headerBytes = 0;
  /** False when pages of this stream were skipped, of which the size is not known */
  public sizeKnown = true;
  public closed = false;
  private readonly options: IOptions;
  public pageConsumer?: IPageConsumer;
  private isSkeleton = false;

  constructor(metadata: INativeMetadataCollector, streamSerial: number, options: IOptions) {
    this.metadata = new OggStreamMetadata(metadata);
    this.streamSerial = streamSerial;
    this.options = options;
  }

  /** Bytes of the audio pages */
  public get audioBytes(): number {
    return this.pageBytes - this.headerBytes;
  }

  public async parsePage(tokenizer: ITokenizer, header: IPageHeader, segmentTable?: Ogg.ISegmentTable) {
    if (segmentTable) {
      if ((await tokenizer.ignore(header.page_segments)) !== header.page_segments) {
        throw new EndOfStreamError();
      }
    } else {
      segmentTable = await tokenizer.readToken<Ogg.ISegmentTable>(new SegmentTable(header));
    }
    if (
      !header.headerType.firstPage &&
      this.pageConsumer instanceof OpusStream &&
      this.pageConsumer.isMetadataComplete
    ) {
      // Audio payload is not needed for Opus timing. Ignore works for files,
      // buffers and streams; read the final byte to detect a truncated payload
      // even when a seekable tokenizer's advertised size is stale.
      if (
        tokenizer.fileInfo.size !== undefined &&
        segmentTable.totalPageSize > tokenizer.fileInfo.size - tokenizer.position
      ) {
        throw new EndOfStreamError();
      }
      if (segmentTable.totalPageSize > 0) {
        if ((await tokenizer.ignore(segmentTable.totalPageSize - 1)) !== segmentTable.totalPageSize - 1) {
          throw new EndOfStreamError();
        }
        await tokenizer.readNumber(Token.UINT8);
      }
      this.payloadBytes += segmentTable.totalPageSize;
      this.pageBytes += PageHeader.len + header.page_segments + segmentTable.totalPageSize;
      this.lastPageHeader = header;
      this.closed ||= header.headerType.lastPage;
      return;
    }
    const pageData = await readToken(tokenizer, new Token.Uint8ArrayType(segmentTable.totalPageSize), this.options);
    this.payloadBytes += pageData.length;
    this.pageBytes += PageHeader.len + header.page_segments + pageData.length;
    if (header.absoluteGranulePosition === 0) {
      // Header packets have granule position 0
      this.headerBytes = this.pageBytes;
    }
    this.lastPageHeader = header;

    if (header.headerType.firstPage) {
      this.metadata.setFormat('container', 'Ogg');
      const idData = pageData.subarray(0, 7); // Copy this portion
      const asciiId = Array.from(idData)
        .filter(b => b >= 32 && b <= 126) // Keep only printable ASCII
        .map(b => String.fromCharCode(b))
        .join('');
      switch (asciiId) {
        case 'vorbis': // Ogg/Vorbis
          this.pageConsumer = new VorbisStream(this.metadata, this.options);
          break;
        case 'OpusHea': // Ogg/Opus
          this.pageConsumer = new OpusStream(this.metadata, this.options);
          break;
        case 'Speex  ': // Ogg/Speex
          this.pageConsumer = new SpeexStream(this.metadata, this.options, tokenizer);
          break;
        case 'fishead': // Ogg Skeleton describes other streams; it is not a media codec.
          this.isSkeleton = true;
          break;
        case 'theora': // Ogg/Theora
          this.pageConsumer = new TheoraStream(this.metadata, this.options, tokenizer);
          break;
        case 'FLAC': {
          const { FlacStream } = await import('./flac/FlacStream.js');
          this.pageConsumer = new FlacStream(this.metadata, this.options, tokenizer);
          break;
        }
        default:
          throw new OggContentError(`Ogg codec not recognized (id=${asciiId}`);
      }
    }

    if (header.headerType.lastPage) {
      this.closed = true;
    }

    if (this.isSkeleton) {
      return;
    }

    if (this.pageConsumer) {
      await this.pageConsumer.parsePage(header, pageData, segmentTable.lacingValues);
    } else {
      throw new UnexpectedFileContentError('Ogg', 'pageConsumer should be initialized');
    }
  }
}

interface ILinkAudio {
  duration: number;
  numberOfSamples?: number;
  sampleRate?: number;
  codec?: Codec;
  /** Bytes the bitrate is calculated from */
  bytes: number;
  /** Bytes the bitrate of the track is calculated from */
  trackBytes: number;
}

/**
 * Codecs whose duration follows from the granule position of the final page alone,
 * and for which that page may be looked up at the end of the file.
 * Speex extends the Vorbis consumer, but is not covered.
 */
function supportsTailLookup(consumer: IPageConsumer | undefined): boolean {
  return (
    consumer instanceof TheoraStream ||
    ((consumer instanceof OpusStream || consumer?.constructor === VorbisStream) && consumer.isMetadataComplete === true)
  );
}

/**
 * Parser for Ogg logical bitstream framing
 */
export class OggParser extends BasicParser {
  private streams = new Map<number, OggStream>();
  /** Whether the last page of the file was looked up, so no other link follows */
  private lastPageFound = false;

  public async parse(): Promise<void> {
    await this.parseLink();
    // The chapters are those of the first link
    mapVorbisChapters(this.metadata, this.options);
    for (const { pageConsumer } of this.streams.values()) {
      if (this.metadata.format.chapters) {
        break;
      }
      pageConsumer?.mapCueSheet?.();
    }
    await this.parseFollowingLinks();
  }

  /**
   * Parse the links which follow the first one in a chained file, for the duration and the bitrate.
   * The tags and the other format properties are those of the first link.
   * Ref: https://xiph.org/ogg/doc/oggstream.html
   */
  private async parseFollowingLinks(): Promise<void> {
    if (!(await this.atNextLink())) {
      return;
    }
    if (!this.options.duration) {
      this.metadata.addWarning('Chained Ogg file: without the duration option, only the first part is read');
      return;
    }
    const [track] = this.metadata.format.trackInfo;
    const first = this.getLinkAudio();
    if (this.metadata.format.trackInfo.length !== 1 || !first) {
      this.metadata.addWarning('Chained Ogg file: only the first part is read');
      return;
    }
    const total = { ...first };
    do {
      // With the limits of the caller, without its observer: the tags of this link are not reported
      const options: IOptions = { ...this.options, skipCovers: true, observer: undefined };
      const parser = new OggParser(new MetadataCollector(options), this.tokenizer, options);
      let link: ILinkAudio | undefined;
      try {
        await parser.parseLink();
        link = parser.getLinkAudio();
      } catch (error) {
        if (!(error instanceof UnexpectedFileContentError || error instanceof FieldDecodingError)) {
          throw error;
        }
      }
      for (const { message } of parser.metadata.quality.warnings) {
        this.metadata.addWarning(message);
      }
      if (!link) {
        this.metadata.addWarning('Chained Ogg file: the duration is incomplete, as a part could not be read');
        break;
      }
      total.duration += link.duration;
      total.bytes += link.bytes;
      total.trackBytes += link.trackBytes;
      total.numberOfSamples =
        link.codec === first.codec &&
        // Opus counts its samples at 48 kHz, whatever its sample rate
        (link.codec === 'opus' || link.sampleRate === first.sampleRate) &&
        link.numberOfSamples !== undefined &&
        total.numberOfSamples !== undefined
          ? total.numberOfSamples + link.numberOfSamples
          : undefined;
    } while (await this.atNextLink());

    const bitrate = normalizeBitrate((total.bytes * 8) / total.duration);
    this.metadata.setFormat('numberOfSamples', total.numberOfSamples);
    this.metadata.setFormat('duration', total.duration);
    this.metadata.setFormat('bitrate', bitrate);
    track.duration = total.duration;
    track.bitrate = normalizeBitrate((total.trackBytes * 8) / total.duration);
    if (track.audio) {
      track.audio.numberOfSamples = total.numberOfSamples;
    }
  }

  /** Whether another link follows the one which was parsed until its end */
  private async atNextLink(): Promise<boolean> {
    const { size } = this.tokenizer.fileInfo;
    if (
      this.lastPageFound ||
      ![...this.streams.values()].every(stream => stream.closed) ||
      // Do not wait for more of a live stream, unless the duration is asked for
      (size === undefined ? !this.options.duration : size - this.tokenizer.position < PageHeader.len)
    ) {
      return false;
    }
    try {
      const header = await this.tokenizer.peekToken(PageHeader);
      return header.capturePattern === 'OggS' && header.headerType.firstPage;
    } catch (error) {
      if (error instanceof EndOfStreamError) {
        return false;
      }
      throw error;
    }
  }

  /** Timing and size of the audio, if the link holds a single audio stream and nothing else */
  private getLinkAudio(): ILinkAudio | undefined {
    const [stream, ...others] = this.streams.values();
    const { duration, numberOfSamples, sampleRate, audioCodec, hasAudio } = stream?.metadata.format ?? {};
    const codec = audioCodec?.name;
    if (others.length > 0 || !hasAudio || duration === undefined) {
      return undefined;
    }
    const bytes = stream.audioBytes;
    // As for a single link, the bitrate of an Opus track includes the header pages
    return {
      duration,
      numberOfSamples,
      sampleRate,
      codec,
      bytes,
      trackBytes: codec === 'opus' ? stream.pageBytes : bytes
    };
  }

  /**
   * Parse the pages of one link: a physical bitstream, with one or more logical streams
   */
  private async parseLink(): Promise<void> {
    this.streams = new Map<number, OggStream>();
    const maxLogicalStreams = getMaxMetadataEntries(this.options);
    let endOfStream = false;
    let stoppedEarly = false;
    let tailLookupAttempted = false;
    let trackKindsSet = false;
    // The final page of each logical stream which was looked up at the end of the file
    let tail: Map<OggStream, IPageHeader> | undefined;
    // Coalesce the fixed header and its lacing table into one I/O operation.
    // A peek retains any following payload bytes for sequential tokenizers.
    const headerBuffer =
      getMaxMemoryAllocation(this.options) >= PageHeader.len + 255 ? new Uint8Array(PageHeader.len + 255) : undefined;

    try {
      do {
        const { header, segmentTable } = await this.readPageHeader(headerBuffer);

        let stream = this.streams.get(header.streamSerialNumber);
        if (!stream) {
          if (this.streams.size >= maxLogicalStreams) {
            throw new OggContentError('Logical stream count exceeds entry limit');
          }
          stream = new OggStream(this.metadata, header.streamSerialNumber, this.options);
          this.streams.set(header.streamSerialNumber, stream);
        }
        if (!header.headerType.firstPage && !trackKindsSet) {
          // All logical streams of this link have begun: tell an observer which kinds there are
          trackKindsSet = true;
          this.setTrackKinds();
        }
        const metadataWasComplete = stream.pageConsumer?.isMetadataComplete;
        await stream.parsePage(this.tokenizer, header, segmentTable);

        const open = [...this.streams.values()].filter(item => !item.closed);
        const video = open.some(item => item.pageConsumer instanceof TheoraStream);
        if (
          !tailLookupAttempted &&
          // With the duration option the pages are read, as their sizes give the bitrate of each stream.
          // That is not needed for a single audio stream: once every other stream ended, the remaining pages are its own.
          // Without that option, the final pages give the duration of a video and of the streams which go with it.
          (this.options.duration ? open.length === 1 && !video : video) &&
          // All logical streams of this link have begun
          !header.headerType.firstPage &&
          open.includes(stream) &&
          open.every(item => supportsTailLookup(item.pageConsumer)) &&
          // The setup header of Vorbis follows its comments, and does not count for the bitrate
          (video || stream.pageConsumer?.constructor !== VorbisStream || header.absoluteGranulePosition > 0)
        ) {
          tailLookupAttempted = true;
          tail = await this.peekTail(open);
          if (tail) {
            for (const item of open) {
              item.closed = true;
              item.sizeKnown = !video;
            }
            if (!video) {
              stream.pageBytes += (this.tokenizer.fileInfo.size as number) - this.tokenizer.position;
            }
            this.lastPageFound = true;
            stoppedEarly = true;
            break;
          }
        }

        if (
          header.pageSequenceNo > 12 &&
          !(stream.pageConsumer instanceof OpusStream && metadataWasComplete === false) &&
          // A comment (including its cover art) may span more than 13 pages.
          [...this.streams.values()].every(stream => stream.pageConsumer?.isMetadataComplete !== false) &&
          // Without a validated tail, duration requires reaching the last page.
          !(this.options.duration && [...this.streams.values()].some(stream => stream.pageConsumer?.durationOnLastPage))
        ) {
          stoppedEarly = true;
          break;
        }
      } while (![...this.streams.values()].every(item => item.closed));
    } catch (err) {
      if (err instanceof EndOfStreamError) {
        endOfStream = true;
      } else if (err instanceof OggContentError) {
        this.metadata.addWarning(`Corrupt Ogg content at ${this.tokenizer.position}`);
      } else {
        throw err;
      }
    }
    for (const stream of this.streams.values()) {
      if (!stream.closed) {
        if (!stoppedEarly) {
          this.metadata.addWarning(
            `End-of-stream reached before reaching last page in Ogg stream serial=${stream.streamSerial}`
          );
        }
        await stream.pageConsumer?.flush();
      }
      // Another stream which ended earlier has its own last page
      const tailHeader = tail?.get(stream);
      if (stream.pageConsumer instanceof OpusStream) {
        stream.pageConsumer.calculateDuration(endOfStream, tailHeader ?? stream.lastPageHeader);
      } else if (
        (stream.pageConsumer instanceof VorbisStream || stream.pageConsumer instanceof TheoraStream) &&
        tailHeader
      ) {
        stream.pageConsumer.calculateDuration(endOfStream, tailHeader);
      } else {
        stream.pageConsumer?.calculateDuration(endOfStream);
      }
      const { duration } = stream.metadata.format;
      if (
        this.options.duration &&
        duration &&
        duration > 0 &&
        stream.sizeKnown &&
        (stream.pageConsumer?.constructor === VorbisStream ||
          stream.pageConsumer instanceof SpeexStream ||
          stream.metadata.format.audioCodec?.name === 'flac')
      ) {
        // The identification header only holds a nominal bitrate, which Speex may leave out, and that of FLAC none
        stream.metadata.setFormat('bitrate', (stream.audioBytes * 8) / duration);
      }
      const format = stream.metadata.format;
      if (format.hasAudio) {
        const track = createAudioTrackInfo(format);
        track.id = stream.streamSerial;
        if (stream.pageConsumer instanceof OpusStream && duration !== undefined) {
          let bitrate: number | undefined;
          if (duration > 0 && (stream.closed || endOfStream) && stream.sizeKnown) {
            // Only the track rate includes the header pages.
            track.bitrate = (stream.pageBytes * 8) / duration;
            if (stream.pageConsumer.isMetadataComplete) {
              bitrate = (stream.audioBytes * 8) / duration;
            }
          }
          // A stream that sets the summary duration must also replace the previous stream's bitrate.
          stream.metadata.setFormat('bitrate', bitrate);
        }
        if (format.audioCodec?.name === 'opus' && track.audio) {
          track.audio.outputSamplingFrequency = 48000;
        }
        this.metadata.addStreamInfo(track);
      } else if (format.hasVideo) {
        const track = format.trackInfo[0] ?? {
          type: TrackType.video,
          ...(format.videoCodec ? { codec: format.videoCodec } : {})
        };
        track.id = stream.streamSerial;
        if (track.duration && track.duration > 0 && (stream.closed || endOfStream) && stream.sizeKnown) {
          track.bitrate = (stream.payloadBytes * 8) / track.duration;
        }
        this.metadata.addStreamInfo(track);
      }
    }
    this.setTrackKinds();
  }

  /** Absence can only be determined after discovering the logical streams. */
  private setTrackKinds(): void {
    for (const flag of ['hasAudio', 'hasVideo'] as const) {
      const present = [...this.streams.values()].some(stream => stream.metadata.format[flag] === true);
      if (this.metadata.format[flag] !== present) {
        this.metadata.setFormat(flag, present);
      }
    }
  }

  private async readPageHeader(
    buffer?: Uint8Array
  ): Promise<{ header: IPageHeader; segmentTable?: Ogg.ISegmentTable }> {
    if (!isRandomAccessTokenizer(this.tokenizer)) {
      buffer = undefined;
    }
    const bytesRead = buffer ? await this.tokenizer.peekBuffer(buffer, { mayBeLess: true }) : 0;
    if (buffer && bytesRead < PageHeader.len) {
      throw new EndOfStreamError();
    }
    const header = buffer ? PageHeader.get(buffer, 0) : await this.tokenizer.readToken(PageHeader);
    if (buffer) {
      if ((await this.tokenizer.ignore(PageHeader.len)) !== PageHeader.len) {
        throw new EndOfStreamError();
      }
    }
    if (header.capturePattern !== 'OggS') {
      throw new OggContentError('Invalid Ogg capture pattern');
    }
    if (!buffer) {
      return { header };
    }
    const table = new SegmentTable(header);
    if (bytesRead < PageHeader.len + table.len) {
      // Let the stream's regular table read report truncation, preserving the
      // logical stream and its diagnostics even when its first page is short.
      return { header };
    }
    return { header, segmentTable: table.get(buffer, PageHeader.len) };
  }

  /**
   * Look up the final page of each of the given streams at the end of the file, without reading the pages in between.
   * Peek without committing the cursor, so an invalid tail can fall back to page scanning.
   */
  private async peekTail(open: OggStream[]): Promise<Map<OggStream, IPageHeader> | undefined> {
    const fileSize = this.tokenizer.fileInfo.size;
    // Include any enclosing page header, not just a forged header in its payload.
    // If that does not fit the allocation limit, scan pages sequentially instead.
    const scanSize = maxPageSize;
    if (
      fileSize === undefined ||
      fileSize - this.tokenizer.position <= scanSize ||
      scanSize > getMaxMemoryAllocation(this.options) ||
      !isRandomAccessTokenizer(this.tokenizer)
    ) {
      return;
    }
    const buffer = new Uint8Array(scanSize);
    try {
      if ((await this.tokenizer.peekBuffer(buffer, { position: fileSize - scanSize, mayBeLess: true })) !== scanSize) {
        return;
      }
    } catch (error) {
      if (error instanceof EndOfStreamError) {
        return;
      }
      throw error;
    }
    // Scan forwards: a real page must win over a forged page inside its payload.
    for (
      let start = buffer.indexOf(0x4f);
      start >= 0 && start <= buffer.length - PageHeader.len;
      start = buffer.indexOf(0x4f, start + 1)
    ) {
      // Follow the pages from here: they have to end where the file ends
      const pages: IPageHeader[] = [];
      let offset = start;
      while (
        offset <= buffer.length - PageHeader.len &&
        buffer[offset] === 0x4f &&
        buffer[offset + 1] === 0x67 &&
        buffer[offset + 2] === 0x67 &&
        buffer[offset + 3] === 0x53
      ) {
        const header = PageHeader.get(buffer, offset);
        pages.push(header);
        const payloadOffset = offset + PageHeader.len + header.page_segments;
        offset = payloadOffset;
        for (
          let index = payloadOffset - header.page_segments;
          index < Math.min(payloadOffset, buffer.length);
          ++index
        ) {
          offset += buffer[index];
        }
      }
      if (offset !== buffer.length) {
        continue;
      }
      // Do not accept a page which is embedded later in the payload of one of these pages.
      const tail = new Map<OggStream, IPageHeader>();
      for (const stream of open) {
        const current = stream.lastPageHeader as IPageHeader;
        const header = findLast(pages, page => page.streamSerialNumber === stream.streamSerial);
        if (
          !header ||
          header.version !== 0 ||
          !header.headerType.lastPage ||
          header.headerType.firstPage ||
          header.pageSequenceNo <= current.pageSequenceNo ||
          !Number.isSafeInteger(header.absoluteGranulePosition) ||
          header.absoluteGranulePosition < Math.max(0, current.absoluteGranulePosition)
        ) {
          return;
        }
        tail.set(stream, header);
      }
      // The file ends with a page of one of these streams, so no other link follows
      return open.some(stream => stream.streamSerial === pages[pages.length - 1].streamSerialNumber) ? tail : undefined;
    }
  }
}
