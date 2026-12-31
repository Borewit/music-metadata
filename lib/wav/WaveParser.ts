import type { SupportedEncoding } from '@borewit/text-codec';
import * as strtok3 from 'strtok3';
import * as Token from 'token-types';
import { parseAviHeader } from '../avi/AviHeader.js';
import { getMaxMemoryAllocation, getMaxMetadataEntries, readBuffer } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { FourCcToken } from '../common/FourCC.js';
import { isMultiByteUtf8 } from '../common/Util.js';
import { parseEmbeddedID3v2 } from '../id3v2/EmbeddedID3v2.js';
import { Id3v2ContentError, Id3v2LimitError } from '../id3v2/FrameParser.js';
import { ID3v2Header } from '../id3v2/ID3v2Token.js';
import { FieldDecodingError } from '../ParseError.js';
import * as riff from '../riff/RiffChunk.js';
import type { AudioCodec, ICodec } from '../type.js';
import { BroadcastAudioExtensionChunk, type IBroadcastAudioExtensionChunk } from './BwfChunk.js';
import * as WaveChunk from './WaveChunk.js';
import { WaveContentError } from './WaveChunk.js';

/**
 * Resource Interchange File Format (RIFF) Parser
 *
 * WAVE PCM soundfile format and the header of AVI (Audio Video Interleave)
 *
 * Ref:
 * - http://www.johnloomis.org/cpe102/asgn/asgn1/riff.html
 * - http://soundfile.sapp.org/doc/WaveFormat
 * - RF64: https://tech.ebu.ch/docs/tech/tech3306.pdf
 * - BW64: https://www.itu.int/rec/R-REC-BS.2088
 *
 * ToDo: Split WAVE part from RIFF parser
 */
export class WaveParser extends BasicParser {
  // CSET applies to the whole file, including INFO chunks preceding it.
  private codePage: number | undefined;
  private readonly pendingInfoTags: { header: riff.IChunkHeader; bytes: Uint8Array }[] = [];
  private utf8InfoWarned = false;

  /** RF64 or BW64: WAVE with 64-bit sizes */
  private is64Bit = false;
  private ds64: WaveChunk.IDataSize64Chunk | undefined;
  private fact: WaveChunk.IFactChunk | undefined;
  private blockAlign = 0;
  private avgBytesPerSec = 0;

  public async parse(): Promise<void> {
    const riffHeader = await this.readToken<riff.IChunkHeader>(riff.Header).catch(err => {
      if (!(err instanceof strtok3.EndOfStreamError)) {
        throw err;
      }
      return undefined; // Too short to hold a header
    });
    this.is64Bit = riffHeader?.chunkID === 'RF64' || riffHeader?.chunkID === 'BW64';
    if (!riffHeader || (riffHeader.chunkID !== 'RIFF' && !this.is64Bit)) {
      this.metadata.addWarning('Not a RIFF file');
      return;
    }
    await this.parseRiffChunk(riffHeader.chunkSize).catch(err => {
      if (!(err instanceof strtok3.EndOfStreamError)) {
        throw err;
      }
    });
    await this.flushInfoTags();
  }

  public async parseRiffChunk(chunkSize: number): Promise<void> {
    const type = await this.readToken<string>(FourCcToken);
    this.metadata.setFormat('container', type);
    switch (type) {
      case 'WAVE':
        this.metadata.setAudioOnly();
        return this.readWaveChunk(chunkSize - FourCcToken.len);
      case 'AVI ':
        this.metadata.setFormat('container', 'AVI');
        return this.readAviChunk(chunkSize - FourCcToken.len);
      default:
        throw new WaveContentError(`Unsupported RIFF format: RIFF/${type}`);
    }
  }

  public async readWaveChunk(remaining: number): Promise<void> {
    const size = remaining + FourCcToken.len;
    while (remaining >= riff.Header.len) {
      const header = await this.readToken<riff.IChunkHeader>(riff.Header);
      remaining -= riff.Header.len;
      if (header.chunkSize === WaveChunk.size64 && this.ds64) {
        const chunkSize = this.ds64.chunkSizes.get(header.chunkID);
        // All sizes are zero in a file which was written to a stream
        if (chunkSize || (chunkSize === 0 && this.ds64.riffSize)) {
          header.chunkSize = chunkSize;
        }
      }
      if (header.chunkSize > remaining) {
        this.metadata.addWarning('Data chunk size exceeds file size');
        const required = ['fact', 'fmt '];
        if (required.includes(header.chunkID) || (header.chunkID === 'ds64' && this.is64Bit)) {
          throw new WaveContentError(
            `Chunk ${header.chunkID} size ${header.chunkSize} exceeds remaining RIFF data ${remaining}`
          );
        }
      }
      if (['LIST', 'id3 ', 'ID3 '].includes(header.chunkID)) {
        this.limitChunkSize(header, remaining);
      }
      if (['CSET', 'bext'].includes(header.chunkID) && header.chunkSize > remaining) {
        // Incomplete, and the last chunk: do not read beyond the RIFF chunk
        await this.tokenizer.ignore(remaining);
        return;
      }
      remaining -= header.chunkSize + (header.chunkSize & 1);

      switch (header.chunkID) {
        case 'CSET':
          await this.readCharacterSet(header);
          break;

        case 'LIST':
          await this.parseListTag(header);
          break;

        case 'ds64': {
          if (!this.is64Bit) {
            // Not a chunk of RIFF
            await this.tokenizer.ignore(header.chunkSize);
            break;
          }
          this.ds64 = await this.readToken(new WaveChunk.DataSize64Chunk(header));
          if (size === WaveChunk.size64 && this.ds64.riffSize) {
            remaining += this.ds64.riffSize - size;
          }
          break;
        }

        case 'fact': // extended Format chunk,
          this.fact = await this.readToken(new WaveChunk.FactChunk(header));
          break;

        case 'fmt ': {
          // The Util Chunk, non-PCM Formats
          const fmt = await this.readToken<WaveChunk.IWaveFormat>(new WaveChunk.Format(header));

          const formatName = WaveChunk.waveFormats[fmt.wFormatTag]?.name ?? `non-PCM (${fmt.wFormatTag})`;
          this.metadata.setFormat('codec', formatName);
          this.metadata.setAudioCodec({
            name: WaveChunk.getWaveCodec(fmt.wFormatTag, fmt.wBitsPerSample),
            id: WaveChunk.getWaveCodecId(fmt.wFormatTag)
          });
          this.metadata.setFormat('lossless', WaveChunk.isLosslessWaveFormat(fmt.wFormatTag));
          this.metadata.setFormat('bitsPerSample', WaveChunk.getBitsPerSample(fmt));
          this.metadata.setFormat('sampleRate', fmt.nSamplesPerSec);
          this.metadata.setFormat('numberOfChannels', fmt.nChannels);
          this.blockAlign = fmt.nBlockAlign;
          this.avgBytesPerSec = fmt.nAvgBytesPerSec;
          break;
        }

        case 'id3 ': // The way Picard, FooBar currently stores, ID3 meta-data
        case 'ID3 ': {
          // The way Mp3Tags stores ID3 meta-data
          await this.readId3Chunk(header);
          break;
        }

        case 'data': {
          // Losslessness is determined from the format tag in the fmt chunk.
          let chunkSize = header.chunkSize;
          if (this.tokenizer.fileInfo.size) {
            const calcRemaining = this.tokenizer.fileInfo.size - this.tokenizer.position;
            if (calcRemaining < chunkSize) {
              this.metadata.addWarning('data chunk length exceeding file length');
              chunkSize = calcRemaining;
            }
          }

          const factSamples =
            this.is64Bit && this.fact?.dwSampleLength === WaveChunk.size64
              ? this.ds64?.sampleCount
              : this.fact?.dwSampleLength;
          const numberOfSamples = this.fact
            ? factSamples
            : chunkSize === 0xffffffff
              ? undefined
              : chunkSize / this.blockAlign;
          if (numberOfSamples) {
            this.metadata.setFormat('numberOfSamples', numberOfSamples);
            if (this.metadata.format.sampleRate) {
              this.metadata.setFormat('duration', numberOfSamples / this.metadata.format.sampleRate);
            }
          }

          if (this.avgBytesPerSec > 0) {
            this.metadata.setFormat('bitrate', this.avgBytesPerSec * 8);
          } else if (this.metadata.format.duration) {
            this.metadata.setFormat('bitrate', (chunkSize * 8) / this.metadata.format.duration);
          }
          await this.tokenizer.ignore(header.chunkSize);
          break;
        }

        case 'bext': {
          // Broadcast Audio Extension chunk	https://tech.ebu.ch/docs/tech/tech3285.pdf
          if (header.chunkSize < BroadcastAudioExtensionChunk.minLength) {
            this.metadata.addWarning('Ignore malformed chunk: RIFF/bext: too short to hold the base fields');
            await this.tokenizer.ignore(header.chunkSize);
            break;
          }
          const token = new BroadcastAudioExtensionChunk(header.chunkSize);
          const bext = await this.readToken(token);
          if (bext.version >= 2 && token.len < 422) {
            this.metadata.addWarning('BWF v2 extension is missing loudness fields');
          }
          if (token.hasUtf8) {
            this.metadata.addWarning('BWF text fields are read as UTF-8, not as ASCII');
          }
          for (const key of Object.keys(bext)) {
            await this.metadata.addTag('exif', `bext.${key}`, bext[key as keyof IBroadcastAudioExtensionChunk]);
          }
          const bextRemaining = header.chunkSize - token.len;
          await this.tokenizer.ignore(bextRemaining);
          break;
        }

        case '\x00\x00\x00\x00': // padding ??
          this.metadata.addWarning(`Ignore chunk: RIFF/${header.chunkID}`);
          await this.tokenizer.ignore(header.chunkSize);
          if (header.chunkSize === 0) {
            const skipped = await this.skipZeroChunkHeaders(remaining);
            if (skipped > 0) {
              remaining -= skipped;
              this.metadata.addWarning(`Ignore ${skipped / riff.Header.len} more empty chunks: RIFF/${header.chunkID}`);
            }
          }
          break;

        default:
          this.metadata.addWarning(`Ignore chunk: RIFF/${header.chunkID}`);
          await this.tokenizer.ignore(header.chunkSize);
      }

      // A negative remainder: the RIFF chunk ends without the padding byte
      if (header.chunkSize % 2 === 1 && remaining >= 0) {
        // https://wiki.multimedia.cx/index.php/RIFF
        await this.tokenizer.ignore(1);
      }
    }
  }

  /**
   * Limit a metadata chunk to the bytes which are there, so that the part which is present can be read
   * @param remaining Bytes left in the RIFF chunk
   */
  private limitChunkSize(header: riff.IChunkHeader, remaining: number): void {
    const { size } = this.tokenizer.fileInfo;
    const available = size === undefined ? remaining : Math.min(remaining, size - this.tokenizer.position);
    if (header.chunkSize > available) {
      this.metadata.addWarning(
        `Chunk ${header.chunkID} size ${header.chunkSize} exceeds the ${available} bytes available`
      );
      header.chunkSize = Math.max(0, available);
    }
  }

  /** Read an ID3v2 tag; a malformed tag is skipped, as it does not affect the audio or the other tags */
  private async readId3Chunk(header: riff.IChunkHeader): Promise<void> {
    if (header.chunkSize < ID3v2Header.len) {
      this.metadata.addWarning(`Ignore malformed chunk: RIFF/${header.chunkID}: too short to hold an ID3v2 header`);
      await this.tokenizer.ignore(header.chunkSize);
      return;
    }
    const end = this.tokenizer.position + header.chunkSize;
    try {
      await parseEmbeddedID3v2(this.metadata, this.tokenizer, this.options, header.chunkSize);
    } catch (error) {
      const malformed = error instanceof Id3v2ContentError || error instanceof FieldDecodingError;
      if (!malformed || error instanceof Id3v2LimitError) {
        throw error;
      }
      this.metadata.addWarning(`Ignore malformed chunk: RIFF/${header.chunkID}: ${error.message}`);
      await this.tokenizer.ignore(end - this.tokenizer.position);
    }
  }

  /**
   * Skip the empty chunk headers of zero padding at once, instead of reading them one by one.
   * @param remaining Bytes left in the RIFF chunk
   * @returns Number of bytes skipped: whole 8-byte headers of zeros only
   */
  private async skipZeroChunkHeaders(remaining: number): Promise<number> {
    let skipped = 0;
    // A stream tokenizer limits a peek to the allocation limit, or to a smaller limit of its own.
    let probe = new Uint8Array(Math.min(4096, getMaxMemoryAllocation(this.options)));
    while (remaining - skipped >= riff.Header.len) {
      let length: number;
      try {
        length = await this.tokenizer.peekBuffer(probe, {
          length: Math.min(probe.length, remaining - skipped),
          mayBeLess: true
        });
      } catch (error) {
        if (!(error instanceof strtok3.BufferSizeError) || error.maxBufferSize >= probe.length) {
          throw error;
        }
        probe = probe.subarray(0, error.maxBufferSize);
        continue;
      }
      const zeros = probe.subarray(0, length).findIndex(byte => byte !== 0);
      const headers = Math.floor((zeros < 0 ? length : zeros) / riff.Header.len) * riff.Header.len;
      await this.tokenizer.ignore(headers);
      skipped += headers;
      if (zeros >= 0 || headers === 0) {
        break;
      }
    }
    return skipped;
  }

  /**
   * Reads the stream headers and the INFO tags of the first RIFF chunk; the media data is skipped
   */
  private async readAviChunk(remaining: number): Promise<void> {
    while (remaining >= riff.Header.len) {
      const header = await this.readToken<riff.IChunkHeader>(riff.Header);
      remaining -= riff.Header.len + header.chunkSize + (header.chunkSize & 1);
      let unread = header.chunkSize + (header.chunkSize & 1);
      if (header.chunkID === 'CSET' && remaining >= 0) {
        await this.readCharacterSet(header);
        unread -= header.chunkSize;
      } else if (header.chunkID === 'LIST' && header.chunkSize >= FourCcToken.len && remaining >= 0) {
        const listType = await this.readToken<string>(FourCcToken);
        const listSize = header.chunkSize - FourCcToken.len;
        unread -= FourCcToken.len;
        if (listType === 'hdrl') {
          this.addAviHeader(await readBuffer(this.tokenizer, listSize, this.options));
          unread -= listSize;
        } else if (listType === 'INFO') {
          await this.parseRiffInfoTags(listSize);
          unread -= listSize;
        }
      }
      await this.tokenizer.ignore(unread);
    }
  }

  /** CSET declares the code page of the INFO tags of the file */
  private async readCharacterSet(header: riff.IChunkHeader): Promise<void> {
    if (header.chunkSize < 8) {
      throw new WaveContentError('CSET chunk must contain at least 8 bytes');
    }
    const cset = await this.readToken(new Token.Uint8ArrayType(header.chunkSize));
    this.codePage = Token.UINT16_LE.get(cset, 0);
    if (!this.getInfoEncoding()) {
      this.metadata.addWarning(`Unsupported RIFF CSET code page: ${this.codePage}; LIST/INFO tags will be omitted`);
    }
    await this.flushInfoTags();
  }

  private addAviHeader(data: Uint8Array): void {
    const { duration, tracks } = parseAviHeader(data);
    for (const track of tracks) {
      this.metadata.addStreamInfo(track);
    }
    if (duration !== undefined) {
      this.metadata.setFormat('containerDuration', duration);
    }
    // The format describes the first audio stream
    const audioTrack = tracks.find(track => track.audio);
    if (audioTrack?.audio) {
      this.metadata.setFormat('codec', audioTrack.codecName);
      this.metadata.setFormat(
        'audioCodec',
        audioTrack.codec ? ({ ...audioTrack.codec } as ICodec<AudioCodec>) : undefined
      );
      this.metadata.setFormat('lossless', audioTrack.lossless);
      this.metadata.setFormat('sampleRate', audioTrack.audio.samplingFrequency);
      this.metadata.setFormat('numberOfChannels', audioTrack.audio.channels);
      if (audioTrack.audio.bitDepth !== undefined) {
        this.metadata.setFormat('bitsPerSample', audioTrack.audio.bitDepth);
      }
      if (audioTrack.bitrate) {
        this.metadata.setFormat('bitrate', audioTrack.bitrate);
      }
      if (audioTrack.duration !== undefined) {
        this.metadata.setFormat('duration', audioTrack.duration);
      }
    }
  }

  public async parseListTag(listHeader: riff.IChunkHeader): Promise<void> {
    if (listHeader.chunkSize < FourCcToken.len) {
      this.metadata.addWarning('LIST chunk is too short to hold a list type');
      await this.tokenizer.ignore(listHeader.chunkSize);
      return;
    }
    const listType = await this.readToken(new Token.StringType(4, 'latin1'));
    switch (listType) {
      case 'INFO':
        return this.parseRiffInfoTags(listHeader.chunkSize - 4);
      default:
        this.metadata.addWarning(`Ignore chunk: RIFF/WAVE/LIST/${listType}`);
        return this.tokenizer.ignore(listHeader.chunkSize - 4).then();
    }
  }

  private async parseRiffInfoTags(chunkSize: number): Promise<void> {
    while (chunkSize >= 8) {
      const header = await this.readToken<riff.IChunkHeader>(riff.Header);
      const valueToken = new riff.ListInfoTagValue(header);
      if (this.codePage === undefined && this.pendingInfoTags.length >= getMaxMetadataEntries(this.options)) {
        throw new WaveContentError('Pending RIFF INFO tag count exceeds entry limit');
      }
      if (header.chunkSize > chunkSize - 8) {
        // The position of the next tag is unknown
        this.metadata.addWarning(`RIFF INFO tag ${header.chunkID} size exceeds remaining LIST data`);
        await this.tokenizer.ignore(chunkSize - 8);
        return;
      }
      // The padding byte of the last tag may be missing
      const length = Math.min(valueToken.len, chunkSize - 8);
      const bytes = await this.readToken(new Token.Uint8ArrayType(length));
      if (this.codePage === undefined) {
        this.metadata.registerTagType('exif');
        this.pendingInfoTags.push({ header, bytes });
      } else {
        await this.addInfoTag(header, bytes);
      }
      chunkSize -= 8 + length;
    }

    if (chunkSize > 0) {
      this.metadata.addWarning(`Ignore ${chunkSize} bytes after the last RIFF INFO tag`);
      await this.tokenizer.ignore(chunkSize);
    }
  }

  private async addInfoTag(header: riff.IChunkHeader, bytes: Uint8Array): Promise<void> {
    let encoding = this.getInfoEncoding();
    if (this.codePage === undefined) {
      // Without CSET the text is ISO 8859-1, but applications such as FFmpeg write UTF-8
      const end = bytes.indexOf(0);
      if (isMultiByteUtf8(bytes.subarray(0, Math.min(header.chunkSize, end < 0 ? bytes.length : end)))) {
        encoding = 'utf-8';
        if (!this.utf8InfoWarned) {
          this.utf8InfoWarned = true;
          this.metadata.addWarning('RIFF INFO tags without a CSET chunk are read as UTF-8, not as ISO 8859-1');
        }
      }
    }
    if (encoding) {
      const value = new riff.ListInfoTagValue(header, encoding).get(bytes, 0);
      await this.metadata.addTag('exif', header.chunkID, value);
    }
  }

  private async flushInfoTags(): Promise<void> {
    for (const { header, bytes } of this.pendingInfoTags.splice(0)) {
      await this.addInfoTag(header, bytes);
    }
  }

  private getInfoEncoding(): SupportedEncoding | undefined {
    // RIFF CSET: absent/zero means ISO 8859-1, not Windows-1252.
    // https://www.robotplanet.dk/audio/wav_meta_data/riff_mci.pdf#page=25
    switch (this.codePage) {
      case undefined:
      case 0:
      case 28591:
        return 'latin1';
      case 1252:
        return 'windows-1252';
      case 65001:
        return 'utf-8';
      case 874:
      case 1250:
      case 1251:
      case 1253:
      case 1254:
      case 1255:
      case 1256:
      case 1257:
      case 1258:
        return `windows-${this.codePage}`;
      default:
        return undefined;
    }
  }
}
