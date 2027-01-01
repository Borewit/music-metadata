import { EndOfStreamError, isRandomAccessTokenizer } from 'strtok3';

import { readProgramConfigChannels } from '../common/AacProgramConfig.js';
import * as common from '../common/Util.js';
import { AbstractID3v1Parser } from '../id3v1/AbstractID3v1Parser.js';
import { hasID3v1Header, id3v1TagLength, isID3v1Header } from '../id3v1/ID3v1Header.js';
import { AdtsFrameHeader } from './AdtsFrameHeader.js';
import { MpegContentError, MpegFrameHeader } from './MpegFrameHeader.js';
import { MpegFrameReader } from './MpegFrameReader.js';
import { InfoTagHeaderTag, type IXingInfoTag, LameEncoderVersion, readXingHeader } from './XingTag.js';

export { MpegContentError } from './MpegFrameHeader.js';

/** Lookahead of a random-access source while counting frames */
const countBufferSize = 65536;

/** At most 49 bytes through byte_alignment(), one comment length byte and 255 comment bytes. */
const maxAdtsPceBytes = 305;

function readAdtsPceChannels(payload: Uint8Array, profileAndRate: number): number | undefined {
  const firstElement = payload[0] >>> 5;
  if (firstElement !== 0x5) {
    return undefined;
  }
  return readProgramConfigChannels(payload, 3, profileAndRate >>> 6, (profileAndRate >>> 2) & 0xf).channels;
}

/** Samples, spread over the audio, to estimate the duration of a variable bitrate stream from */
const vbrSampleCount = 16;
const vbrSampleSize = 16384;
/** Consecutive frames which tell a frame header from audio data which looks like one */
const minFramesInSample = 3;

/** Quality of variable bitrate, from 0 (best) to 10: what is known as V0, V2 */
function getVbrQuality(vbrScale: number): number {
  return Math.floor((100 - vbrScale) / 10);
}

function getVbrCodecProfile(vbrScale: number): string {
  return `V${getVbrQuality(vbrScale)}`;
}

export class MpegParser extends AbstractID3v1Parser {
  private frameCount = 0;
  /** Offset after the last frame counted */
  private frameEnd = 0;
  /** Header of the frame before the last frame counted */
  private priorFrameHeader?: MpegFrameHeader;
  private syncFrameCount = -1;
  private totalDataLength = 0;

  private audioFrameHeader?: MpegFrameHeader;
  private firstBitrate?: number;
  private constantBitrate = true;
  /** As `firstBitrate` and `constantBitrate`, but also of the frames before a re-sync */
  private leadingBitrate?: number;
  private constantLeadingBitrate = true;
  /** Value of `constantBitrate` before the last frame counted */
  private priorConstantBitrate = true;
  /** Bytes of the MPEG frames counted */
  private frameBytes = 0;
  /** The duration is that of the frames counted, up to the end of the stream */
  private durationOfFrames = false;
  private offset = 0;
  private frameSize = 0;
  private audioEnd?: number;

  private calculateEofDuration = false;
  private adts = false;
  /** The last frame is ADTS: the frames in a lookahead are counted as such */
  private countAdts = false;
  /** The profile which is set by an ADTS frame */
  private adtsProfile?: string;
  private countBuffer?: Uint8Array;
  private sampleBuffer?: Uint8Array;
  /** Size of the audio of which the duration is estimated from samples */
  private sampledSize?: number;
  /** Size of the audio of which a Xing header gives the duration; a partial file holds less */
  private xingSize?: number;
  /** Duration of all frames a Xing header counts, with the samples the encoder added */
  private xingDuration?: number;
  private countRetry = 0;
  /** A variable bitrate is to be answered with an estimate; it is tried once */
  private estimateVbr = false;
  private samplesPerFrame: number | null = null;

  private frameHeaderBuffer = new Uint8Array(MpegFrameHeader.len);
  private frameHeaderTail = this.frameHeaderBuffer.subarray(1);
  private adtsHeaderBuffer = new Uint8Array(3);
  private sideInfoBuffer = new Uint8Array(32); // Maximum side information size (MPEG-1 stereo).

  /**
   * Number of bytes already parsed since beginning of stream / file
   */
  private mpegOffset: number | null = null;

  private frameReader = new MpegFrameReader(this.tokenizer);

  /**
   * Parse the audio payload.
   */
  public async parseAudioData(): Promise<void> {
    this.metadata.setFormat('lossless', false);
    this.metadata.setAudioOnly();
    if (this.options.duration && isRandomAccessTokenizer(this.tokenizer)) {
      const hasTrailer = this.options.hasID3v1 ?? (await hasID3v1Header(this.tokenizer));
      this.audioEnd = this.tokenizer.fileInfo.size - (hasTrailer ? id3v1TagLength : 0);
      this.estimateVbr = !!(this.options.estimateDuration || this.options.estimateVbrDuration);
    }

    try {
      let quit = false;
      while (!quit) {
        await this.sync();
        quit = await this.parseFrameHeader();
        if (!quit && this.calculateEofDuration && this.frameCount >= 4) {
          if (this.vbrEstimateDue()) {
            quit = await this.estimateVbrDuration();
          } else if (this.countRetry > 0) {
            --this.countRetry;
          } else if (!(await this.countFrames())) {
            // Junk follows this frame: do not pay for a lookahead after every frame
            this.countRetry = 4;
          }
        }
      }
    } catch (err) {
      if (err instanceof EndOfStreamError) {
        // The stream ended before the fourth frame: all its frames are counted
        if (this.frameCount > 0 && this.frameCount < 4 && !(await this.endsInFile(this.frameEnd))) {
          // A size which exceeds the physical file let the last frame pass as complete
          --this.frameCount;
          this.frameBytes -= this.audioFrameHeader?.frameSize ?? 0;
          this.constantBitrate = this.priorConstantBitrate;
          this.audioFrameHeader = this.priorFrameHeader;
          if (this.priorFrameHeader) {
            this.applyMpegFormat(this.priorFrameHeader);
          }
        }
        const header = this.audioFrameHeader;
        const shortStream =
          this.frameCount > 0 && this.frameCount < 4 && header !== undefined && !this.metadata.format.duration;
        if (shortStream) {
          this.samplesPerFrame = header.samplesPerFrame;
          // The count is exact: no estimate from the file size in finalize
          this.calculateEofDuration = true;
        }
        if (this.calculateEofDuration) {
          if (!this.adts && !this.constantBitrate && !this.metadata.format.codecProfile?.startsWith('V')) {
            this.metadata.setFormat('codecProfile', 'VBR');
            this.metadata.setAudioCodec({ bitrateMode: 'VBR' });
          }
          if (this.samplesPerFrame !== null) {
            const numberOfSamples = this.frameCount * this.samplesPerFrame;
            this.metadata.setFormat('numberOfSamples', numberOfSamples);
            if (this.metadata.format.sampleRate) {
              const duration = numberOfSamples / this.metadata.format.sampleRate;
              this.metadata.setFormat('duration', duration);
              this.durationOfFrames = true;
            }
          }
        }
      } else {
        throw err;
      }
    }
    if (this.metadata.format.codec === undefined) {
      this.metadata.setFormat('hasAudio', false);
      this.metadata.addWarning('No MPEG audio frame found');
    }
  }

  /**
   * Called after file has been fully parsed, this allows, if present, to exclude the ID3v1.1 header length
   */
  protected finalize() {
    const format = this.metadata.format;
    if (
      this.adtsProfile !== undefined &&
      format.codecProfile === this.adtsProfile &&
      format.codec?.startsWith('MPEG ') &&
      this.audioFrameHeader
    ) {
      // A false ADTS sync, such as in junk before the audio, left its profile: it is not that of the MPEG audio,
      // of which at least one frame is complete
      this.metadata.setFormat('codecProfile', undefined);
    }
    const hasID3v1 = !!this.metadata.native.ID3v1;
    if (this.durationOfFrames && format.duration && !this.adts && !this.constantBitrate) {
      // All frames are counted: the bitrate which is set is that of the last one
      this.metadata.setFormat('bitrate', (this.frameBytes * 8) / format.duration);
    } else if (this.xingSize && this.xingDuration && format.audioCodec?.bitrateMode === 'VBR') {
      this.metadata.setFormat('bitrate', (this.xingSize * 8) / this.xingDuration);
    } else if (this.mpegOffset !== null && this.tokenizer.fileInfo.size) {
      const fileEnd = this.tokenizer.fileInfo.size - (hasID3v1 ? id3v1TagLength : 0);
      const mpegEnd = this.leaveOutApeTag(this.mpegOffset, fileEnd);
      const mpegSize = this.sampledSize ?? mpegEnd - this.mpegOffset;
      if (format.duration) {
        if (format.audioCodec?.bitrateMode === 'VBR') {
          this.metadata.setFormat('bitrate', (mpegSize * 8) / format.duration);
        }
      }
      // A Xing, Info or VBRI header gives the number of frames, without the frame which holds that header
      if (format.codecProfile === 'CBR' && !this.calculateEofDuration && !format.duration) {
        if (this.samplesPerFrame !== null && format.bitrate && format.sampleRate) {
          // CBR frames can alternate between padded and unpadded sizes.
          const frameCount = Math.round((mpegSize * 8 * format.sampleRate) / (format.bitrate * this.samplesPerFrame));
          const numberOfSamples = frameCount * this.samplesPerFrame;
          this.metadata.setFormat('numberOfSamples', numberOfSamples);
          this.metadata.setFormat('duration', numberOfSamples / format.sampleRate);
        }
      }
    }
  }

  /**
   * Count the frames which are completely within a lookahead, without waiting on the source for each of them.
   * Anything else, like junk between frames or the tail of the file, is left to the frame by frame parsing.
   * @return Whether a frame was counted
   */
  private async countFrames(): Promise<boolean> {
    this.countBuffer ??= new Uint8Array(
      isRandomAccessTokenizer(this.tokenizer) ? countBufferSize : this.frameReader.buffer.length
    );
    const buffer = this.countBuffer;
    let counted = false;
    while (true) {
      const peeked = await this.tokenizer.peekBuffer(buffer, { mayBeLess: true });
      let length = peeked;
      if (peeked < buffer.length) {
        this.findTrailer(buffer, peeked);
      } else {
        // An ID3v1 tag may start here if the source ends with this lookahead: leave it to the next one
        length -= id3v1TagLength;
      }
      if (this.audioEnd !== undefined) {
        length = Math.min(length, this.audioEnd - this.tokenizer.position);
      }
      if (this.countAdts) {
        const counts = await this.countAdtsFrames(buffer, length);
        counted ||= counts;
        if (!counts) {
          return counted;
        }
        continue;
      }
      let batch = this.walkFrames(buffer, length);
      if (!batch.header) {
        return counted;
      }
      const consumed = await this.tokenizer.ignore(batch.offset);
      const short = consumed !== batch.offset;
      if (short) {
        // Keep only the frames the source has given out completely
        batch = this.walkFrames(buffer, consumed);
      }
      if (batch.header) {
        counted = true;
        this.frameCount += batch.frames;
        this.frameBytes += batch.offset;
        this.constantBitrate = batch.constantBitrate;
        this.frameSize = batch.header.frameSize;
        this.audioFrameHeader = batch.header;
        this.applyMpegFormat(batch.header);
        if (!this.constantBitrate && this.metadata.format.codecProfile === 'CBR') {
          this.metadata.setFormat('codecProfile', 'VBR');
          this.metadata.setAudioCodec({ bitrateMode: 'VBR' });
        }
      }
      if (short) {
        throw new EndOfStreamError();
      }
      if (this.vbrEstimateDue()) {
        return counted;
      }
    }
  }

  private vbrEstimateDue(): boolean {
    return this.estimateVbr && !this.constantBitrate && !this.countAdts;
  }

  /**
   * Estimate the duration from samples spread evenly over the audio: the bitrate of the leading frames says little
   * about the remainder, as many tracks start quietly.
   * @return Whether the duration is set; if not, all frames are to be counted
   */
  private async estimateVbrDuration(): Promise<boolean> {
    this.estimateVbr = false;
    const header = this.audioFrameHeader;
    const end = this.sampleEnd();
    if (!header || this.mpegOffset === null || end === undefined) {
      return false;
    }
    const audioSize = end - this.mpegOffset;
    if (audioSize <= vbrSampleCount * vbrSampleSize) {
      return false; // Counting all frames reads no more than the samples
    }
    let framesPerByte = 0;
    for (let i = 0; i < vbrSampleCount; ++i) {
      const sample = await this.sampleFrames((i + 0.5) / vbrSampleCount, header);
      if (!sample) {
        return false; // Not only audio
      }
      framesPerByte += sample.frames / sample.offset / vbrSampleCount;
    }
    this.sampledSize = audioSize;
    const numberOfSamples = Math.round(audioSize * framesPerByte) * header.samplesPerFrame;
    if (!this.metadata.format.codecProfile?.startsWith('V')) {
      this.metadata.setFormat('codecProfile', 'VBR');
      this.metadata.setAudioCodec({ bitrateMode: 'VBR' });
    }
    this.metadata.setFormat('numberOfSamples', numberOfSamples);
    this.metadata.setFormat('duration', numberOfSamples / header.samplingRate);
    return true;
  }

  /** End of the audio to take samples from */
  private sampleEnd(): number | undefined {
    // Without the duration option, the end of the audio is not looked up
    const end = this.audioEnd ?? this.tokenizer.fileInfo.size;
    if (this.mpegOffset === null || end === undefined) {
      return undefined;
    }
    return this.leaveOutApeTag(this.mpegOffset, end);
  }

  /** Read a run of frames of the same kind as `like`, from a fraction of the audio onwards. */
  private async sampleFrames(fraction: number, like: MpegFrameHeader) {
    const end = this.sampleEnd();
    if (this.mpegOffset === null || end === undefined || !isRandomAccessTokenizer(this.tokenizer)) {
      return undefined;
    }
    this.sampleBuffer ??= new Uint8Array(vbrSampleSize);
    const position = this.mpegOffset + Math.floor((end - this.mpegOffset) * fraction);
    const length = await this.tokenizer.peekBuffer(this.sampleBuffer, { position, mayBeLess: true });
    return this.findFrames(this.sampleBuffer.subarray(0, length), like);
  }

  /** Find the first run of frames of the same kind as `like`, in a buffer which starts anywhere in the audio. */
  private findFrames(buffer: Uint8Array, like: MpegFrameHeader) {
    for (let start = buffer.indexOf(0xff); start !== -1; start = buffer.indexOf(0xff, start + 1)) {
      const run = this.walkFrames(buffer.subarray(start), buffer.length - start);
      if (
        run.frames >= minFramesInSample &&
        run.header?.samplingRate === like.samplingRate &&
        run.header.samplesPerFrame === like.samplesPerFrame
      ) {
        return run;
      }
    }
    return undefined;
  }

  /**
   * Walk the consecutive frames which are completely within the first `length` bytes of the buffer.
   * With `compareCutOff`, the bitrate of a following frame of which only the header is within those bytes counts as well.
   */
  private walkFrames(buffer: Uint8Array, length: number, compareCutOff = false) {
    let offset = 0;
    let frames = 0;
    let constantBitrate = this.constantBitrate;
    let header: MpegFrameHeader | undefined;
    while (offset + MpegFrameHeader.len <= length && buffer[offset] === 0xff && (buffer[offset + 1] & 0xe0) === 0xe0) {
      let next: MpegFrameHeader;
      try {
        // Also rejects an ADTS header, which has no MPEG layer
        next = new MpegFrameHeader(buffer.subarray(offset, offset + MpegFrameHeader.len));
      } catch {
        break;
      }
      if (offset + next.frameSize > length) {
        constantBitrate &&= !compareCutOff || next.bitrate === this.firstBitrate;
        break;
      }
      header = next;
      offset += next.frameSize;
      ++frames;
      constantBitrate &&= next.bitrate === this.firstBitrate;
    }
    return { offset, frames, constantBitrate, header };
  }

  /**
   * Count the ADTS frames which are completely within the first `length` bytes of the lookahead.
   * @return Whether a frame was counted
   */
  private async countAdtsFrames(buffer: Uint8Array, length: number): Promise<boolean> {
    let batch = this.walkAdtsFrames(buffer, length);
    if (batch.frames === 0) {
      return false;
    }
    const consumed = await this.tokenizer.ignore(batch.offset);
    const short = consumed !== batch.offset;
    if (short) {
      // Keep only the frames the source has given out completely
      batch = this.walkAdtsFrames(buffer, consumed);
    }
    this.frameCount += batch.frames;
    this.totalDataLength += batch.offset;
    if (batch.channels !== undefined) {
      this.metadata.setFormat('numberOfChannels', batch.channels);
    }
    const sampleRate = this.metadata.format.sampleRate;
    if (batch.frames > 0 && sampleRate !== undefined && this.samplesPerFrame !== null) {
      const bytesPerFrame = this.totalDataLength / this.frameCount;
      this.metadata.setFormat('bitrate', 8 * bytesPerFrame * (sampleRate / this.samplesPerFrame) + 0.5);
    }
    if (short) {
      throw new EndOfStreamError();
    }
    return batch.frames > 0;
  }

  /**
   * Walk the consecutive ADTS frames which are completely within the first `length` bytes of the buffer.
   * A frame with another sampling rate, or an invalid length, is left to the frame by frame parsing.
   */
  private walkAdtsFrames(buffer: Uint8Array, length: number) {
    const sampleRate = this.metadata.format.sampleRate;
    const needsChannels = this.metadata.format.numberOfChannels === undefined;
    let offset = 0;
    let frames = 0;
    let channels: number | undefined;
    while (
      offset + 7 <= length &&
      buffer[offset] === 0xff &&
      (buffer[offset + 1] & 0xe0) === 0xe0 &&
      AdtsFrameHeader.matches(buffer, offset)
    ) {
      if ((AdtsFrameHeader.samplingRateAt(buffer, offset) ?? undefined) !== sampleRate) {
        break;
      }
      const frameLength = AdtsFrameHeader.frameLengthAt(buffer, offset);
      const headerLength = AdtsFrameHeader.headerLengthAt(buffer, offset);
      if (frameLength <= headerLength || offset + frameLength > length) {
        break;
      }
      if (
        needsChannels &&
        channels === undefined &&
        AdtsFrameHeader.channelConfigurationAt(buffer, offset) === 0 &&
        (buffer[offset + 6] & 3) === 0
      ) {
        const start = offset + headerLength;
        const end = Math.min(offset + frameLength, start + maxAdtsPceBytes);
        channels = readAdtsPceChannels(buffer.subarray(start, end), buffer[offset + 2]);
      }
      offset += frameLength;
      ++frames;
    }
    return { offset, frames, channels };
  }

  /** A lookahead which ends at the end of the source shows whether an ID3v1 tag follows the audio. */
  private findTrailer(buffer: Uint8Array, length: number): void {
    const end = this.tokenizer.position + length;
    if (
      length >= id3v1TagLength &&
      (this.tokenizer.fileInfo.size === undefined || this.tokenizer.fileInfo.size === end) &&
      isID3v1Header(buffer, length - id3v1TagLength)
    ) {
      this.audioEnd = end - id3v1TagLength;
    }
  }

  private async sync(): Promise<void> {
    let gotFirstSync = false;

    while (true) {
      let bo = 0;
      const cached = this.frameReader.syncBuffer();
      if (!cached) {
        await this.frameReader.refresh();
      }
      // Search only the returned prefix, never stale bytes after a short peek.
      const buffer = cached ?? this.frameReader.buffer.subarray(0, this.frameReader.length);
      const length = buffer.length;
      const shortPeek = !cached && length < this.frameReader.buffer.length;
      if (shortPeek) {
        this.findTrailer(buffer, length);
      }
      const audioEndReached = this.audioEnd !== undefined && this.tokenizer.position >= this.audioEnd;
      // Before the fourth frame, the frames in the tail are counted: they may be all frames of a short stream
      const fullMpegScan = this.frameCount < 4 || (this.calculateEofDuration && this.audioFrameHeader !== undefined);
      const id3v1Tail = isID3v1Header(buffer, 0);
      if (
        length < 2 ||
        audioEndReached ||
        (length <= 163 && this.audioFrameHeader !== undefined && (!fullMpegScan || id3v1Tail))
      ) {
        throw new EndOfStreamError();
      }
      while (true) {
        if (gotFirstSync && bo === length) {
          // Keep a possible sync byte at the end of a lookahead buffer.
          await this.tokenizer.ignore(bo - 1);
          gotFirstSync = false;
          break;
        }
        if (gotFirstSync && (buffer[bo] & 0xe0) === 0xe0) {
          this.frameHeaderBuffer[0] = 0xff;
          this.frameHeaderBuffer[1] = buffer[bo];
          // Retain the MPEG tail policy; a complete ADTS frame can be much smaller.
          if (length <= 163 && !AdtsFrameHeader.matches(this.frameHeaderBuffer) && (!fullMpegScan || id3v1Tail)) {
            throw new EndOfStreamError();
          }
          await this.tokenizer.ignore(bo);
          if (this.syncFrameCount === this.frameCount) {
            this.frameCount = 0;
            this.frameSize = 0;
            this.frameBytes = 0;
            // A false sync, such as in junk before the audio, does not make it VBR
            this.firstBitrate = undefined;
            this.constantBitrate = true;
          }
          this.syncFrameCount = this.frameCount;
          return; // sync
        }
        gotFirstSync = false;
        bo = buffer.indexOf(0xff, bo);
        if (bo === -1) {
          if (shortPeek) {
            throw new EndOfStreamError();
          }
          await this.tokenizer.ignore(length);
          break; // continue with next buffer
        }
        ++bo;
        gotFirstSync = true;
      }
    }
  }

  /**
   * Read the shared four-byte prefix, then dispatch to ADTS or MPEG audio.
   * @return {Promise<boolean>} true if parser should quit
   */
  private async parseFrameHeader(): Promise<boolean> {
    if (this.frameCount === 0) {
      this.mpegOffset = this.tokenizer.position - 1;
    }

    await this.frameReader.peekBuffer(this.frameHeaderTail);

    let header: MpegFrameHeader | AdtsFrameHeader;
    try {
      header = AdtsFrameHeader.matches(this.frameHeaderBuffer)
        ? new AdtsFrameHeader(this.frameHeaderBuffer)
        : new MpegFrameHeader(this.frameHeaderBuffer);
    } catch (err) {
      await this.tokenizer.ignore(1);
      if (err instanceof Error) {
        this.metadata.addWarning(`Parse error: ${err.message}`);
        return false; // sync
      }
      throw err;
    }
    if (
      header instanceof MpegFrameHeader &&
      this.options.duration &&
      this.audioEnd !== undefined &&
      this.tokenizer.position - 1 + header.frameSize > this.audioEnd
    ) {
      throw new EndOfStreamError();
    }
    await this.tokenizer.ignore(3);

    if (header instanceof AdtsFrameHeader) {
      this.metadata.setFormat('container', header.container);
      this.metadata.setFormat('codec', header.codec);
      if (this.metadata.format.audioCodec?.name !== header.name) {
        // The profile is that of the first complete frame, not that of a false MPEG frame before the audio
        this.metadata.setAudioCodec({
          name: header.name,
          profile: undefined,
          bitrateMode: undefined,
          vbrQuality: undefined
        });
      }
      this.metadata.setFormat('lossless', false);
      return this.parseAdts(header);
    }

    this.metadata.setFormat('container', header.container);
    this.metadata.setFormat('codec', header.codec);
    this.metadata.setAudioCodec({ name: header.name, profile: header.profile });
    this.metadata.setFormat('lossless', false);
    // A false ADTS sync, such as in junk before the audio, does not make the frames which follow ADTS
    this.countAdts = false;
    this.frameCount++;
    this.frameBytes += header.frameSize;
    this.priorConstantBitrate = this.constantBitrate;
    const previousHeader = this.audioFrameHeader;
    this.priorFrameHeader = previousHeader;
    try {
      return await this.parseMpegFrame(header);
    } catch (error) {
      if (error instanceof EndOfStreamError) {
        // An incomplete frame is not counted, nor does its header give the samples per frame
        --this.frameCount;
        this.frameBytes -= header.frameSize;
        this.constantBitrate = this.priorConstantBitrate;
        this.audioFrameHeader = previousHeader;
        if (previousHeader) {
          this.metadata.setFormat('codec', previousHeader.codec);
          this.metadata.setAudioCodec({ name: previousHeader.name, profile: previousHeader.profile });
        }
      }
      throw error;
    }
  }

  /**
   * @return {Promise<boolean>} true if parser should quit
   */
  private async parseMpegFrame(header: MpegFrameHeader): Promise<boolean> {
    this.frameSize = header.frameSize;
    this.audioFrameHeader = header;

    // Xing/Info keeps the same offset even when CRC-protected: header + side information.
    // Its first-frame CRC is included in the skipped bytes; later frames skip CRC separately.
    // Ref: https://github.com/rbrito/lame/blob/master/libmp3lame/VbrTag.c#L866-L874
    if (this.frameCount === 1) {
      this.offset = MpegFrameHeader.len;
      await this.readVbriHeader(header);
      await this.skipSideInformation();
      this.applyMpegFormat(header);
      return false;
    }

    if (this.frameCount === 4) {
      this.samplesPerFrame = header.samplesPerFrame;
      if (this.metadata.format.duration) {
        this.applyMpegFormat(header);
        return true;
      }
      if (!this.options.duration) {
        this.applyMpegFormat(header);
      }
      // Treat the stream as CBR if all observed MPEG bitrates match.
      // After another bitrate before a re-sync, four equal frames do not suffice for an estimate.
      if (this.options.duration ? this.constantBitrate : this.constantLeadingBitrate) {
        // Actual calculation will be done in finalize
        this.samplesPerFrame = header.samplesPerFrame;
        // Four equal frames are weak evidence: without a full scan, also compare the frames in the lookahead.
        const ahead = this.frameReader.ahead(header.frameSize - MpegFrameHeader.len);
        // A lookahead which is not filled ends at the end of the source: a frame cut off there is incomplete.
        const filled = this.frameReader.length === this.frameReader.buffer.length;
        // The estimate in finalize needs the size of the file; without it, a full scan counts the frames.
        let estimateDuration =
          this.options.duration &&
          (this.options.estimateDuration || this.options.estimateCbrDuration) &&
          this.tokenizer.fileInfo.size !== undefined;
        const estimate = !this.options.duration || estimateDuration;
        // With the duration option, this frame is not compared yet: applyMpegFormat follows below.
        let constant =
          !estimate ||
          (header.bitrate === this.firstBitrate && this.walkFrames(ahead, ahead.length, filled).constantBitrate);
        if (constant && estimate) {
          // Leading silence has a constant bitrate in a variable bitrate stream as well
          const sample = await this.sampleFrames(0.5, header);
          if (sample) {
            constant = sample.constantBitrate;
            this.constantBitrate = constant;
          } else if (this.options.estimateDuration || this.options.estimateVbrDuration) {
            // Without frames to confirm the constant bitrate, all frames are counted
            estimateDuration = false;
            this.estimateVbr = false;
          }
        }
        this.metadata.setFormat('codecProfile', constant ? 'CBR' : 'VBR');
        this.metadata.setAudioCodec({ bitrateMode: constant ? 'CBR' : 'VBR', vbrQuality: undefined });
        if (estimateDuration && constant) {
          // Estimate the duration from the file size in finalize, as without the duration option.
          // Frames counted before a re-sync do not stand in the way of that estimate.
          this.calculateEofDuration = false;
          this.applyMpegFormat(header);
          return true;
        }
      }
      if (!this.options.duration) {
        return true; // Enforce duration not enabled, stop processing entire stream
      }
    }

    // Count the remaining frames when a full duration scan is requested.
    if (this.options.duration && this.frameCount === 4) {
      this.samplesPerFrame = header.samplesPerFrame;
      this.calculateEofDuration = true;
    }

    this.offset = MpegFrameHeader.len;
    if (header.isProtectedByCRC) {
      await this.tokenizer.ignore(2);
      this.offset += 2;
    }
    await this.skipSideInformation();
    this.applyMpegFormat(header);
    if (this.calculateEofDuration && !this.constantBitrate && this.metadata.format.codecProfile === 'CBR') {
      this.metadata.setFormat('codecProfile', 'VBR');
      this.metadata.setAudioCodec({ bitrateMode: 'VBR' });
    }
    return false;
  }

  private async readVbriHeader(header: MpegFrameHeader): Promise<void> {
    // VBRI is fixed at frame offset 36, independent of side information and CRC.
    // Peek only the fixed header, never allocate or traverse its seek table.
    if (header.layer !== 3 || header.frameSize < 62) {
      return;
    }
    const buffer = new Uint8Array(58);
    if ((await this.frameReader.peekBuffer(buffer, { mayBeLess: true })) < buffer.length) {
      return;
    }
    const view = new DataView(buffer.buffer);
    if (view.getUint32(32) !== 0x56425249 || view.getUint16(36) !== 1) {
      return;
    }
    const bytes = view.getUint32(42);
    const frames = view.getUint32(46);
    if (bytes < header.frameSize || frames === 0) {
      return;
    }
    const samples = frames * header.samplesPerFrame;
    this.metadata.setFormat('numberOfSamples', samples);
    this.metadata.setFormat('duration', samples / header.samplingRate);
    this.metadata.setFormat('codecProfile', 'VBR');
    this.metadata.setAudioCodec({ bitrateMode: 'VBR' });
  }

  private applyMpegFormat(header: MpegFrameHeader): void {
    this.metadata.setFormat('container', header.container);
    this.metadata.setFormat('codec', header.codec);
    this.metadata.setAudioCodec({ name: header.name, profile: header.profile });
    this.metadata.setFormat('lossless', false);
    this.metadata.setFormat('sampleRate', header.samplingRate);
    this.metadata.setFormat('numberOfChannels', header.numberOfChannels);
    this.metadata.setFormat('bitrate', header.bitrate);
    this.firstBitrate ??= header.bitrate;
    this.constantBitrate &&= header.bitrate === this.firstBitrate;
    this.leadingBitrate ??= header.bitrate;
    this.constantLeadingBitrate &&= header.bitrate === this.leadingBitrate;
  }

  private async parseAdts(header: AdtsFrameHeader): Promise<boolean> {
    await this.frameReader.readBuffer(this.adtsHeaderBuffer);
    const frameLength = header.frameLength + common.getBitAllignedNumber(this.adtsHeaderBuffer, 0, 0, 11);
    if (frameLength <= header.headerLength) {
      throw new MpegContentError(`Invalid ADTS frame length: ${frameLength}`);
    }
    const remaining = frameLength - 7;
    let pceChannels: number | undefined;
    // A PCE need not be in every frame. Only look in frames with a single raw data block:
    // with a CRC, block positions come before the data of several blocks.
    if (
      header.numberOfChannels === undefined &&
      this.metadata.format.numberOfChannels === undefined &&
      (this.adtsHeaderBuffer[2] & 3) === 0
    ) {
      const crcLength = header.headerLength - 7;
      const buffer = new Uint8Array(Math.min(remaining, crcLength + maxAdtsPceBytes));
      const bytes = await this.frameReader.peekBuffer(buffer, { mayBeLess: true });
      pceChannels = readAdtsPceChannels(buffer.subarray(crcLength, bytes), this.frameHeaderBuffer[2]);
    }
    if (isRandomAccessTokenizer(this.tokenizer)) {
      // Verify the physical end even when a custom tokenizer advertises an inaccurate size.
      const count = await this.tokenizer.readBuffer(this.adtsHeaderBuffer, {
        position: this.tokenizer.position + remaining - 1,
        length: 1
      });
      if (count !== 1) {
        throw new EndOfStreamError();
      }
    } else if ((await this.tokenizer.ignore(remaining)) !== remaining) {
      throw new EndOfStreamError();
    }
    // Do not let a rejected partial frame override the rate of complete frames.
    this.metadata.setFormat('sampleRate', header.samplingRate ?? undefined);
    // Only complete frames contribute samples, including clips shorter than three frames.
    this.adts = true;
    this.countAdts = true;
    this.frameCount++;
    this.totalDataLength += frameLength;
    this.samplesPerFrame = 1024;
    this.calculateEofDuration = this.options.duration ?? false;

    if (header.samplingRate !== null) {
      const framesPerSec = header.samplingRate / this.samplesPerFrame;
      const bytesPerFrame = this.totalDataLength / this.frameCount;
      const bitrate = 8 * bytesPerFrame * framesPerSec + 0.5;
      this.metadata.setFormat('bitrate', bitrate);
    }

    if (this.frameCount === 1 || this.metadata.format.audioCodec?.profile === undefined) {
      // The profile of the first complete frame of a run, also after a false MPEG frame before the audio
      this.metadata.setAudioCodec({ profile: header.profile });
    }
    if (this.frameCount === 1) {
      this.adtsProfile = header.codecProfile;
      this.metadata.setFormat('codecProfile', header.codecProfile);
      if (header.numberOfChannels) {
        this.metadata.setFormat('numberOfChannels', header.numberOfChannels);
      }
    }
    if (pceChannels !== undefined) {
      this.metadata.setFormat('numberOfChannels', pceChannels);
    }
    return this.frameCount === 3 && !this.options.duration;
  }

  private async skipSideInformation(): Promise<void> {
    if (this.audioFrameHeader) {
      const sideInfoLength = this.audioFrameHeader.sideInfoLength;
      await this.frameReader.readBuffer(this.sideInfoBuffer, { length: sideInfoLength });
      this.offset += sideInfoLength;
      await this.readXtraInfoHeader();
    }
  }

  private async readXtraInfoHeader(): Promise<IXingInfoTag | null> {
    const headerTag = await this.frameReader.readToken(InfoTagHeaderTag);
    this.offset += InfoTagHeaderTag.len;

    switch (headerTag) {
      case 'Info':
        this.metadata.setFormat('codecProfile', 'CBR');
        this.metadata.setAudioCodec({ bitrateMode: 'CBR', vbrQuality: undefined });
        return this.readXingInfoHeader();

      case 'Xing': {
        const infoTag = await this.readXingInfoHeader();
        if (infoTag.vbrScale !== null) {
          const codecProfile = getVbrCodecProfile(infoTag.vbrScale);
          this.metadata.setFormat('codecProfile', codecProfile);
        }
        // A Xing tag marks variable bitrate, also without the quality
        this.metadata.setAudioCodec({
          bitrateMode: 'VBR',
          vbrQuality: infoTag.vbrScale === null ? undefined : getVbrQuality(infoTag.vbrScale)
        });
        return null;
      }

      case 'Xtra':
        // ToDo: ???
        break;

      case 'LAME': {
        const version = await this.frameReader.readToken(LameEncoderVersion);
        if (this.frameSize >= this.offset + LameEncoderVersion.len) {
          this.offset += LameEncoderVersion.len;
          this.metadata.setFormat('tool', `LAME ${version}`);
          await this.skipFrameData(this.frameSize - this.offset);
          return null;
        }
        this.metadata.addWarning('Corrupt LAME header');
        break;
      }
      // ToDo: ???
    }

    const frameDataLeft = this.frameSize - this.offset;
    if (frameDataLeft < 0) {
      this.metadata.addWarning(`Frame ${this.frameCount}corrupt: negative frameDataLeft`);
    } else {
      await this.skipFrameData(frameDataLeft);
    }
    return null;
  }

  /**
   * Ref: http://gabriel.mp3-tech.org/mp3infotag.html
   */
  private async readXingInfoHeader(): Promise<IXingInfoTag> {
    const offset = this.tokenizer.position;
    const infoTag = await readXingHeader(this.frameReader);
    this.offset += this.tokenizer.position - offset;

    if (infoTag.lame) {
      this.metadata.setFormat('tool', `LAME ${common.stripNulls(infoTag.lame.version)}`);
      if (infoTag.lame.extended) {
        this.metadata.setFormat('trackPeakLevel', infoTag.lame.extended.track_peak ?? undefined);
        if (infoTag.lame.extended.track_gain) {
          this.metadata.setFormat('trackGain', infoTag.lame.extended.track_gain.adjustment);
        }
        if (infoTag.lame.extended.album_gain) {
          this.metadata.setFormat('albumGain', infoTag.lame.extended.album_gain.adjustment);
        }
      }
    }

    if (infoTag.streamSize && this.audioFrameHeader && infoTag.numFrames !== null) {
      const numberOfSamples = infoTag.numFrames * this.audioFrameHeader.samplesPerFrame;
      this.metadata.setFormat('numberOfSamples', numberOfSamples);
      const playedSamples = numberOfSamples - (infoTag.addedSamples ?? 0);
      this.metadata.setFormat(
        'duration',
        (playedSamples > 0 ? playedSamples : numberOfSamples) / this.audioFrameHeader.samplingRate
      );
      this.xingSize = infoTag.streamSize;
      this.xingDuration = numberOfSamples / this.audioFrameHeader.samplingRate;
    }

    // Always finish the Info/Xing frame, even when its duration is known.
    // Unrecognized encoder tags (e.g. Lavc) and padding can contain false sync words.
    const frameDataLeft = this.frameSize - this.offset;

    if (frameDataLeft < 0) {
      this.metadata.addWarning(`Frame ${this.frameCount} corrupt: negative frameDataLeft`);
    } else {
      await this.skipFrameData(frameDataLeft);
    }
    return infoTag;
  }

  private async skipFrameData(frameDataLeft: number): Promise<void> {
    if (frameDataLeft < 0) {
      throw new MpegContentError('frame-data-left cannot be negative');
    }
    if (frameDataLeft > 0 && this.calculateEofDuration && isRandomAccessTokenizer(this.tokenizer)) {
      const count = await this.tokenizer.readBuffer(this.sideInfoBuffer, {
        position: this.tokenizer.position + frameDataLeft - 1,
        length: 1
      });
      if (count !== 1) {
        throw new EndOfStreamError();
      }
    } else if ((await this.tokenizer.ignore(frameDataLeft)) !== frameDataLeft) {
      throw new EndOfStreamError();
    }
    this.frameEnd = this.tokenizer.position;
  }

  /**
   * Whether the physical input holds the bytes up to an offset; a stream is read up to it.
   * @param end Offset
   */
  private async endsInFile(end: number): Promise<boolean> {
    if (end === 0 || !isRandomAccessTokenizer(this.tokenizer)) {
      return true;
    }
    const count = await this.tokenizer.readBuffer(this.sideInfoBuffer, {
      position: end - 1,
      length: 1,
      mayBeLess: true
    });
    return count === 1;
  }
}
