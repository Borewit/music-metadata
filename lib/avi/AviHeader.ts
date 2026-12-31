import * as Token from 'token-types';
import { getVideoCodecByFourCc } from '../common/VideoFourCc.js';
import { type ITrackInfo, TrackType } from '../type.js';
import * as WaveChunk from '../wav/WaveChunk.js';

/**
 * Audio Video Interleave (AVI) header list, `RIFF/AVI /LIST/hdrl`
 *
 * Ref:
 * - https://learn.microsoft.com/en-us/windows/win32/directshow/avi-riff-file-reference
 * - OpenDML AVI File Format Extensions, version 1.02
 */
export interface IAviHeader {
  /** Presentation duration in seconds: the longest of the main header and the streams */
  duration?: number;
  tracks: ITrackInfo[];
}

const chunkHeaderLength = 8;
const streamHeaderLength = 36;
const bitmapInfoHeaderLength = 20;
const waveFormatLength = 16;

const fourCc = new Token.StringType(4, 'latin1');

interface IChunk {
  id: string;
  /** Offset of the chunk data */
  offset: number;
  size: number;
}

/** Chunks which fit completely in the given range */
function* readChunks(data: Uint8Array, offset: number, end: number): Generator<IChunk> {
  while (offset + chunkHeaderLength <= end) {
    const size = Token.UINT32_LE.get(data, offset + 4);
    const chunk = { id: fourCc.get(data, offset), offset: offset + chunkHeaderLength, size };
    offset = chunk.offset + size + (size & 1);
    if (chunk.offset + size > end) {
      return;
    }
    yield chunk;
  }
}

const isList = (data: Uint8Array, chunk: IChunk, type: string): boolean =>
  chunk.id === 'LIST' && chunk.size >= 4 && fourCc.get(data, chunk.offset) === type;

function positive(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Stream list, `LIST/strl`: the stream header `strh`, followed by its format `strf`
 */
function parseStream(data: Uint8Array, list: IChunk): { track: ITrackInfo; end?: number } | undefined {
  let track: ITrackInfo | undefined;
  let end: number | undefined;
  for (const chunk of readChunks(data, list.offset + 4, list.offset + list.size)) {
    const { offset, size } = chunk;
    switch (chunk.id) {
      case 'strh': {
        if (size < streamHeaderLength) {
          return;
        }
        const streamType = fourCc.get(data, offset);
        const type = streamType === 'vids' ? TrackType.video : streamType === 'auds' ? TrackType.audio : undefined;
        if (type === undefined) {
          return; // Text and MIDI streams are not reported
        }
        track = { type };
        // The stream runs at dwRate / dwScale units per second, and is dwLength units long
        const scale = Token.UINT32_LE.get(data, offset + 20);
        const rate = Token.UINT32_LE.get(data, offset + 24);
        const length = Token.UINT32_LE.get(data, offset + 32);
        const duration = positive((length * scale) / rate);
        if (duration !== undefined) {
          track.duration = duration;
          // dwStart delays the stream
          end = ((Token.UINT32_LE.get(data, offset + 28) + length) * scale) / rate;
        }
        if (type === TrackType.video) {
          track.video = {};
          const frameRate = positive(rate / scale);
          if (frameRate !== undefined) {
            track.video.frameRate = frameRate;
          }
        }
        break;
      }
      case 'strf':
        if (track?.video && size >= bitmapInfoHeaderLength) {
          // BITMAPINFOHEADER: a negative height marks a top-down bitmap
          track.video.pixelWidth = Math.abs(Token.INT32_LE.get(data, offset + 4));
          track.video.pixelHeight = Math.abs(Token.INT32_LE.get(data, offset + 8));
          const compression = fourCc.get(data, offset + 16);
          if (/^[\x20-\x7e]{4}$/.test(compression)) {
            track.codecId = compression;
            track.codecName = compression.trim();
            const name = getVideoCodecByFourCc(compression);
            track.codec = { ...(name ? { name } : {}), id: compression };
          }
        } else if (track?.type === TrackType.audio && size >= waveFormatLength) {
          const format = new WaveChunk.Format({ chunkID: chunk.id, chunkSize: size }).get(data, offset);
          track.codecId = WaveChunk.getWaveCodecId(format.wFormatTag);
          track.codecName = WaveChunk.waveFormats[format.wFormatTag]?.name ?? `non-PCM (${format.wFormatTag})`;
          const name = WaveChunk.getWaveCodec(format.wFormatTag, format.wBitsPerSample);
          track.codec = { ...(name ? { name } : {}), id: track.codecId };
          track.lossless = WaveChunk.isLosslessWaveFormat(format.wFormatTag);
          track.bitrate = format.nAvgBytesPerSec * 8;
          track.audio = { samplingFrequency: format.nSamplesPerSec, channels: format.nChannels };
          const bitDepth = WaveChunk.getBitsPerSample(format);
          if (bitDepth > 0) {
            track.audio.bitDepth = bitDepth;
          }
        }
        break;
      case 'strn':
        if (track) {
          const name = new Token.StringType(size, 'latin1').get(data, offset).split('\0', 1)[0];
          if (name) {
            track.name = name;
          }
        }
        break;
    }
  }
  return track && { track, end };
}

/**
 * @param data Content of `LIST/hdrl`, following the list type
 */
export function parseAviHeader(data: Uint8Array): IAviHeader {
  const tracks: ITrackInfo[] = [];
  let microSecPerFrame = 0;
  let totalFrames = 0;
  let streamNumber = 0;
  let streamEnd = 0;
  for (const chunk of readChunks(data, 0, data.length)) {
    if (chunk.id === 'avih' && chunk.size >= 20) {
      microSecPerFrame = Token.UINT32_LE.get(data, chunk.offset);
      // Counts the frames of the first RIFF chunk only
      totalFrames = Math.max(totalFrames, Token.UINT32_LE.get(data, chunk.offset + 16));
    } else if (isList(data, chunk, 'strl')) {
      const stream = parseStream(data, chunk);
      if (stream) {
        stream.track.id = streamNumber;
        tracks.push(stream.track);
        streamEnd = Math.max(streamEnd, stream.end ?? 0);
      }
      ++streamNumber;
    } else if (isList(data, chunk, 'odml')) {
      // OpenDML: the frames of all RIFF chunks of the file
      for (const extended of readChunks(data, chunk.offset + 4, chunk.offset + chunk.size)) {
        if (extended.id === 'dmlh' && extended.size >= 4) {
          totalFrames = Math.max(totalFrames, Token.UINT32_LE.get(data, extended.offset));
        }
      }
    }
  }
  const header: IAviHeader = { tracks };
  const duration = positive(Math.max((totalFrames * microSecPerFrame) / 1e6, streamEnd));
  if (duration !== undefined) {
    header.duration = duration;
  }
  return header;
}
