import { type MediaType, parse as mimeTypeParse } from 'media-typer';
import { createDebug } from 'obug';
import { EndOfStreamError, type ITokenizer, isRandomAccessTokenizer } from 'strtok3';
import { aiffParserLoader } from './aiff/AiffLoader.js';
import { amrParserLoader } from './amr/AmrLoader.js';
import { apeParserLoader, apeTagLoader } from './apev2/Apev2Loader.js';
import { asfParserLoader } from './asf/AsfLoader.js';
import { cafParserLoader } from './caf/CafLoader.js';
import { getMaxChapterCount, getMaxMemoryAllocation, getMaxMetadataEntries } from './common/Allocation.js';
import { detectMediaType, skipPostId3Zeros } from './common/MediaFileType.js';
import { type INativeMetadataCollector, MetadataCollector } from './common/MetadataCollector.js';
import { createAudioTrackInfo, finalizeContainerInfo } from './common/TrackInfo.js';
import { scanAppendingHeaders } from './core.js';
import { dsdiffParserLoader } from './dsdiff/DsdiffLoader.js';
import { dsfParserLoader } from './dsf/DsfLoader.js';
import { flacParserLoader } from './flac/FlacLoader.js';
import { id3v2TagLoader } from './id3v2/ID3v2Loader.js';
import type { ID3v2Parser } from './id3v2/ID3v2Parser.js';
import { matroskaParserLoader } from './matroska/MatroskaLoader.js';
import { mp4ParserLoader } from './mp4/Mp4Loader.js';
import { mpegParserLoader } from './mpeg/MpegLoader.js';
import { musepackParserLoader } from './musepack/MusepackLoader.js';
import { oggParserLoader } from './ogg/OggLoader.js';
import { CouldNotDetermineFileTypeError } from './ParseError.js';
import { type IAudioMetadata, type IOptions, type IPrivateOptions, type ParserType, TrackType } from './type.js';
import { riffParserLoader } from './wav/WaveLoader.js';
import { wavpackParserLoader } from './wavpack/WavPackLoader.js';

const debug = createDebug('music-metadata:parser:factory');

export interface IParserLoader {
  /**
   * Returns a list of supported file extensions
   */
  extensions: string[];

  mimeTypes: string[];

  parserType: ParserType;
  leadingHeader?: boolean;

  /**
   * Lazy load the parser implementation class.
   */
  load(): Promise<new (metadata: INativeMetadataCollector, tokenizer: ITokenizer, options: IOptions) => ITokenParser>;
}

export interface ITokenParser {
  /**
   * Parse audio track.
   * Called after init(...).
   * @returns Promise
   */
  parse(): Promise<void>;
}

interface IContentType extends MediaType {
  parameters: { [id: string]: string };
}

/** A token of RFC 9110, section 5.6.2 */
const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
/** A parameter of RFC 9110, section 5.6.6: `; name=value`, the value a token or a quoted string; it can be empty */
/** A quoted string of RFC 9110, section 5.6.4: text without control characters, `"` and `\` only escaped */
const quotedString = '"(?:[\\t !#-\\[\\]-~\\x80-\\xff]|\\\\[\\t -~\\x80-\\xff])*"';
const parameterRegex = new RegExp(`^[ \\t]*;[ \\t]*(?:(${token})=(${token}|${quotedString}))?`);

/**
 * Parse an HTTP Content-Type header value (RFC 9110, section 8.3)
 * @param contentType e.g. `text/html; charset="utf-8"`
 * @throws TypeError for an invalid value
 */
export function parseHttpContentType(contentType: string): IContentType {
  const separator = contentType.indexOf(';');
  const mime = mimeTypeParse((separator < 0 ? contentType : contentType.slice(0, separator)).trim());
  const parameters: { [id: string]: string } = Object.create(null);
  let rest = separator < 0 ? '' : contentType.slice(separator).trimEnd();
  while (rest.length > 0) {
    const match = parameterRegex.exec(rest);
    if (!match) {
      throw new TypeError('invalid parameter format');
    }
    const [, name, value] = match;
    if (name !== undefined) {
      parameters[name.toLowerCase()] = value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value;
    }
    rest = rest.slice(match[0].length);
  }
  return {
    type: mime.type,
    subtype: mime.subtype,
    suffix: mime.suffix,
    parameters
  };
}

export class ParserFactory {
  parsers: IParserLoader[] = [];

  constructor() {
    [
      id3v2TagLoader,
      apeTagLoader,
      flacParserLoader,
      mpegParserLoader,
      apeParserLoader,
      mp4ParserLoader,
      matroskaParserLoader,
      riffParserLoader,
      oggParserLoader,
      asfParserLoader,
      aiffParserLoader,
      wavpackParserLoader,
      musepackParserLoader,
      dsfParserLoader,
      dsdiffParserLoader,
      cafParserLoader,
      amrParserLoader
    ].forEach(parser => {
      this.registerParser(parser);
    });
  }

  registerParser(parser: IParserLoader): void {
    this.parsers.push(parser);
  }

  async parse(tokenizer: ITokenizer, options: IOptions = {}): Promise<IAudioMetadata> {
    const { signal } = options;
    if (!signal) {
      return this.parseMetadata(tokenizer, options);
    }
    signal.throwIfAborted();
    const onAbort = () => {
      // A failing abort must not hide the reason of the signal
      tokenizer.abort().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.parseMetadata(tokenizer, options);
    } finally {
      signal.removeEventListener('abort', onAbort);
      // Also when a parser took the aborted read as damaged content, and returned what it had read
      signal.throwIfAborted();
    }
  }

  private async parseMetadata(tokenizer: ITokenizer, options: IOptions): Promise<IAudioMetadata> {
    // Trailer discovery belongs to this input, even when callers reuse their options.
    const opts: IPrivateOptions = { ...options };
    const maxBufferSize = getMaxMemoryAllocation(opts);
    getMaxMetadataEntries(opts);
    getMaxChapterCount(opts);
    const metadata = new MetadataCollector(opts);
    let parsedHeader = false;
    let parsedId3 = false;
    // Reads successive ID3v2 tags, which are added together
    let id3v2Parser: ID3v2Parser | undefined;
    const addId3v2Tags = async () => {
      await id3v2Parser?.addTags();
      id3v2Parser = undefined;
    };
    let detected = await detectMediaType(tokenizer, maxBufferSize);
    while (true) {
      if (!detected && parsedHeader) {
        break;
      }
      const loader = detected?.type
        ? this.findLoaderForParserType(detected.type)
        : this.findFallbackLoader(tokenizer, detected?.fallbackType ?? (parsedId3 ? 'mpeg' : undefined));
      if (!loader) {
        throw new CouldNotDetermineFileTypeError('Failed to determine audio format');
      }

      if (!loader.leadingHeader && loader.parserType !== 'ogg' && isRandomAccessTokenizer(tokenizer)) {
        await scanAppendingHeaders(tokenizer, opts);
      }
      if (loader.parserType === 'id3v2') {
        id3v2Parser ??= new (await id3v2TagLoader.load())(metadata, tokenizer, opts);
        try {
          await id3v2Parser.readTag();
        } catch (error) {
          if (error instanceof EndOfStreamError) {
            break;
          }
          throw error;
        }
      } else {
        await addId3v2Tags();
        const Parser = await loader.load();
        await new Parser(metadata, tokenizer, opts).parse();
      }
      if (!loader.leadingHeader) {
        break;
      }
      parsedHeader = true;
      detected = await detectMediaType(tokenizer, maxBufferSize);
      if (loader.parserType === 'id3v2') {
        parsedId3 = true;
        if (detected && !detected.type) {
          const position = tokenizer.position;
          await skipPostId3Zeros(tokenizer);
          if (tokenizer.position !== position) {
            detected = await detectMediaType(tokenizer, maxBufferSize);
          }
        }
      }
    }
    await addId3v2Tags();
    // Audio-only parsers describe their single stream through the format fields.
    // Container parsers supply their own tracks; never copy aggregate fields to them.
    if (metadata.format.trackInfo.length === 0 && metadata.format.hasAudio === true) {
      metadata.addStreamInfo(createAudioTrackInfo(metadata.format));
    }
    if (metadata.format.trackInfo) {
      if (metadata.format.hasAudio === undefined) {
        metadata.setFormat('hasAudio', !!metadata.format.trackInfo.find(track => track.type === TrackType.audio));
      }
      if (metadata.format.hasVideo === undefined) {
        metadata.setFormat('hasVideo', !!metadata.format.trackInfo.find(track => track.type === TrackType.video));
      }
    }
    finalizeContainerInfo(metadata, tokenizer.fileInfo.size);
    return metadata.toCommonMetadata();
  }

  private findFallbackLoader(tokenizer: ITokenizer, fallbackType?: ParserType): IParserLoader | undefined {
    const { mimeType, path } = tokenizer.fileInfo;
    const hint = (mimeType && this.findLoaderForContentType(mimeType)) || this.findLoaderForExtension(path);
    if (hint) {
      return hint;
    }
    // Use the signature-derived fallback when no format hint matches.
    return fallbackType && this.findLoaderForParserType(fallbackType);
  }

  private findLoaderForParserType(type: IParserLoader['parserType']): IParserLoader | undefined {
    const parserType = type === 'adts' ? 'mpeg' : type;
    return this.parsers.find(loader => loader.parserType === parserType);
  }

  /**
   * @param filePath - Path, filename or extension to audio file
   * @return Parser submodule name
   */
  findLoaderForExtension(filePath: string | undefined): IParserLoader | undefined {
    if (!filePath) {
      return;
    }

    const extension = (getExtension(filePath) || `.${filePath}`).toLowerCase();

    return this.parsers.find(parser => parser.extensions.includes(extension));
  }

  findLoaderForContentType(httpContentType: string): IParserLoader | undefined {
    let mime: IContentType;
    if (!httpContentType) {
      return;
    }
    try {
      mime = parseHttpContentType(httpContentType);
    } catch (_err) {
      debug(`Invalid HTTP Content-Type header value: ${httpContentType}`);
      return;
    }

    const subType = mime.subtype.replace(/^x-/, '');
    const mediaType = `${mime.type}/${subType}${mime.suffix ? `+${mime.suffix}` : ''}`;
    return this.parsers.find(parser => parser.mimeTypes.includes(mediaType));
  }

  public getSupportedMimeTypes(): string[] {
    const mimeTypeSet = new Set<string>();
    this.parsers.forEach(loader => {
      loader.mimeTypes.forEach(mimeType => {
        mimeTypeSet.add(mimeType);
        mimeTypeSet.add(mimeType.replace('/', '/x-'));
      });
    });
    return Array.from(mimeTypeSet);
  }
}

function getExtension(fname: string): string {
  const i = fname.lastIndexOf('.');
  return i === -1 ? '' : fname.substring(i);
}
