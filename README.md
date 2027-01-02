[![CI](https://github.com/Borewit/music-metadata/actions/workflows/ci.yml/badge.svg)](https://github.com/Borewit/music-metadata/actions/workflows/ci.yml)
[![NPM version](https://img.shields.io/npm/v/music-metadata.svg)](https://npmjs.org/package/music-metadata)
[![npm downloads](https://img.shields.io/npm/dm/music-metadata.svg)](https://npmcharts.com/compare/music-metadata?start=600&interval=7)
[![codecov](https://codecov.io/gh/Borewit/music-metadata/branch/master/graph/badge.svg)](https://codecov.io/gh/Borewit/music-metadata)
[![CodeQL](https://github.com/Borewit/music-metadata/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/Borewit/music-metadata/actions/workflows/codeql-analysis.yml)
[![Socket Badge](https://badge.socket.dev/npm/package/music-metadata/latest)](https://socket.dev/npm/package/music-metadata)

# music-metadata

**Read and write audio metadata in Node.js and browsers.**

<img src="image/logo-music-metadata.jpg" width="60%" style="display: block; margin: auto;" alt="logo">

`music-metadata` extracts tags, cover art and audio properties from files, streams,
buffers and Blobs in Node.js and browsers. Read common fields or native tags, and
edit tags and cover art in supported formats without re-encoding audio.

[Features](#features) · [Compatibility](#compatibility) · [Sponsoring](#sponsoring) · [Installation](#installation) · [Reading API](#reading-metadata) · [Parsing options](#ioptions-interface) · [Writing API](#writing-metadata) · [FAQ](#frequently-asked-questions)

## Features

The API is promise-based and includes TypeScript types. Audio properties include
duration, codec, [bitrate](https://wikipedia.org/wiki/Bit_rate), sample rate,
[bit depth](https://wikipedia.org/wiki/Audio_bit_depth), track information and
encoding profile (e.g. [CBR](https://en.wikipedia.org/wiki/Constant_bitrate), V0, V2).
See [audio properties](#metadataformat) for details. Custom tokenizers are also
supported.

Native tags map to common fields in `metadata.common`: APEv2 `Title`, Vorbis
`TITLE` and ID3v2 `TIT2` all become [`title`](https://borewit.github.io/music-metadata/doc/mapping/#title). Writers map common fields back to the
file's conventional tag format. Legacy tags remain readable; new tags use current
formats. Update files in Node.js or return new buffers in Node.js and browsers;
see [Writing metadata](#writing-metadata) for supported formats.

![MediaFile reads native tags into common fields and saves those fields to the same audio file](./image/metadata-flow.svg)

### Supported formats

![Logos of the audio formats music-metadata supports](./image/supported-formats.svg)

| Format                                                                                                                                                                                                                                                   | File extensions                                                        | Tags read                           | Tags written                | Chapters                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------- | --------------------------- | ------------------------ |
| [MP3](https://wikipedia.org/wiki/MP3), MPEG audio layer 1, 2 and 3                                                                                                                                                                                       | `mp3`, `mp2`, `mp1`, `m2a`                                             | ID3v1, ID3v2, APEv2                 | ID3v2                       | read, write              |
| [AAC](https://en.wikipedia.org/wiki/Advanced_Audio_Coding), ADTS stream                                                                                                                                                                                  | `aac`, `aacp`                                                          | ID3v1, ID3v2, APEv2                 | ID3v2                       | read, write              |
| [MPEG-4](https://wikipedia.org/wiki/MPEG-4) and QuickTime                                                                                                                                                                                                | `mp4`, `m4a`, `m4b`, `m4pa`, `m4v`, `m4r`, `3gp`, `mov`, `movie`, `qt` | iTunes                              | iTunes                      | read, write              |
| [FLAC](https://wikipedia.org/wiki/FLAC)                                                                                                                                                                                                                  | `flac`                                                                 | Vorbis comment, ID3v1, ID3v2, APEv2 | Vorbis comment              | read, write              |
| [Ogg](https://en.wikipedia.org/wiki/Ogg) with [Vorbis](https://wikipedia.org/wiki/Ogg_Vorbis), [Opus](https://wikipedia.org/wiki/Opus_(audio_format)), [Speex](https://wikipedia.org/wiki/Speex), FLAC or [Theora](https://en.wikipedia.org/wiki/Theora) | `ogg`, `oga`, `ogv`, `ogm`, `ogx`, `opus`, `spx`                       | Vorbis comment                      | Vorbis comment (audio only) | read, write (audio only) |
| [Matroska](https://wikipedia.org/wiki/Matroska) and [WebM](https://wikipedia.org/wiki/WebM)                                                                                                                                                              | `mka`, `mkv`, `mk3d`, `mks`, `webm`                                    | Matroska                            |                             |                          |
| [ASF](https://wikipedia.org/wiki/Advanced_Systems_Format), [WMA](https://wikipedia.org/wiki/Windows_Media_Audio)                                                                                                                                         | `asf`, `wma`, `wmv`                                                    | ASF                                 | ASF (audio only)            |                          |
| [WAV](https://wikipedia.org/wiki/WAV), [BWF](https://en.wikipedia.org/wiki/Broadcast_Wave_Format), RF64, BW64                                                                                                                                            | `wav`, `wave`, `bwf`                                                   | RIFF INFO, ID3v2                    | ID3v2                       | read, write              |
| [AVI](https://wikipedia.org/wiki/Audio_Video_Interleave)                                                                                                                                                                                                 | `avi`                                                                  | RIFF INFO                           |                             |                          |
| [AIFF / AIFF-C](https://wikipedia.org/wiki/Audio_Interchange_File_Format)                                                                                                                                                                                | `aif`, `aiff`, `aifc`                                                  | AIFF, ID3v2                         |                             | read                     |
| [CAF](https://en.wikipedia.org/wiki/Core_Audio_File_Format)                                                                                                                                                                                              | `caf`, `caff`                                                          | CAF                                 |                             |                          |
| [Monkey's Audio](https://wikipedia.org/wiki/Monkey's_Audio)                                                                                                                                                                                              | `ape`                                                                  | APEv2, ID3v1                        | APEv2                       |                          |
| [WavPack](https://wikipedia.org/wiki/WavPack)                                                                                                                                                                                                            | `wv`, `wvp`                                                            | APEv2, ID3v1                        | APEv2                       |                          |
| [Musepack](https://wikipedia.org/wiki/Musepack) SV7 and SV8                                                                                                                                                                                              | `mpc`                                                                  | APEv2, ID3v1                        | APEv2                       |                          |
| [DSF](https://wikipedia.org/wiki/Direct_Stream_Digital)                                                                                                                                                                                                  | `dsf`                                                                  | ID3v1, ID3v2, APEv2                 |                             | read                     |
| [DSDIFF](https://wikipedia.org/wiki/Direct_Stream_Digital)                                                                                                                                                                                               | `dff`                                                                  | ID3v2                               |                             | read                     |
| [AMR](https://wikipedia.org/wiki/Adaptive_Multi-Rate_audio_codec), AMR-WB                                                                                                                                                                                | `amr`, `awb`                                                           |                                     |                             |                          |

Audio properties are read for every format, also from MP4, Matroska, WebM, AVI, ASF and Ogg files with video.
See [Writing metadata](#writing-metadata) for the limits and examples of writing.

### Supported tags

Each tag type links to the common tags it maps to.

| Tag type                                                                                                                          | Name in `metadata.native`       | Found in                                               |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------ |
| [ID3v1, ID3v1.1](https://borewit.github.io/music-metadata/doc/mapping/?formats=ID3v1)                                             | `ID3v1`                         | MP3, AAC, FLAC, DSF, Musepack, Monkey's Audio, WavPack |
| [ID3v2.2, ID3v2.3, ID3v2.4, with chapters](https://borewit.github.io/music-metadata/doc/mapping/?formats=ID3v2.2,ID3v2.3,ID3v2.4) | `ID3v2.2`, `ID3v2.3`, `ID3v2.4` | MP3, AAC, WAV, AIFF, DSF, DSDIFF, FLAC                 |
| [Vorbis comment](https://borewit.github.io/music-metadata/doc/mapping/?formats=vorbis)                                            | `vorbis`                        | FLAC, Ogg                                              |
| [iTunes](https://borewit.github.io/music-metadata/doc/mapping/?formats=iTunes)                                                    | `iTunes`                        | MP4, M4A, M4B                                          |
| [APEv2](https://borewit.github.io/music-metadata/doc/mapping/?formats=APEv2)                                                      | `APEv2`                         | Monkey's Audio, WavPack, Musepack, MP3, AAC, FLAC, DSF |
| [ASF](https://borewit.github.io/music-metadata/doc/mapping/?formats=asf)                                                          | `asf`                           | WMA, WMV, ASF                                          |
| [Matroska](https://borewit.github.io/music-metadata/doc/mapping/?formats=matroska)                                                | `matroska`                      | Matroska, WebM                                         |
| [RIFF INFO](https://borewit.github.io/music-metadata/doc/mapping/?formats=exif)                                                   | `exif`                          | WAV, AVI                                               |
| [AIFF text chunks](https://borewit.github.io/music-metadata/doc/mapping/?formats=AIFF)                                            | `AIFF`                          | AIFF, AIFF-C                                           |
| [CAF information](https://borewit.github.io/music-metadata/doc/mapping/?formats=CAF)                                              | `CAF`                           | CAF                                                    |

Supported lyric formats:

- [LRC](https://en.wikipedia.org/wiki/LRC_(file_format))
- Synchronized lyrics (SLT, SYLT)
- Unsynchronized lyrics (USLT)

Also reads [MusicBrainz](https://musicbrainz.org/) tags written by
[Picard](https://picard.musicbrainz.org/) and
[ReplayGain](https://wiki.hydrogenaud.io/index.php?title=ReplayGain) tags.

## Compatibility

- **Node.js:** Requires [Node.js ≥ 20](https://nodejs.org/en/about/previous-releases).
- **Browsers:** Use a module bundler.
  [File-system functions](#nodejs-specific-functions) are Node.js-only; buffer, Blob and web-stream [reading functions](#cross-platform-functions) are cross-platform.
- **Modules:** [ESM](https://gist.github.com/sindresorhus/a39789f98801d908bbc7ff3ecc99d99c) since version 8.
  See [CommonJS backward compatibility](#commonjs-backward-compatibility) in the FAQ.
- **JavaScript target:** [ECMAScript 2023 (14th Edition)](https://262.ecma-international.org/14.0/).

## Online demos

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="https://audio-tag-analyzer.netlify.app/"><img src="https://raw.githubusercontent.com/Borewit/audio-tag-analyzer-vite/master/public/favicon.svg" width="80" height="80" alt=""><br><b>Audio Tag Analyzer</b></a><br>
      Explore your audio files<br>
      <sub><a href="https://github.com/Borewit/audio-tag-analyzer-vite">Source code</a></sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://webamp.org/"><img src="https://raw.githubusercontent.com/captbaritone/webamp/c7a282c1fd0a7440d79efb39a598fd1445d9c536/packages/webamp-demo/images/manifest/icon.svg" width="80" height="80" alt=""><br><b>Webamp</b></a><br>
      Winamp 2 in your browser<br>
      <sub><a href="https://github.com/captbaritone/webamp">Source code</a></sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://icy-radio-stream-player.netlify.app/"><img src="image/demo-icy-radio.svg" width="80" height="80" alt=""><br><b>ICY Radio Stream Player</b></a><br>
      Radio with live track titles<br>
      <sub><a href="https://github.com/Borewit/icy-radio-stream-player">Source code</a></sub>
    </td>
  </tr>
</table>

See [projects using music-metadata](https://github.com/Borewit/music-metadata/network/dependents).

## Sponsoring

Support maintenance and development by
[sponsoring Borewit on GitHub](https://github.com/sponsors/Borewit) or buying me a coffee:

<a href="https://www.buymeacoffee.com/borewit" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/default-orange.png" alt="Buy me A coffee" height="41" width="174"></a>

<div align="center">
  <h2>Sponsors</h2>
  <br />
  <a href="https://coderabbit.link/borewit">
    <img src="image/coderabbit.svg" alt="CodeRabbit" width="360" />
  </a>
  <br />
  <p>Code reviews powered by CodeRabbit</p>
</div>

## Installation

```bash
npm install music-metadata
```

Or with Yarn:

```bash
yarn add music-metadata
```

## API Documentation

### Reading metadata

Choose a function based on your input:

| Input                            | Function                                             | Environment              |
| -------------------------------- | ---------------------------------------------------- | ------------------------ |
| File path                        | [`parseFile`](#parsefile-function)                   | Node.js                  |
| Node.js `Readable` stream        | [`parseStream`](#parsestream-function)               | Node.js                  |
| Web `ReadableStream`             | [`parseWebStream`](#parsewebstream-function)         | Node.js and browsers     |
| `Blob` or `File`                 | [`parseBlob`](#parseblob-function)                   | Node.js and browsers     |
| `Uint8Array` or Node.js `Buffer` | [`parseBuffer`](#parsebuffer-function)               | Node.js and browsers     |
| Custom `ITokenizer`              | [`parseFromTokenizer`](#parsefromtokenizer-function) | Depends on the tokenizer |

All parsing functions return a [`Promise<IAudioMetadata>`](#iaudiometadata-interface)
with [common tags](#metadatacommon), [native tags](#metadatanativetyped),
[audio properties](#metadataformat) and parsing warnings.
See [`IOptions`](#ioptions-interface) for parsing options and
[Handling Parse Errors](#handling-parse-errors) for error handling.

The optional `fileInfo` argument accepts a [MIME type](https://developer.mozilla.org/en-US/docs/Web/HTTP/Basics_of_HTTP/MIME_types)
string or an `IFileInfo` object with optional `mimeType`, `size` (bytes) and `path` (filename).
The parser detects the format from the content, falling back to the MIME type and
then the filename extension when needed. Pass the size when known; some streamed
formats need it to calculate duration.

> [!NOTE]
> File access in Node.js is generally faster than streaming because the parser can seek without reading intermediate data.

#### Node.js specific functions

These functions are available only in Node.js.

##### `parseFile` function

Reads metadata from a local audio file.

```ts
parseFile(filePath: string, options?: IOptions): Promise<IAudioMetadata>
```

`filePath` must resolve to a regular file; symlinks are supported. Directories,
FIFOs (named pipes) and other non-regular objects reject with `NotRegularFileError`
from `strtok3`.
FIFOs are rejected without waiting for a writer. Use [`parseStream()`](#parsestream-function)
for streamed audio or [parseBlob](#parseblob-function) for browser
[File](https://developer.mozilla.org/en-US/docs/Web/API/File) objects.

```js
import { parseFile } from 'music-metadata';
import { inspect } from 'node:util';

(async () => {
  try {
    const filePath = "test/samples/mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3";
    const metadata = await parseFile(filePath);

    console.log(inspect(metadata, { showHidden: false, depth: null }));
  } catch (error) {
    console.error('Error parsing metadata:', error.message);
  }
})();
```

##### `parseStream` function

Reads metadata from a Node.js [`Readable`](https://nodejs.org/api/stream.html#class-streamreadable) stream.

```ts
parseStream(stream: Readable, fileInfo?: IFileInfo | string, options?: IOptions): Promise<IAudioMetadata>
```

```js
import { parseStream } from 'music-metadata';
import { createReadStream } from 'fs';

(async () => {
  try {
    const audioStream = createReadStream('path/to/audio/file.mp3');

    const metadata = await parseStream(audioStream, { mimeType: 'audio/mpeg' });

    console.log(metadata);
  } catch (error) {
    console.error('Error parsing metadata:', error.message);
  }
})();
```

#### Cross-platform functions

These functions work in Node.js and browsers.
Custom tokenizers may have their own platform requirements.

##### `parseWebStream` function

Reads metadata from a web [ReadableStream](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/ReadableStream)
of `Uint8Array` chunks, such as a `fetch` response body.

```ts
parseWebStream(webStream: ReadableStream<Uint8Array>, fileInfo?: IFileInfo | string, options?: IOptions): Promise<IAudioMetadata>
```

```js
import { parseWebStream } from 'music-metadata';

(async () => {
  try {
    const response = await fetch(
      'https://github.com/Borewit/test-audio/raw/refs/heads/master/Various%20Artists%20-%202008%20-%20netBloc%20Vol%2013%20-%20Color%20in%20a%20World%20of%20Monochrome%20%5BAAC-40%5D/1.02.%20Solid%20Ground.m4a'
    );

    const contentLength = response.headers.get('Content-Length');
    const size = contentLength ? parseInt(contentLength, 10) : undefined;

    const metadata = await parseWebStream(response.body, {
      mimeType: response.headers.get('Content-Type'),
      size // Pass the content length when available
    });

    console.log(metadata);
  } catch (error) {
    console.error('Error parsing metadata:', error.message);
  }
})();
```

Pass the [`fetch`](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API) response body directly to `parseWebStream`.

##### `parseBlob` function

Reads metadata from a [Blob](https://developer.mozilla.org/en-US/docs/Web/API/Blob)
or browser `File` using Blob slices.
The Blob's size and MIME type are passed to the parser.

```ts
parseBlob(blob: Blob, options?: IOptions): Promise<IAudioMetadata>
```

```js
import { parseBlob } from 'music-metadata';

(async () => {
  const fileInput = document.querySelector('input[type="file"]');
  const file = fileInput.files[0];

  try {
    const metadata = await parseBlob(file);
    console.log(metadata);
  } catch (error) {
    console.error('Error parsing metadata:', error.message);
  }
})();
```

##### `parseBuffer` function

Reads metadata from audio bytes held in a [Uint8Array](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Uint8Array) or Node.js [Buffer](https://nodejs.org/api/buffer.html).

```ts
parseBuffer(uint8Array: Uint8Array, fileInfo?: IFileInfo | string, options?: IOptions): Promise<IAudioMetadata>
```

```js
import { parseBuffer } from 'music-metadata';
import fs from 'fs';

(async () => {
  const buffer = fs.readFileSync('path/to/audio/file.mp3');

  try {
    const metadata = await parseBuffer(buffer, { mimeType: 'audio/mpeg' });
    console.log(metadata);
  } catch (error) {
    console.error('Error parsing metadata:', error.message);
  }
})();
```

##### `parseFromTokenizer` function

Reads metadata through a [strtok3](https://github.com/Borewit/strtok3) `ITokenizer` for custom data sources, including S3 objects and HTTP range requests.

Use [@tokenizer/http](https://github.com/Borewit/tokenizer-http)
for chunked HTTP(S) reads with [HTTP range requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests).

```ts
parseFromTokenizer(tokenizer: ITokenizer, options?: IOptions): Promise<IAudioMetadata>
```

```js
import { S3Client } from '@aws-sdk/client-s3';
import { makeChunkedTokenizerFromS3 } from '@tokenizer/s3';
import { parseFromTokenizer } from 'music-metadata';

const s3 = new S3Client({ region: 'eu-west-2' });

const tokenizer = await makeChunkedTokenizerFromS3(s3, {
  Bucket: 'music-metadata',
  Key: 'path/to/audio/file.mp3'
});

try {
  const metadata = await parseFromTokenizer(tokenizer);
  console.log(metadata);
} finally {
  await tokenizer.close();
}
```

See [strtok3](https://github.com/Borewit/strtok3) for the `ITokenizer` interface,
and [@tokenizer/s3](https://github.com/Borewit/tokenizer-s3) and the
[AWS SDK for JavaScript](https://aws.amazon.com/sdk-for-javascript/) for S3 access.

#### Handling Parse Errors

Parsing can reject with the library's exported `Error` subclasses or filesystem,
stream and tokenizer errors. In TypeScript, treat caught values as `unknown` and
narrow them before accessing properties. `UnionOfParseErrors` covers only the
library errors, not every possible rejection:

```ts
export type UnionOfParseErrors =
  | CouldNotDetermineFileTypeError
  | UnsupportedFileTypeError
  | UnexpectedFileContentError
  | FieldDecodingError
  | InternalParserError;
```

- `CouldNotDetermineFileTypeError`: The file type could not be detected.
- `UnsupportedFileTypeError`: The detected file type is unsupported.
- `UnexpectedFileContentError`: The content does not match the expected format.
- `FieldDecodingError`: A metadata field could not be decoded.
- `InternalParserError`: An internal parser error occurred.

#### Reduce the bundle size

By default, music-metadata supports every format, and lazy loads the parser it needs.
If your bundle has to be a single file, or your application needs only a few formats,
use `music-metadata/parsers` to include only the parsers you select:

```js
import { createParser, flacParserLoader, mpegParserLoader } from 'music-metadata/parsers';

const { parseBlob } = createParser([mpegParserLoader, flacParserLoader]);

const metadata = await parseBlob(blob);
```

`createParser` returns `parseBlob`, `parseBuffer`, `parseFromTokenizer` and `parseWebStream`,
which work like the functions of the main entry point.
Other functions, such as `getCover`, can still be imported from `music-metadata`.

| Parser                 | Formats                                |
| ---------------------- | -------------------------------------- |
| `aiffParserLoader`     | AIFF, AIFF-C                           |
| `amrParserLoader`      | AMR                                    |
| `apeParserLoader`      | Monkey's Audio                         |
| `asfParserLoader`      | ASF, WMA, WMV                          |
| `cafParserLoader`      | CAF                                    |
| `dsdiffParserLoader`   | DSDIFF                                 |
| `dsfParserLoader`      | DSF                                    |
| `flacParserLoader`     | FLAC                                   |
| `matroskaParserLoader` | Matroska, WebM                         |
| `mp4ParserLoader`      | MP4, M4A, M4B, M4V, MOV, 3GP           |
| `mpegParserLoader`     | MP3, MP2, AAC (ADTS)                   |
| `musepackParserLoader` | Musepack                               |
| `oggParserLoader`      | Ogg: Vorbis, Opus, FLAC, Speex, Theora |
| `riffParserLoader`     | WAV, AVI                               |
| `wavpackParserLoader`  | WavPack                                |

ID3v2 and APEv2 tags at the start of a file are always supported.
A file in a format which is recognized, but of which the parser is not included,
is rejected with an `UnsupportedFileTypeError`.

#### Other functions

##### `orderTags` function

Converts an array of native tags to a dictionary keyed by tag identifier.
Each value is an array of tag values.

```ts
orderTags(nativeTags: ITag[]): INativeTagDict
```

Typed lists retain their value types: ID3 `TIT2` and Vorbis `TITLE` are strings,
`APIC` values are pictures and `MCDI` values are `Uint8Array`s. Known identifiers
are typed for ID3v1, ID3v2.2/2.3/2.4, Vorbis (FLAC/Opus/Speex), APEv2, ASF,
MP4/iTunes, RIFF INFO/BWF (`exif`), Matroska, AIFF and CAF. ASF, APEv2, MP4 and
Matroska allow multiple value types per identifier, which may need narrowing.

Raw `metadata.native` lists retain `unknown` values for backward compatibility;
`orderTags` groups them without inferring types. For typed parsed tags, use
[`metadata.nativeTyped`](#metadatanativetyped). Custom type maps are supported
through the `INativeTag` and `INativeTagDict` generics.

```js
import { parseFile, orderTags } from 'music-metadata';
import { inspect } from 'util';

(async () => {
  try {
    const metadata = await parseFile("../test/samples/mp3/MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.3].V2.mp3");
    const orderedTags = orderTags(metadata.native['ID3v2.3'] ?? []);
    console.log(inspect(orderedTags, { showHidden: false, depth: null }));
  } catch (error) {
    console.error(error.message);
  }
})();
```

##### `lyricsToLrc` and `lrcToLyrics` functions

Convert a lyrics entry, such as an entry of `common.lyrics`, to [LRC](https://en.wikipedia.org/wiki/LRC_(file_format)) text and back.
A translation is a separate entry of `common.lyrics`, with its own `descriptor` or `language`.

```ts
lyricsToLrc(lyrics: ILyricsTag, options?: { wordTimes?: boolean }): string | undefined
lrcToLyrics(lrc: string, options?: { wordTimes?: boolean }): ILyricsTag | undefined
```

`lyricsToLrc` joins words or syllables with their own time, as ID3 `SYLT` may hold, to lines with the time of their first word,
when line breaks mark the lines.
It returns `undefined` for lyrics without timestamps in milliseconds, or which LRC cannot hold;
`lrcToLyrics` returns `undefined` for text without LRC time tags. LRC ID tags, such as `[ar:Artist]`, are not kept.

With `wordTimes: true` the time of each word is kept, as enhanced LRC has it: `[00:01.000]<00:01.000>Strang<00:01.300>ers`.
`lrcToLyrics` then gives an entry per word.
Not every player reads these word time tags.

```js
import { parseFile, lyricsToLrc } from 'music-metadata';

const { common } = await parseFile(filePath);
const lrc = common.lyrics?.[0] ? lyricsToLrc(common.lyrics[0]) : undefined;
```

##### `ratingToStars` function

Converts a normalized rating to 0–5 stars: 0 means unrated, 1 is the lowest rating
and 5 is the highest.

```ts
ratingToStars(rating: number | undefined): number
```

##### `getCover` function

Gets the [cover image](#access-cover-art): the front cover in `common.picture`, or else its first picture.
Without any, it is the cover of a track: from the tags of a track (`track.common.picture`), or else the picture of a video track (`track.video.picture`).

```ts
export function getCover(metadata: Pick<IAudioMetadata, 'common' | 'tracks'>): IPicture | null;
```

```js
import { parseFile, getCover } from 'music-metadata';

(async () => {
  const metadata = await parseFile(filePath);
  const cover = getCover(metadata);
})();
```

##### `getCodecDisplayName` function

Name of a codec to show to a user, with its profile and bitrate mode: `H.265/HEVC`, `AAC LC`, `MP3 MPEG-1 V2`.

```ts
export function getCodecDisplayName(codec: ICodec | undefined): string | undefined;
```

```js
import { parseFile, getCodecDisplayName } from 'music-metadata';

const { format, tracks } = await parseFile('video.mp4');
console.log(getCodecDisplayName(format.audioCodec)); // 'AAC LC'
for (const { codec } of tracks) {
  console.log(getCodecDisplayName(codec)); // 'H.265/HEVC' for the codec named 'hevc'
}
console.log(getCodecDisplayName({ name: format.audioCodec?.name })); // 'AAC': the name of the codec only
```

##### `selectCover` function

Deprecated, use [`getCover`](#getcover-function). Selects a cover from `common.picture` only.

```ts
export function selectCover(pictures?: IPicture[]): IPicture | null;
```

##### `getSupportedMimeTypes` function

Returns supported MIME types, including some unofficial types.
See [Supported formats](#supported-formats) for the supported formats.

#### `IOptions` Interface

- `duration`: `boolean` (default: `false`)

  Allows extra scanning, up to the entire file, to calculate duration when needed.
  [`format.duration`](#metadataformat) may already be available without this option;
  enabling it does not guarantee a result.

  For a chained Ogg file, such as a recorded radio stream, the durations of its parts are added up;
  the tags are those of the first part. For Ogg Vorbis, `format.bitrate` is the average
  bitrate with this option, and the nominal bitrate without.

  For an Ogg file with Theora video, the duration of each track is read from the final pages, without visiting
  the pages in between, when the input can be read at any position (a file, `Blob` or buffer).
  The average bitrate of each track is not given when pages are skipped; set this option to get it.

  For Matroska/WebM, including `MediaRecorder` recordings, missing duration is
  estimated from block timestamps without reading encoded frames. Existing
  duration is preserved; recovered track durations appear in
  [`tracks`](#metadatatracks). Estimates may be approximate;
  a single block without duration information remains unknown.

  For a fragmented MP4 with a fragment index (`mfra`), the duration is read with the index, without visiting
  every fragment, when the input can be read at any position (a file, `Blob` or buffer).
  The bitrate of each track and the video frame rate are not given when fragments are skipped;
  set this option to get them.

- `estimateDuration`: `boolean` (default: `false`)

  With `duration`, estimates the duration of an MPEG audio stream without a VBR
  header where possible, instead of counting all its frames. Enables both
  `estimateCbrDuration` and `estimateVbrDuration`. Applies to a file, `Blob` or
  buffer; the frames of a stream are counted.

  Also takes the duration of an AMR file from its size, and of a fragmented MP4
  from its fragment index, as happens without `duration`.

- `estimateCbrDuration`: `boolean` (default: `false`)

  With `duration`, takes the duration of a constant bitrate MPEG audio stream
  without a VBR header from the file size, instead of counting all its frames,
  as already happens without `duration`. Much faster on large files, but junk or
  damaged data between the frames makes the estimate deviate from the decoded
  duration, typically by a fraction of a second. The bitrate is confirmed in the
  middle of a file, `Blob` or buffer, not of a stream.

- `estimateVbrDuration`: `boolean` (default: `false`)

  With `duration`, estimates the duration of a variable bitrate MPEG audio stream
  without a VBR header from samples spread over the file, instead of counting all
  its frames. Much faster on large files; the estimate is typically within a few
  percent. Applies to a file, `Blob` or buffer; the frames of a stream are counted.

- `signal`: `AbortSignal`

  Stops reading when it is aborted, and rejects with its `reason`:

  ```js
  await parseFile('audio.mp3', { duration: true, signal: AbortSignal.timeout(1000) });
  ```

- `id3v23Separator`: `string` (default: `'/'`)

  Separator of multiple values in an ID3v2.2 or ID3v2.3 text frame, such as two
  artists in `TPE1`. Set it to the separator configured in the tagger, or to `''`
  to keep each value whole, such as "AC/DC". ID3v2.4 values are separated by nulls.

- `includeChapters`: `boolean` (default: `false`)
  Reads MP4 [QuickTime chapter tracks and Nero `chpl` lists](#metadatacommonchapters),
  preferring a usable QuickTime track. Files, buffers and Blobs support either
  `moov`/`mdat` order; forward-only streams require `moov` before the chapter data.
  Also reads the tracks of a FLAC `CUESHEET` block as chapters, if there are no chapter comments.

- `maxChapterCount`: `number` (default: `1000`)

  Maximum chapters returned from QuickTime/Nero MP4, ID3v2, Vorbis comment and FLAC cue sheet lists. Must be a
  positive safe integer; excess chapters are omitted with a warning. MP4 and
  FLAC cue sheet chapters also require `includeChapters: true`.

- `maxMemoryAllocation`: `number` (default: `67108864`, 64 MiB)

  Maximum bytes buffered for one metadata payload, accumulated Ogg packet or
  tokenizer stream lookahead. Must be a positive safe integer. Oversized payloads
  are rejected before allocation; tokenizer allocations and lookahead reject with
  `strtok3.BufferSizeError`.

  The limit applies to the parser's `strtok3` tokenizers, including embedded tags.
  With [`parseFromTokenizer()`](#parsefromtokenizer-function), also set
  `maxBufferSize` when creating the supplied tokenizer. Increase the limit for
  large metadata or cover art, or lower it in memory-constrained environments.
  Skipped audio/video data does not count. All compressed ID3v2 frames of a file
  together may decompress to this size. This is not a total memory cap:
  decoded metadata, retained tags and temporary copies need additional memory.

- `maxMetadataEntries`: `number` (default: `100000`)

  Maximum entries per decoded user metadata list or table. Must be a positive
  safe integer. Independent of `maxMemoryAllocation`; it does not cap process
  memory. All tags of a file together may hold 100000 entries, or
  `maxMetadataEntries` if that is higher.

- `maxWarnings`: `number` (default: `1000`)

  Maximum warnings kept in `quality.warnings`. Must be a positive safe integer.
  Further warnings are omitted, which a final warning tells.

- `mkvUseIndex`: `boolean` (default: `false`)

  Uses Matroska's SeekHead index to skip segment and cluster elements. Experimental:
  metadata absent from the index may be missed; without a SeekHead, it has no effect.

  Useful for large MKV files on network shares with a reliable index. Default
  traversal reads every cluster header, so network latency can dominate even
  though audio/video payloads are skipped.

- `observer`: `(update: IMetadataEvent) => void`:

  Called synchronously after common tags or format properties change. Returned
  promises are not awaited; unchanged primitive format values do not trigger
  callbacks. Keep it lightweight or batch expensive work in your application.

  Throw from the observer to cancel parsing; the parse call rejects with that
  error. For MP4, Matroska and Ogg, `format.hasAudio` and `format.hasVideo` are
  both set once the tracks are known.

- `skipCovers`: `boolean` (default: `false`)

  Skips embedded cover art, and the picture of a video track, to reduce memory use and processing. MP4 JPEG/PNG data
  is skipped before buffering and may exceed `maxMemoryAllocation`; buffered
  metadata remains subject to the limit.

- `skipPostHeaders`: `boolean` (default: `false`)
  Skips the ID3v1, Lyrics3 and APEv2 tags at the end of MPEG, FLAC and DSF files
  when other tags were found, so a stream is not read to its end.
  For Monkey's Audio, WavPack and Musepack, APEv2 tags are still read.
  Only the trailing ID3v1 tag is skipped, and only if other tags were found.
  A Matroska or WebM file is read up to its first Cluster, unless `duration` needs the
  Clusters. Tags and cover art behind the Clusters are read when the source supports
  random access and the SeekHead of the file lists them, and are skipped otherwise.

#### `IAudioMetadata` interface

The returned `IAudioMetadata` object contains:

- [`metadata.format`](#metadataformat): Audio properties.
- [`metadata.common`](#metadatacommon): Normalized tags shared across formats.
- [`metadata.tracks`](#metadatatracks): Individual audio and video tracks, with their own tags, when available.
- `metadata.native`: Original tag arrays, grouped by format.
- [`metadata.nativeTyped`](#metadatanativetyped): Typed dictionaries of the same values, grouped by format and identifier.
- `metadata.quality.warnings`: Non-fatal parsing warnings with a `message` string.

##### `metadata.nativeTyped`

Always present, even when no native tags were found. Known identifiers have
format-specific types; custom identifiers and formats have `unknown` values.
Each entry is an array that preserves duplicates and their order. Missing formats
and identifiers are `undefined`.

```ts
const metadata = await parseFile(filePath);
const titles = metadata.nativeTyped.vorbis?.TITLE; // string[] | undefined
const pictures = metadata.nativeTyped['ID3v2.4']?.APIC; // IPicture[] | undefined
const custom = metadata.nativeTyped.vorbis?.MY_CUSTOM_TAG; // unknown[] | undefined
```

Each access builds a fresh snapshot of the current `native` lists, including in
observer callbacks. Read it once for multiple lookups. Grouping dictionaries and
arrays are new, but pictures, binary data and other objects are shared with
`native`. Changing grouping arrays does not change the raw lists.

`ITypedNativeTags`, `ITypedNativeTagDict`, `INativeAudioMetadata` and
[`IAudioMetadata`](#iaudiometadata-interface) accept custom type maps.
The view does not convert or validate values. Manually constructed metadata and
mocks must also provide the required `nativeTyped` and `tracks` properties.

##### `metadata.format`

Audio properties from `IFormat`; `?` marks optional fields:

- `format.container?: string` Audio encoding format. e.g.: 'flac'
- `format.audioCodec?: ICodec` [Codec](#codec) of the audio: that of the first audio track; in Matroska of the first enabled audio track, a default one first
- `format.videoCodec?: ICodec` [Codec](#codec) of the video: that of the first video track
- `format.codec?: string` Deprecated, use `format.audioCodec`. Codec name, a text which differs per container
- `format.codecProfile?: string` Deprecated, use `profile`, `bitrateMode` and `vbrQuality` of `format.audioCodec`. Codec profile / settings
- `format.tagTypes?: TagType[]` List of tagging formats found in parsed audio file
- `format.duration?: number` How long the file plays, in seconds
- `format.bitrate?: number` Existing audio/container summary bitrate in bits per second
- `format.containerDuration?: number` Duration in seconds as the container states it for the file, or else as its tracks give it; it can differ from `format.duration`
- `format.overallBitrate?: number` Average bitrate of the entire file in bits per second, including container overhead; requires a known file size and presentation duration
- `format.sampleRate?: number` Sampling rate in Samples per second (S/s)
- `format.bitsPerSample?: number` Audio bit depth
- `format.lossless?: boolean` `true` for lossless, `false` for lossy encoding
- `format.numberOfChannels?: number` Number of audio channels
- `format.creationTime?: Date` Track creation time
- `format.modificationTime?: Date` Track modification / tag update time
- `format.trackGain?: number` Track gain in dB
- `format.albumGain?: number` Album gain in dB
- [`format.chapters?: IChapter[]`](#metadataformatchapters) Deprecated alias for `common.chapters`

##### `metadata.format.chapters`

Retained for compatibility with existing readers. Use [`metadata.common.chapters`](#metadatacommonchapters) to read or edit chapter metadata.

##### `metadata.format.trackInfo`

Deprecated, use [`metadata.tracks`](#metadatatracks). Holds the same technical properties, without `common` and `native`,
and `comment`, `description` and `tags` (native tags) of the track instead.

##### `metadata.tracks`

An array of [track](#track) objects for single-stream files and multi-track
containers (MPEG-4, Matroska, ASF, AVI and Ogg), empty when no track information is
available. Use `TrackType` to select audio, video, subtitle or metadata tracks:

```js
import { parseFile, TrackType } from 'music-metadata';

const { format, tracks } = await parseFile('movie.mp4', { duration: true });
const audioTracks = tracks.filter(track => track.type === TrackType.audio);
const videoTracks = tracks.filter(track => track.type === TrackType.video);
for (const track of videoTracks) {
  console.log(track.duration, track.bitrate, track.video?.pixelWidth, track.video?.pixelHeight);
  console.log(track.video?.frameRate, track.common.title);
}
console.log(format.duration, format.overallBitrate);
```

Track fields may be absent. Select by type, language and flags, not array order.
Set [`duration: true`](#ioptions-interface) to allow extra scanning for timing
information. For whole-file duration and average bitrate, use
`format.duration` and `format.overallBitrate`.

###### track

Per-track properties from `ITrack`:

- `track.common: ITrackCommon` Tags of the track itself, mapped as in [`metadata.common`](#metadatacommon); MP4 and Matroska only, otherwise empty.
  Tags about the release or the file, such as `album` and `trackNumber`, are not mapped for a track: find these in `metadata.common`, or in `track.native`
- `track.native: INativeTags` Native tags of the track itself, by format, such as `{ iTunes: [{ id: '©cmt', value: 'Chapter 1' }] }`
- `track.id?: number` Container track ID/number, or Ogg stream serial number; only meaningful within the file
- `track.type?: TrackType` Track type (`audio`, `video`, `subtitle`, `metadata`, or other known types)
- `track.codec?: ICodec` [Codec](#codec) of the track
- `track.codecId?: string` Deprecated, use `track.codec.id`. Container-specific codec identifier, such as `mp4a`, `A_AAC`, or ASF audio format tag `0x0161`
- `track.codecName?: string` Deprecated, use `track.codec.name`. Codec name
- `track.codecProfile?: string` Deprecated, use `profile`, `bitrateMode` and `vbrQuality` of `track.codec`. Codec profile
- `track.duration?: number` Track duration in seconds
- `track.bitrate?: number` Encoded track bitrate in bits per second. For an Ogg Opus track, this
  includes the Ogg page framing of the stream (page headers and lacing tables)
- `track.lossless?: boolean` Whether the track uses lossless compression
- `track.codecSettings?: string` Codec settings
- `track.flagEnabled?: boolean` Whether the track is enabled; Matroska defaults to `true`, MPEG-4 uses the track header flag
- `track.flagDefault?: boolean` Whether the container marks the track as a default selection; Matroska defaults to `true`
- `track.flagForced?: boolean` Whether a subtitle track should be displayed without explicit selection
- `track.flagLacing?: boolean` Whether a Matroska track may contain blocks using lacing; defaults to `true`
- `track.name?: string` A human-readable track name; the title tag of the track when the container gives it no name
- `track.language?: string` Language of the track as the container gives it: an ISO 639-2 code such as `eng`, or a language tag such as `en-us`; the language tag of the track when the container gives none
- `track.audio?: IAudioTrack`, see [`track.audio`](#trackaudio)
- `track.video?: IVideoTrack`, see [`track.video`](#trackvideo)

###### `track.audio`

- `track.audio.numberOfSamples?: number` Number of decoded sample frames (one sample per channel), when known
- `track.audio.samplingFrequency?: number` Sample rate in hertz; for Opus, the informational original input rate
- `track.audio.outputSamplingFrequency?: number` Output sample rate in hertz; Opus granules and sample counts use 48000 Hz
- `track.audio.channels?: number`
- `track.audio.channelPositions?: Uint8Array`
- `track.audio.bitDepth?: number`

###### `track.video`

- `track.video.frameRate?: number` Frames per second, when known
- `track.video.sphericalXml?: string` Raw Spherical Video V1 XML from MP4 or Matroska/WebM
- `track.video.projectionType?: ProjectionType` Projection of spherical (360° or VR) video: `rectangular`, `equirectangular`, `cubemap` or `mesh`; from Spherical Video V2 metadata in MP4 or Matroska/WebM, takes priority over `sphericalXml`
- `track.video.projectionPose?: { yaw, pitch, roll }` Rotation of the projection in degrees
- `track.video.projectionBounds?: { top, bottom, left, right }` Part of an equirectangular projection which the picture does not cover, at each edge, as a fraction from 0 to 1
- `track.video.picture?: IPicture` First image of a track which holds JPEG or PNG images: a still image, or the first frame of a video; MP4 only
- `track.video.flagInterlaced?: boolean`
- `track.video.stereoMode?: number` Layout of 3D video, numbered as the [Matroska `StereoMode`](https://www.matroska.org/technical/elements.html#StereoMode), also for MP4
- `track.video.pixelWidth?: number`
- `track.video.pixelHeight?: number`
- `track.video.displayWidth?: number`
- `track.video.displayHeight?: number`
- `track.video.rotation?: number` Degrees, clockwise, by which the picture is to be rotated for display; MP4 only
- `track.video.displayUnit?: number`
- `track.video.aspectRatioType?: number`
- `track.video.colourSpace?: Uint8Array`
- `track.video.gammaValue?: number`

###### codec

Codec properties from `ICodec`, of `format.audioCodec`, `format.videoCodec` and `track.codec`:

- `codec.name?: Codec` Name of the codec, the same for every container and named as FFmpeg does, such as `aac`, `mp3`, `pcm_s16le`, `hevc` or `subrip`.
  Omitted when the codec is unknown. A minor release may add names
- `codec.id?: string` Code of the codec in the container, such as `mp4a`, `A_AAC` or WAVE format tag `0x0055`
- `codec.profile?: string` Profile of the codec, such as `LC`, `HE-AAC` or `DTS-HD MA`; the version of MPEG for MP3: `MPEG-1`, `MPEG-2` or `MPEG-2.5`
- `codec.bitrateMode?: 'CBR' | 'VBR'` Constant or variable bitrate; MP3 only
- `codec.vbrQuality?: number` Quality of variable bitrate, from 0 (best) to 10: 2 is known as `V2`; MP3 only
- `codec.description?: string` Text the file gives on the codec, such as `Windows Media Audio 9.2`

Use [`getCodecDisplayName`](#getcodecdisplayname-function) for a name to show.
All uncompressed audio has a name which starts with `pcm_s`, `pcm_u` or `pcm_f`; `pcm_alaw` and `pcm_mulaw` are lossy: test `lossless` to tell.

##### `metadata.common`

See the [tag mapping](https://borewit.github.io/music-metadata/doc/mapping/) for the common tags and the native tags they are read from, and [Common Metadata](doc/common_metadata.md) for chapters, custom tags and links.

Artist credits (`artist`, `albumArtist`) and name lists (`artists`, `albumArtists`)
are independent when writing: editing one does not change the other. ID3 holds a
list in `TPE1` or `TPE2`, or in a Picard-compatible TXXX frame when the credit is not
the first name of the list. The other writers use Picard-compatible `ARTISTS` and
`ALBUMARTISTS` fields in MP4 iTunes freeform atoms, Vorbis/APEv2 tags and ASF `WM/`
attributes. Legacy list aliases are readable and replaced when the list is edited.

If only a list is stored, the reader derives a display credit from it. Clearing a
list removes its fields and aliases, but repeated legacy display values can still
produce a list on read. To prevent that fallback while keeping the credit, write
a single display credit in the same patch.

Artist accessors provide fallbacks without changing the fields:

- `common.getArtist(): string | undefined` returns `common.artist` when present,
  otherwise joins `common.artists` as `"A, B"`.
  Repeated artist fields, such as two Vorbis `ARTIST` fields, are joined the same way.
- `common.getArtists(): string[] | undefined` returns `common.artists` when present,
  otherwise returns `[common.artist]`.
  A credit such as `"A feat. B"` is not split.

Both return `undefined` when no value or fallback exists; an empty list produces
no display credit. A single credit leaves `common.artists` undefined. The methods
are non-enumerable, so spreading or JSON-serializing `common` includes only tag fields.

```ts
const metadata = await parseFile('audio.mp3');
const credit = metadata.common.getArtist();
const artists = metadata.common.getArtists();
```

Copies of `common` lose these methods, for example after `postMessage`, Electron IPC or from a JSON cache.
Use the `getArtist(common)` and `getArtists(common)` functions there:

```ts
import { getArtist, getArtists } from 'music-metadata';

const common = JSON.parse(cachedCommon);
const credit = getArtist(common);
const artists = getArtists(common);
```

##### `metadata.common.chapters`

For MP4 QuickTime and Nero lists, and FLAC cue sheets, set [`includeChapters: true`](#ioptions-interface).
See the [chapter API reference](doc/common_metadata.md#chapters) for fields, timestamp units and fallback rules.

```js
import { parseFile } from 'music-metadata';

const { common } = await parseFile('audiobook.m4b', { includeChapters: true });
const chapters = (common.chapters ?? []).map(chapter => {
  const timeScale = chapter.timeScale ?? 1;
  return {
    title: chapter.title,
    startSeconds: chapter.start / timeScale,
    endSeconds: chapter.end === undefined ? undefined : chapter.end / timeScale
  };
});
```

For writing chapters, see [MP4 chapters](#mp4-chapters), [ID3v2 chapters](#id3v2-chapters) and [Vorbis comment chapters](#vorbis-comment-chapters).

##### `metadata.common.customTags`

Text tags which a user or an application defined, and which map to no other common tag, as a list of `{ name, value }`.
They are read from, and written to, the user defined text frames (`TXXX`) of ID3v2:

```js
await updateFile('track.mp3', {
  customTags: [{ name: 'Source', value: 'WEB' }]
});
```

The list replaces the custom tags of the file; `null` or `[]` removes them, and without `customTags` they stay as they are.
With `replaceId3: true` the new tag holds only what is written to it: without `customTags` the custom tags are removed.
`MediaFile.save()` writes the custom tags it loaded, so these are kept.
A name which occurs more than once gives a tag with multiple values.
Other formats reject an update with `customTags`.

##### `metadata.common.urls`

Links to web pages, as a list of `{ type, url, description }`.
They are read from, and written to, the URL link frames of ID3v2:

| `type`         | ID3v2 frame | Link                                   |
| -------------- | ----------- | -------------------------------------- |
| `commercial`   | `WCOM`      | Commercial information                 |
| `audioFile`    | `WOAF`      | Official web page of the audio file    |
| `audioSource`  | `WOAS`      | Official web page of the audio source  |
| `radioStation` | `WORS`      | Official web page of the radio station |
| `payment`      | `WPAY`      | Payment                                |
| `publisher`    | `WPUB`      | Official web page of the publisher     |
| `user`         | `WXXX`      | Link with a `description`              |

```js
await updateFile('track.mp3', {
  urls: [{ type: 'user', url: 'https://example.org/', description: 'Homepage' }]
});
```

The official web page of the artist, the license and the podcast feed are `website`, `license` and `podcastUrl`.
The list replaces the links of the file; `null` or `[]` removes them, and without `urls` they stay as they are.
With `replaceId3: true` the new tag holds only what is written to it: without `urls` the links are removed.
`MediaFile.save()` writes the links it loaded, so these are kept.
A URL holds Latin-1 characters only.
ID3v2 holds one link of the types `audioFile`, `audioSource`, `radioStation`, `payment` and `publisher`, and one link of type `user` per description.
Other formats reject an update with `urls`.

#### Examples

For streamed formats that need file size to calculate duration, pass the size in
bytes to [`parseStream`](#parsestream-function) with [`duration: true`](#ioptions-interface):

```js
import { parseStream } from 'music-metadata';
import { inspect } from 'util';

(async () => {
  const metadata = await parseStream(someReadStream, { mimeType: 'audio/mpeg', size: 26838 }, { duration: true });
  console.log(inspect(metadata, { showHidden: false, depth: null }));
  someReadStream.close();
})();
```

##### Access cover art

`metadata.common.picture` contains embedded pictures, when present:

```ts
export interface IPicture {
  format: string; // Image MIME type
  data: Uint8Array; // Image bytes
  description?: string;
  type?: string; // Picture type, e.g. front cover
}
```

Use [`getCover`](#getcover-function) to choose the cover.

To display a picture in an HTML `img` element:

```js
const coverUrl = URL.createObjectURL(new Blob([picture.data], { type: picture.format }));
img.src = coverUrl;
```

Call `URL.revokeObjectURL(coverUrl)` when the picture is no longer needed.

For the internal design and dependencies, see the [architecture guide](doc/architecture.md).

### Writing metadata

Write tags without re-encoding audio in FLAC, Ogg (Vorbis, Opus, Speex, FLAC), MP3,
ADTS AAC, WAV, WMA/ASF, MP4/M4A/M4B, Monkey’s Audio, WavPack and Musepack files.

#### Update existing metadata

Use [`parseFile`](#parsefile-function) to read the existing tags, edit
`metadata.common`, and pass it back to `updateFile`. This lets an application
save its edited metadata without tracking which fields changed. The writer
applies the supplied writable fields, which can normalize their native tags.

Passing the whole `metadata.common` object also submits `common.chapters`, even when they are unchanged. Writers other than MP4, ID3v2, FLAC and Ogg reject an update containing chapters. For unrelated edits, use a targeted patch that omits `chapters` (for example, `{ title: 'New title' }`) or `MediaFile.save()`, which preserves unchanged loaded chapters.

```js
import { parseFile, updateFile } from 'music-metadata';

const metadata = await parseFile('track.flac');
console.log(metadata.common);
metadata.common.title = 'New title';

await updateFile('track.flac', metadata.common, { backup: true });
```

Deleting `metadata.common.title` omits `title` from the patch, so `updateFile`
preserves the existing title tag. To remove it, call
`await updateFile('track.flac', { title: null })`.

For targeted edits, pass only the fields you want to change. An unknown field,
such as a misspelled name, is rejected with an `InvalidPatchError`. If a patch
includes both `date` and `year`, `date` takes precedence. To set the year to
2021, pass `{ year: 2021 }` or update `date` to reflect the new year.

```js
import { updateFile } from 'music-metadata';

await updateFile(
  'track.flac',
  {
    title: 'New title',
    artists: ['Artist A'],
    genres: null // Remove the genres
  },
  { backup: true }
);
```

Use [common field names](https://borewit.github.io/music-metadata/doc/mapping/) such as `title`, `artists` and
`album`. Supplied fields are added or updated, omitted fields are preserved, and
`null` removes a field.

#### Native fields

For format-specific fields, inspect `metadata.native` and use the tag's native
name. For example, update a FLAC Vorbis comment:

```js
console.log(metadata.native.vorbis);

await updateFile('track.flac', {
  native: { MY_FIELD: 'New value' }
});
```

The `native` patch is a dictionary of tag names and values, not the reader's
format-grouped `metadata.native` object. See
[`TagPatch.native`](lib/write/core/types.ts) for format-specific keys and values.

WMA/ASF uses attribute names and supports
[typed values](lib/write/core/types.ts), for example:

```js
import { updateFile } from 'music-metadata';

await updateFile('track.wma', {
  title: '作品 🎵',
  native: {
    'Custom/Text': 'Unicode text',
    'Custom/Flag': { type: 'bool', value: true },
    'Custom/Counter': { type: 'qword', value: 123n }
  }
});
```

#### Add metadata

To add new metadata to an existing, untagged audio file, use the same API:

```js
await updateFile('untagged.flac', {
  title: 'First track',
  artists: ['Artist A'],
  album: 'New album',
  trackNumber: 1,
  trackTotal: 12
});
```

#### Update a buffer

`updateFile` is Node.js-only and replaces the file atomically by default.
For bytes in Node.js or browsers, `updateBuffer` returns a new `Uint8Array`
without changing the input; it also accepts a `Blob`:

```js
import { updateBuffer } from 'music-metadata';

const updatedBytes = await updateBuffer(originalBytes, { album: 'New album' });
```

#### Update a Blob or File

`updateBlob` returns a new `Blob`, in Node.js and browsers.
It refers to the audio in the original instead of keeping it in memory:

```js
import { updateBlob } from 'music-metadata';

const updatedBlob = await updateBlob(file, { album: 'New album' });
```

Keep the original file unchanged until the new `Blob` is saved elsewhere.

#### Save the file yourself

`planUpdate` tells what to write, without writing it.
Use it when `updateFile` cannot reach the file, for example in cloud storage or in a mobile app, or when another component copies the audio.
It reads the original through a random-access [tokenizer](https://github.com/Borewit/strtok3), in Node.js and browsers:

```js
import { planUpdate } from 'music-metadata';

const plan = await planUpdate(tokenizer, { album: 'New album' });
if (plan.action !== 'none') {
  for (const part of plan.parts) {
    if ('data' in part) {
      // Write part.data
    } else {
      // Copy part.length bytes of the original, from part.offset
    }
  }
}
```

| `action`  | To save the update                                                                 |
| --------- | ---------------------------------------------------------------------------------- |
| `none`    | Nothing to do.                                                                     |
| `patch`   | Write only the parts with `data` to the original, and set its size to `plan.size`. |
| `rewrite` | Write all parts to a new file, and replace the original.                           |

The parts are in order, without gaps, and `position` is the position in the updated file.
The ranges are in the order of the original and do not overlap, so it can be copied reading forward only.
An interrupted `patch` leaves a damaged file: you can always rewrite instead.
Keep the original unchanged until you are done.

#### API and options

`updateFile(path, patch, options?)` updates a local file in Node.js and returns a
`WriteResult` with `format`, `bytesWritten`, `paddingBytes` and `atomic`.
`updateBuffer(bytes, patch, options?)` returns a new `Uint8Array`; it also accepts
a `Blob`. `updateBlob(blob, patch, options?)` returns a new `Blob` of the same type.
The input is unchanged. Root exports select the
implementation for your environment, and named imports allow tree-shaking.

To load `music-metadata` on demand without including unused functions in the
bundle, such as those for writing tags, re-export the functions you use from a
module of your own:

```js
// metadata.js
export { parseBlob, parseWebStream } from 'music-metadata';
```

```js
const { parseBlob } = await import('./metadata.js');
```

Omitted or `undefined` fields are preserved; `null` removes a field. Common fields
use the [reader's field names](https://borewit.github.io/music-metadata/doc/mapping/). Writable fields include
AcoustID/MusicIP identifiers and fingerprints, MusicBrainz TRM IDs, DJ mixers,
TV/podcast metadata, and ReplayGain min/max and undo values. TV season and episode
numbers must be non-negative safe integers; podcast flags must be booleans.

File writes use atomic replacement by default. Set `backup: true` to keep a
backup, `dryRun: true` to report the planned byte count without writing, or
`atomic: false` to overwrite the file in place. A file with more than one hard
link is always overwritten, so its other links keep the same content, and
`atomic` is `false` in the result. Byte-identical updates leave the
file and any backup untouched, returning `bytesWritten: 0` and `atomic: false`,
including for dry runs.

`padding` sets the metadata padding in bytes, and defaults to 0: no padding is
written, and existing padding is removed. With a larger value, the ID3v2 and FLAC
writers keep more padding when that preserves the size of the existing tag or
metadata, so the audio does not move. Ogg, MP4 and APEv2 writers reject this
option. For ASF, an empty patch leaves the file unchanged, unless `padding` is
specified.

If migrating from `music-metadata-editor`, import the write functions and types
from `music-metadata` instead.

#### Read, edit and save with MediaFile

`MediaFile` is a Node.js wrapper around `parseFile` and `updateFile`.
`MediaFile.open(path, readOptions?)` reads the file; edit `file.metadata.common`
and call `file.save(writeOptions?)` to save to the same path. Saving uses
`updateFile`'s options and `WriteResult`.

To edit an ID3v2.3 MP3 and save its common tags as ID3v2.4:

```js
import { MediaFile } from 'music-metadata';

const file = await MediaFile.open('track.mp3');
file.metadata.common.title = 'New title';
await file.save({ replaceId3: true });
```

Replacement preserves audio. To copy tags from another source, assign its parsed `common`
object to `file.metadata.common` before saving. Native tags and format properties
still describe the original file; reopen it to inspect saved tags.

`save()` rejects when compressed ID3v2 frames were skipped because they exceed `maxMemoryAllocation`,
as their values would be lost: open the file with a higher limit.

#### Format limits

Ogg writing supports a single Vorbis, Opus, Speex or FLAC stream only; chained and multiplexed
streams are unsupported.

MP3, ADTS AAC and WAV write [ID3v2.4](https://borewit.github.io/music-metadata/doc/mapping/?formats=ID3v2.4). Existing ID3v2.2/2.3 tags require
`replaceId3: true`, which discards unspecified common fields and removes trailing
ID3v1 tags from MP3/ADTS AAC; other trailing metadata is preserved.
To keep synchronized lyrics from ID3v2.2 (`SLT`) when replacing a tag with `updateFile` or `updateBuffer`,
include `lyrics: metadata.common.lyrics` in the patch. They are written as `SYLT`.
Frames which hold no common field, such as application data (`GEOB`, `PRIV`), are carried over to the new tag;
the `replaceId3` option of `WriteOptions` documents which frames are not. Without this
option, `null` only removes the ID3v2 field, so a value may remain in ID3v1.
Leading ID3v2 tags which follow each other are written as one tag. Bytes between
the tag and the first audio frame are kept as they are.
Text is written in UTF-8, or in UTF-16 with `id3TextEncoding: 'utf-16'`, which is more compact for scripts such as Chinese and is read by players which do not read UTF-8.

With `id3Version: 3` an ID3v2.3 tag is written instead, for players which do not read ID3v2.4:

```js
await updateFile(
  'song.mp3',
  { title: 'Title', artists: ['AC/DC', 'B'] },
  {
    id3Version: 3,
    id3v23Separator: '; ',
    replaceId3: true
  }
);
```

ID3v2.3 text is always written in UTF-16. `id3v23Separator` separates several artists, composers and the like,
which cannot be written without it; use the same separator to read the file. ID3v1 tags are never written.

A trailing APEv2 tag of an MP3 or ADTS AAC file takes precedence over ID3v2 when
the file is read. The items of the fields which are written are removed from it;
its other items, such as ReplayGain, are kept. A read-only APEv2 tag rejects such an update.

Raw `.aac` writing supports ADTS MPEG-2/MPEG-4, not ADIF or LOAS/LATM. It validates
the first ADTS header without decoding frames or checking audio CRCs. The result
has `format: 'aac'`, including for files with leading ID3 tags.

WAV files keep their [RIFF INFO](https://borewit.github.io/music-metadata/doc/mapping/?formats=exif) list, which is read next to the ID3 chunk. The INFO
fields of the fields which are written are removed from it, so a removed field
does not come back with its INFO value.

MP4 writing requires self-contained files and uses [iTunes metadata](https://borewit.github.io/music-metadata/doc/mapping/?formats=iTunes). Fragmented
files are supported, with these limits:

- A file with a segment index (`sidx`) preceding the movie (`moov`) is rejected,
  whatever is written.
- Chapters cannot be written.
- Chapters held by a chapter track cannot be removed. Removing a chapter list
  (`chpl`) is supported.
- An edit which changes the size of the movie moves the fragments following it.
  It is rejected when a file offset held by a fragment or by the random access
  index cannot be moved along, such as for a track fragment with samples on both
  sides of the movie. An edit which keeps the size of the movie is not affected.

Monkey’s Audio 3.98+ (`.ape`), WavPack (`.wv`) and Musepack SV7/SV8 (`.mpc`) write
APEv2 tail tags with [common fields](https://borewit.github.io/music-metadata/doc/mapping/?formats=APEv2), native fields and front/back cover art.
Trailing ID3v1 tags are preserved. Removing an APEv2 field can therefore reveal
a value from ID3v1 when the file is read again. APEv1 and files with leading ID3
tags are not supported for writing.

WMA writing supports complete, unencrypted, audio-only ASF files and returns
`format: 'asf'`. Common fields use the reader's [ASF mappings](https://borewit.github.io/music-metadata/doc/mapping/?formats=asf); unsupported fields
are rejected.

#### MP4 chapters

Chapters are common metadata, alongside titles, lyrics and artwork. Write `common.chapters` to an MP4/M4A/M4B audio file and select the on-disk chapter representation with `mp4ChapterFormat`:

| `mp4ChapterFormat` | Chapter representation          |
| ------------------ | ------------------------------- |
| `'nero'` (default) | Nero `chpl` chapter list        |
| `'quicktime'`      | Referenced QuickTime text track |

Both formats use the same `common.chapters` values; there is no separate native chapter model to construct.

The whole-object example below explicitly writes chapters to MP4/M4A/M4B. For unrelated edits, omit `chapters` from the `updateFile` patch or use `MediaFile.save()` to preserve unchanged chapters. See [ID3v2 chapters](#id3v2-chapters) for MP3, ADTS AAC and WAV, and [Vorbis comment chapters](#vorbis-comment-chapters) for FLAC and Ogg; chapter writes to other containers remain unsupported.

```js
import { parseFile, updateFile } from 'music-metadata';

const { common } = await parseFile('audiobook.m4b', { includeChapters: true });
common.title = 'My audiobook';
common.lyrics = [{ text: 'First line\nSecond line', contentType: 1, timeStampFormat: 2, syncText: [] }];
common.chapters = [
  { title: 'Opening', start: 0 },
  { title: 'Chapter 1', start: 30 }
];

await updateFile('audiobook.m4b', common, { mp4ChapterFormat: 'quicktime' });
// Use mp4ChapterFormat: 'nero' to write the same common metadata with Nero chapters.
```

The option selects the chapter encoding, not the audio codec or lyrics encoding. Lyrics still use `common.lyrics` and the file's supported lyrics representation. Writing does not re-encode audio. `updateBuffer` accepts the same common metadata and option in Node.js and browsers.

With `MediaFile`, edit `file.metadata.common.chapters` and call `file.save({ mp4ChapterFormat: 'nero' })` or `file.save({ mp4ChapterFormat: 'quicktime' })`. A save without an explicit chapter-format option preserves unchanged chapters, so editing lyrics alone does not regenerate them. An explicit option writes the loaded or edited `common.chapters` in the selected representation. Chapters are only loaded when the file is opened with `includeChapters: true`, for example `MediaFile.open(path, { includeChapters: true })`; without it there are no chapters to convert and the existing ones are left as they are.

Timestamps use each chapter's `timeScale`, defaulting to seconds. A Nero list holds up to 255 chapters and 255 UTF-8 bytes per title; QuickTime has no chapter limit and up to 65,535 bytes per title. Starts must increase and come before the movie duration. Subtitles, comments, URLs and pictures of chapters are unsupported. Omitted `chapters` preserves existing chapter metadata; `null` or `[]` removes it. For `updateFile` and `updateBuffer`, the format option alone does not write chapters: include `chapters` in the common metadata or patch.

QuickTime supports delayed first chapters and a final chapter that ends before the movie. A Nero list stores no ends: an explicit end must match the next start, or the movie duration for the final chapter. To convert a final chapter which ends before the movie to Nero, omit its `end`, which extends it to the end of the movie; keep QuickTime to retain the shorter end. See the [chapter API reference](doc/common_metadata.md#chapters) for chapter fields.

Replacing chapters can grow the file because old payload bytes remain in `mdat`. Tracks shared with another purpose cannot be removed by the writer. Native QuickTime Player compatibility remains unverified, and FFprobe can report a shorter final end for chapters with a delayed start.

#### ID3v2 chapters

MP3, ADTS AAC and WAV files store `common.chapters` as ID3v2 chapter frames:
one table of contents (`CTOC`) and a `CHAP` frame for each chapter, in the order given.

```js
import { updateFile } from 'music-metadata';

await updateFile('podcast.mp3', {
  chapters: [
    { title: 'Opening', start: 0, end: 30 },
    { title: 'Interview', start: 30, end: 1800, url: { url: 'https://example.org', description: 'Guest' } }
  ]
});
```

A chapter is written with its `id`, title, subtitles, comments, start, end, URL and image; times are stored in milliseconds.
A chapter without an `end` ends where the next one starts, and the last chapter requires one.
At most 255 chapters are written. `null` or `[]` removes the chapters.
Omitted `chapters` preserves the existing frames, unless `replaceId3` replaces the tag which holds them.
Byte offsets stored in the tag are kept correct for chapters with the same `id`, start and end.

`MediaFile.save({ replaceId3: true })` keeps the chapters of an ID3v2.3 tag it replaces.

#### Vorbis comment chapters

FLAC and Ogg files, such as Opus, store `common.chapters` as [chapter comments](https://wiki.xiph.org/Chapter_Extension): `CHAPTER001`, `CHAPTER001NAME` and `CHAPTER001URL`.

A chapter is written with its title, start and URL; times are stored in milliseconds.
The comments hold no end: an `end` must match the start of the next chapter, and that of the last chapter is not stored.
At most 1000 chapters are written, in the order of their start. Subtitles, comments, pictures and URL descriptions are unsupported.
Omitted `chapters` preserves the existing comments; `null` or `[]` removes them.
A FLAC `CUESHEET` block is left unchanged.

## Frequently Asked Questions

### CommonJS backward compatibility

In Node.js ≥ 22.12, CommonJS projects can load `music-metadata` with `require`
in the default configuration:

```js
const mm = require('music-metadata');
```

For earlier versions, use dynamic `import()`:

```js
(async () => {
  const mm = await import('music-metadata');
})();
```

For CommonJS TypeScript projects, use `node16` or `nodenext` for the compiler's
`module` option to preserve [dynamic import](https://developer.mozilla.org/docs/Web/JavaScript/Reference/Operators/import).

If you need `module: "commonjs"`, use `load-esm`:

```ts
import { loadEsm } from 'load-esm';

(async () => {
  const mm = await loadEsm<typeof import('music-metadata')>('music-metadata');
})();
```

### How can I traverse (a long) list of files?

Await each [`parseFile`](#parsefile-function) call before starting the next file,
or limit concurrency.
Starting a parse for every file at once can exhaust memory or file handles.

Process files sequentially with [async/await](https://javascript.info/async-await):

```js
import { parseFile } from 'music-metadata';

async function parseFiles(audioFiles) {
  for (const audioFile of audioFiles) {
    const metadata = await parseFile(audioFile);
    console.log(metadata);
  }
}
```

For a local library scan, several concurrent calls can overlap file I/O. This example keeps up to four files open and delivers each result as it completes. Tune the worker count for your storage and the size of the embedded artwork.

```js
import { parseFile } from 'music-metadata';

async function scanLibrary(audioFiles, onMetadata) {
  const files = audioFiles.values();
  async function worker() {
    for (const file of files) {
      const metadata = await parseFile(file, { duration: true });
      await onMetadata(file, metadata);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
}
```

### Using music-metadata with TypeScript and module-resolution set to bundler.

With TypeScript's [`"bundler"` module resolution](https://www.typescriptlang.org/tsconfig/#moduleResolution),
the package root resolves to the cross-platform API by default. In server-side code,
import Node.js-specific functions from `music-metadata/node`:

```ts
import { parseFile, updateFile } from 'music-metadata/node';
```

For browser code, keep importing cross-platform functions such as `parseBlob` and
`updateBuffer` from `music-metadata`.

## Licence

Licensed under the [MIT License](LICENSE.txt).
