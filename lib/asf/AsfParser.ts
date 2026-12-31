import { EndOfStreamError } from 'strtok3';
import * as Token from 'token-types';
import { getMaxMetadataEntries, getMaxTotalEntries, validateAllocation } from '../common/Allocation.js';
import { BasicParser } from '../common/BasicParser.js';
import { getVideoCodecByFourCc } from '../common/Codec.js';
import { isSingleton } from '../common/GenericTagTypes.js';
import { type AudioCodec, type ICodec, type ITag, type ITrackInfo, TrackType } from '../type.js';
import { getWaveCodec, getWaveCodecId, waveFormats } from '../wav/WaveChunk.js';
import AsfGuid from './AsfGuid.js';
import * as AsfObject from './AsfObject.js';
import { AsfContentParseError } from './AsfObject.js';
import { asfTagMap } from './AsfTagMapper.js';

const headerType = 'asf';

/** The codec ID of an audio stream is its WAVE format tag; undefined if the tag is not known */
function isLossless(audioStream: AsfObject.IStreamPropertiesObject): boolean | undefined {
  return waveFormats[Number(audioStream.codecId)]?.lossless;
}

/** Entry of the Codec List Object on the codec of a stream */
function findCodecEntry(
  { codecId, formatTag, streamType }: AsfObject.IStreamPropertiesObject,
  codecs: AsfObject.ICodecEntry[]
): AsfObject.ICodecEntry | undefined {
  if (streamType === 'audio') {
    const entries = codecs.filter(({ type, information }) => type.audioCodec && information.length >= 2);
    const tagOf = ({ information }: AsfObject.ICodecEntry) => Token.UINT16_LE.get(information, 0);
    // The specification (3.5) leaves the meaning of these bytes to the codec: accept the tag of the SubFormat of an
    // extensible stream, which FFmpeg writes, and else the tag of the stream itself, which more streams can have
    return (
      entries.find(entry => codecId === getWaveCodecId(tagOf(entry))) ??
      entries.find(entry => tagOf(entry) === formatTag)
    );
  }
  return codecs.find(
    ({ type, information }) =>
      streamType === 'video' &&
      type.videoCodec &&
      information.length >= 4 &&
      codecId === new Token.StringType(4, 'ascii').get(information, 0)
  );
}

function getCodec(stream: AsfObject.IStreamPropertiesObject, codecs: AsfObject.ICodecEntry[]): ICodec | undefined {
  const { codecId, streamType, bitsPerSample } = stream;
  const name =
    streamType === 'audio'
      ? getWaveCodec(Number(codecId), bitsPerSample)
      : streamType === 'video'
        ? getVideoCodecByFourCc(codecId)
        : undefined;
  const description = findCodecEntry(stream, codecs)?.codecName;
  const codec: ICodec = {
    ...(name ? { name } : {}),
    ...(codecId === undefined ? {} : { id: codecId }),
    ...(description ? { description } : {})
  };
  return Object.keys(codec).length > 0 ? codec : undefined;
}

/**
 * Whether a tag can hold a further value of a list, of which the first value is in a description object.
 * Repeated values of the artist and the album artist fill the lists of these. A picture over 64 KB is always in the
 * Metadata Library Object, so its place does not tell the order.
 */
function isListValue({ id }: ITag): boolean {
  const field = Object.hasOwn(asfTagMap, id) ? asfTagMap[id] : undefined;
  return (
    field !== undefined && field !== 'picture' && (field === 'artist' || field === 'albumArtist' || !isSingleton(field))
  );
}

/**
 * Windows Media Metadata Usage Guidelines
 * - Ref: https://msdn.microsoft.com/en-us/library/ms867702.aspx
 *
 * Ref:
 * - https://tools.ietf.org/html/draft-fleischman-asf-01
 * - https://hwiegman.home.xs4all.nl/fileformats/asf/ASF_Specification.pdf
 * - http://drang.s4.xrea.com/program/tips/id3tag/wmp/index.html
 * - https://msdn.microsoft.com/en-us/library/windows/desktop/ee663575(v=vs.85).aspx
 */
export class AsfParser extends BasicParser {
  private streams = new Map<number, AsfObject.IStreamPropertiesObject>();
  private codecs: AsfObject.ICodecEntry[] = [];
  private extendedStreams = new Map<number, AsfObject.IExtendedStreamPropertiesObject>();
  private streamBitrates = new Map<number, number>();
  private languages: string[] = [];
  /** Tags of the Metadata Library Object which are added after those of the description objects */
  private libraryTags: ITag[] = [];
  public async parse() {
    const header = await this.readToken<AsfObject.IAsfTopLevelObjectHeader>(AsfObject.TopLevelHeaderObjectToken);
    if (!header.objectId.equals(AsfGuid.HeaderObject)) {
      throw new AsfContentParseError(`expected asf header; but was not found; got: ${header.objectId.str}`);
    }
    if (header.numberOfHeaderObjects < 1 || header.numberOfHeaderObjects > 10000) {
      throw new AsfContentParseError(`Unrealistic number of ASF header objects: ${header.numberOfHeaderObjects}`);
    }
    await this.parseObjectHeaders(
      header.numberOfHeaderObjects,
      header.objectSize - AsfObject.TopLevelHeaderObjectToken.len
    );
    await this.addTags(this.libraryTags);
    for (const stream of this.streams.values()) {
      const type =
        stream.streamType === 'audio'
          ? TrackType.audio
          : stream.streamType === 'video'
            ? TrackType.video
            : stream.streamType === 'command'
              ? TrackType.control
              : stream.streamType === 'binary'
                ? TrackType.metadata
                : undefined;
      const codec = findCodecEntry(stream, this.codecs);
      const track: ITrackInfo = { id: stream.streamNumber, type };
      const extended = this.extendedStreams.get(stream.streamNumber);
      const trackCodec = getCodec(stream, this.codecs);
      if (trackCodec) {
        track.codec = trackCodec;
      }
      if (stream.codecId !== undefined) {
        track.codecId = stream.codecId;
      }
      if (codec) {
        track.codecName = codec.codecName;
      }
      if (stream.audio) {
        track.audio = stream.audio;
        track.lossless = isLossless(stream);
      }
      if (stream.video) {
        track.video = stream.video;
      }
      if (extended) {
        if (extended.endTime > extended.startTime) {
          track.duration = Number(extended.endTime - extended.startTime) / 1000;
        }
        const name = extended.streamNames[0]?.streamName;
        if (name) {
          track.name = name;
        }
        const language = this.languages[extended.streamLanguageId];
        if (language) {
          track.language = language;
        }
        if (track.video && extended.averageTimePerFrame > 0) {
          track.video.frameRate = 1e7 / extended.averageTimePerFrame;
        }
      }
      const bitrate =
        this.streamBitrates.get(stream.streamNumber) ??
        (extended && extended.dataBitrate > 0 ? extended.dataBitrate : stream.bitrate);
      if (bitrate !== undefined) {
        track.bitrate = bitrate;
      }
      this.metadata.addStreamInfo(track);
    }
    const audioStream = [...this.streams.values()].find(stream => stream.audio);
    if (audioStream?.audio) {
      const { audio } = audioStream;
      this.metadata.setFormat('audioCodec', getCodec(audioStream, this.codecs) as ICodec<AudioCodec> | undefined);
      this.metadata.setFormat('lossless', isLossless(audioStream));
      this.metadata.setFormat('sampleRate', audio.samplingFrequency);
      this.metadata.setFormat('numberOfChannels', audio.channels);
      if (audio.bitDepth !== undefined) {
        this.metadata.setFormat('bitsPerSample', audio.bitDepth);
      }
    }
  }

  private async parseObjectHeaders(numberOfObjectHeaders: number, remainingHeaderSize: number): Promise<void> {
    let tags: ITag[];
    for (let index = 0; index < numberOfObjectHeaders; ++index) {
      const { header, payloadSize } = await this.readObjectHeader(remainingHeaderSize, 'header');
      // Parse data part of the ASF Object
      switch (header.objectId.str) {
        case AsfObject.FilePropertiesObject.guid.str: {
          // 3.2
          this.validateAllocationSize(payloadSize, 'File Properties Object');
          const fpo = await this.readToken<AsfObject.IFilePropertiesObject>(new AsfObject.FilePropertiesObject(header));
          if (!fpo.flags.broadcast) {
            const duration = Number(fpo.playDuration) / 1e7 - Number(fpo.preroll) / 1000;
            if (Number.isFinite(duration) && duration > 0) {
              this.metadata.setFormat('duration', duration);
              this.metadata.setFormat('containerDuration', duration);
            }
          }
          if (fpo.maximumBitrate !== 0xffffffff) {
            // FFmpeg writes -1 if it does not know the bitrate
            this.metadata.setFormat('bitrate', fpo.maximumBitrate);
          }
          break;
        }

        case AsfObject.StreamPropertiesObject.guid.str: {
          // 3.3
          this.validateAllocationSize(payloadSize, 'Stream Properties Object');
          const spo = await this.readToken<AsfObject.IStreamPropertiesObject>(
            new AsfObject.StreamPropertiesObject(header)
          );
          this.metadata.setFormat('container', `ASF/${spo.streamType}`);
          if (spo.streamType === 'audio') {
            this.metadata.setFormat('hasAudio', true);
          } else if (spo.streamType === 'video') {
            this.metadata.setFormat('hasVideo', true);
          }
          this.streams.set(spo.streamNumber, spo);
          break;
        }

        case AsfObject.HeaderExtensionObject.guid.str: {
          // 3.4
          const extensionHeaderToken = new AsfObject.HeaderExtensionObject();
          if (payloadSize < extensionHeaderToken.len) {
            throw new AsfContentParseError(`ASF Header Extension Object payload is too small: ${payloadSize} bytes`);
          }
          const extHeader = await this.readToken<AsfObject.IHeaderExtensionObject>(extensionHeaderToken);
          const expectedExtensionSize = payloadSize - extensionHeaderToken.len;
          if (extHeader.extensionDataSize !== expectedExtensionSize) {
            throw new AsfContentParseError(
              `ASF extension data size ${extHeader.extensionDataSize} does not match enclosing payload size ${expectedExtensionSize}`
            );
          }
          await this.parseExtensionObject(extHeader.extensionDataSize);
          break;
        }

        case AsfObject.ContentDescriptionObjectState.guid.str: // 3.10
          this.validateAllocationSize(payloadSize, 'Content Description Object');
          tags = await this.readToken<ITag[]>(new AsfObject.ContentDescriptionObjectState(header));
          await this.addTags(tags);
          break;

        case AsfObject.ExtendedContentDescriptionObjectState.guid.str: // 3.11
          this.validateAllocationSize(payloadSize, 'Extended Content Description Object');
          tags = await this.readToken<ITag[]>(new AsfObject.ExtendedContentDescriptionObjectState(header));
          await this.addTags(tags);
          break;

        case AsfGuid.CodecListObject.str: {
          this.validateAllocationSize(payloadSize, 'Codec List Object');
          let codecs: AsfObject.ICodecEntry[];
          try {
            codecs = await AsfObject.readCodecEntries(
              this.tokenizer,
              payloadSize,
              Math.min(getMaxMetadataEntries(this.options), getMaxTotalEntries(this.options) - this.codecs.length)
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new AsfContentParseError(`Invalid ASF Codec List Object: ${message}`);
          }
          for (const codec of codecs) {
            this.codecs.push(codec);
          }
          const audioCodecs = codecs
            .filter(codec => codec.type.audioCodec)
            .map(codec => codec.codecName)
            .join('/');
          this.metadata.setFormat('codec', audioCodecs);
          break;
        }

        case AsfGuid.StreamBitratePropertiesObject.str: {
          if (payloadSize < 2) {
            throw new AsfContentParseError('Truncated Stream Bitrate Properties Object');
          }
          const count = await this.readToken(Token.UINT16_LE);
          if (count * 6 > payloadSize - 2) {
            throw new AsfContentParseError('ASF stream bitrate records exceed object payload');
          }
          for (let index = 0; index < count; ++index) {
            const streamNumber = (await this.readToken(Token.UINT16_LE)) & 0x7f;
            this.streamBitrates.set(streamNumber, await this.readToken(Token.UINT32_LE));
          }
          await this.ignorePayload(payloadSize - 2 - count * 6, 'Stream Bitrate Properties Object');
          break;
        }

        case AsfGuid.PaddingObject.str:
          // ToDo: register bytes pad
          await this.ignorePayload(payloadSize, 'Padding Object');
          break;

        default:
          this.metadata.addWarning(`Ignore ASF-Object-GUID: ${header.objectId.str}`);
          await this.ignorePayload(payloadSize, `object ${header.objectId.str}`);
      }
      remainingHeaderSize -= header.objectSize;
    }
    if (remainingHeaderSize !== 0) {
      throw new AsfContentParseError(
        `ASF header child objects leave ${remainingHeaderSize} payload byte(s) unaccounted`
      );
    }
  }

  private async addTags(tags: ITag[]): Promise<void> {
    // MIME detection may suspend picture normalization; preserve the source order.
    for (const { id, value } of tags) {
      await this.metadata.addTag(headerType, id, value);
    }
  }

  private async readObjectHeader(
    remainingSize: number,
    containerType: 'header' | 'extension'
  ): Promise<{
    header: AsfObject.IAsfObjectHeader;
    payloadSize: number;
  }> {
    if (remainingSize < AsfObject.HeaderObjectToken.len) {
      throw new AsfContentParseError(
        `Insufficient ASF ${containerType} data for an object header: ${remainingSize} bytes`
      );
    }
    const header = await this.readToken<AsfObject.IAsfObjectHeader>(AsfObject.HeaderObjectToken);
    if (header.objectSize > remainingSize) {
      throw new AsfContentParseError(
        `ASF ${containerType} object size ${header.objectSize} exceeds remaining ${containerType} payload size ${remainingSize}`
      );
    }
    return {
      header,
      payloadSize: this.validatePayloadAvailability(header, `${containerType} object`)
    };
  }

  private validatePayloadAvailability(header: AsfObject.IAsfObjectHeader, objectType: string): number {
    const payloadSize = header.objectSize - AsfObject.HeaderObjectToken.len;
    const fileSize = this.tokenizer.fileInfo.size;
    if (fileSize !== undefined) {
      const available = fileSize - this.tokenizer.position;
      if (payloadSize > available) {
        throw new AsfContentParseError(
          `ASF ${objectType} payload size ${payloadSize} exceeds available input size ${available}`
        );
      }
    }
    return payloadSize;
  }

  private validateAllocationSize(payloadSize: number, objectType: string): void {
    validateAllocation(payloadSize, this.options, message => new AsfContentParseError(`ASF ${objectType}: ${message}`));
  }

  private async ignorePayload(payloadSize: number, objectType: string): Promise<void> {
    let ignored: number;
    try {
      ignored = await this.tokenizer.ignore(payloadSize);
    } catch (error) {
      if (error instanceof EndOfStreamError) {
        throw new AsfContentParseError(`Unexpected end of ASF ${objectType}`);
      }
      throw error;
    }
    if (ignored !== payloadSize) {
      throw new AsfContentParseError(`Unexpected end of ASF ${objectType}; missing ${payloadSize - ignored} bytes`);
    }
  }

  private async parseExtensionObject(extensionSize: number): Promise<void> {
    while (extensionSize > 0) {
      const { header, payloadSize } = await this.readObjectHeader(extensionSize, 'extension');
      // Parse data part of the ASF Object
      switch (header.objectId.str) {
        case AsfObject.ExtendedStreamPropertiesObjectState.guid.str: {
          // 4.1
          this.validateAllocationSize(payloadSize, 'Extended Stream Properties Object');
          const extended = await this.readToken<AsfObject.IExtendedStreamPropertiesObject>(
            new AsfObject.ExtendedStreamPropertiesObjectState(header)
          );
          this.extendedStreams.set(extended.streamNumber, extended);
          if (extended.streamPropertiesObject) {
            const stream = extended.streamPropertiesObject;
            this.streams.set(stream.streamNumber, stream);
            this.metadata.setFormat('container', `ASF/${stream.streamType}`);
          }
          break;
        }

        case AsfObject.LanguageListObjectState.guid.str:
          // 4.6
          this.validateAllocationSize(payloadSize, 'Language List Object');
          this.languages = await this.readToken<string[]>(new AsfObject.LanguageListObjectState(header));
          break;

        case AsfObject.MetadataObjectState.guid.str: {
          // 4.7
          this.validateAllocationSize(payloadSize, 'Metadata Object');
          const moTags = await this.readToken<ITag[]>(new AsfObject.MetadataObjectState(header));
          await this.addTags(moTags);
          break;
        }

        case AsfObject.MetadataLibraryObjectState.guid.str: {
          // 4.8
          this.validateAllocationSize(payloadSize, 'Metadata Library Object');
          // It precedes the description objects, but holds the further values of an attribute with several values
          const mlTags = await this.readToken<ITag[]>(new AsfObject.MetadataLibraryObjectState(header));
          const limit = getMaxTotalEntries(this.options);
          for (const tag of mlTags) {
            if (!isListValue(tag)) {
              await this.addTags([tag]);
              continue;
            }
            // The collector counts these when they are added, which is after all objects are read
            if (this.libraryTags.length >= limit) {
              throw new AsfContentParseError(`Metadata Library entry count exceeds limit ${limit}`);
            }
            this.libraryTags.push(tag);
          }
          break;
        }

        case AsfGuid.PaddingObject.str:
          // ToDo: register bytes pad
          await this.ignorePayload(payloadSize, 'extension Padding Object');
          break;

        case AsfGuid.CompatibilityObject.str:
          await this.ignorePayload(payloadSize, 'Compatibility Object');
          break;

        case AsfGuid.ASF_Index_Placeholder_Object.str:
          await this.ignorePayload(payloadSize, 'Index Placeholder Object');
          break;

        default:
          this.metadata.addWarning(`Ignore ASF-Object-GUID: ${header.objectId.str}`);
          // console.log("Ignore ASF-Object-GUID: %s", header.objectId.str);
          await this.ignorePayload(payloadSize, `extension object ${header.objectId.str}`);
          break;
      }
      extensionSize -= header.objectSize;
    }
  }
}
