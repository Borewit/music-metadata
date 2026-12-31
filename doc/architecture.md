# Architecture

A contributor overview of how music-metadata reads media, maps metadata, and writes metadata. For the public API, see the [README](../README.md).

## Entry points

| Export condition (`package.json`)    | File             | Functions                                                                                                                                                                                                                                                                                                     |
| ------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node`                               | `lib/index.ts`   | `parseFile`, `parseStream` (Node streams and files, via `strtok3` `fromFile`/`fromStream`). Also exports `MediaFile`, `updateFile`, `updateBuffer`, `updateBlob`, `planUpdate` from the writer. Re-exports everything from `core.ts`.                                                                         |
| `default` (browsers, other runtimes) | `lib/core.ts`    | `parseBuffer`, `parseBlob`, `parseWebStream`, `parseFromTokenizer`, plus helpers `orderTags`, `ratingToStars`, `getCover`, `getSupportedMimeTypes`. Re-exports `updateBuffer` (Blob/Uint8Array), `updateBlob` and `planUpdate` from `lib/write/browser.ts`. Its `parseFile`/`parseStream` stubs always throw. |
| subpath `./parsers`                  | `lib/parsers.ts` | `createParser` and the parser loader of each format. Includes only the parsers which the caller imports, so a bundler can leave out the others.                                                                                                                                                               |

The input adapters build a `strtok3` tokenizer using `getTokenizerOptions` in [Allocation.ts](../lib/common/Allocation.ts). `parseBuffer`, `parseBlob`, `parseWebStream` and `parseStream` pass it to `parseFromTokenizer`, which delegates to `ParserFactory.parse()`. `parseFile` calls the factory directly with the file tokenizer.

`parseFromTokenizer` accepts a caller-supplied tokenizer. The caller owns its configuration and lifecycle: `maxMemoryAllocation` still bounds parser-owned buffers, but does not set that tokenizer's `maxBufferSize`. File and stream adapters close the tokenizers they create in `finally` blocks.

## Writer architecture (`lib/write/`)

The writing capability is implemented in `lib/write/` and exposes `updateFile` (Node.js), `updateBuffer`, `updateBlob` and `planUpdate` (Node.js and browser) through the package root entry points.

The Node.js `MediaFile` object connects the file parser to the patch writer through their shared common-tag model.
It retains the resolved path and parsed metadata between operations. On save, the writer maps the current common
tags to the destination container’s native representation and copies the audio payload.

### Core writer modules (`lib/write/core/`)

| Module                            | Purpose                                                                                                                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`                        | Patch types (`TagPatch`, `Picture`, `LyricsEntry`, `Comment`, etc.) aligned with `ICommonTagsResult` for round-trip compatibility.                                                                  |
| `detect.ts`                       | `detectFormat` — identifies container (FLAC, MP3/ID3, WAV, MP4, Ogg) from a `ByteSource`.                                                                                                           |
| `source.ts` / `source.browser.ts` | `ByteSource` abstraction and `openSource` for random-access reading (file/buffer in Node, Blob/buffer in browser).                                                                                  |
| `writer.ts` / `writer.browser.ts` | `writeChunks` (file/atomic) and `writeBuffer` (in-memory assembly).                                                                                                                                 |
| `chunks.ts`                       | `WriteChunk`, the ordered output of every container writer, and `readPieces`, which reads it for every way to write.                                                                                |
| `plan.ts`                         | `planChunks` — which bytes of the original stay in place, for `planUpdate` and to leave an unchanged file alone in `updateFile`.                                                                    |
| `patch.ts`                        | Validation helpers: `validatePictures`, `normalizeComments`, `textValues`, `normalizeNumberPair`.                                                                                                   |
| `bytes.ts`                        | Low-level read/write utilities: `readUInt*`, `encodeUtf8`, `decodeUtf8`, `concatBytes`, `ensureAvailable`.                                                                                          |
| `lyrics.ts`                       | `normalizeLyrics`, `lyricsText` — cross-format lyrics normalization.                                                                                                                                |
| `errors.ts`                       | Writer-specific errors: `InvalidPatchError`, `UnsupportedFormatError`, `UnsupportedFeatureError`, `WriteError`.                                                                                     |
| `shared.ts`                       | Shared format dispatch (`buildUpdate`), the buffer update of both entry points (`updateSourceBuffer`) and validation (`assertPatch`, `assertSupported`) used by both Node and browser entry points. |

### Format writers

| Format                     | Entry                      | Notes                                                                                                 |
| -------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| FLAC                       | `lib/write/flac/flac.ts`   | Rewrites PICTURE, VORBIS_COMMENT and PADDING blocks; preserves other metadata blocks and audio.       |
| MP3/ID3v2.4                | `lib/write/id3v2/id3v2.ts` | Replaces the leading ID3v2 tags by one, optionally removes a trailing ID3v1; frames via `frames.ts`.  |
| WAV                        | `lib/write/wav/wav.ts`     | Rewrites the `id3 ` chunk and copies all other chunks, including LIST/INFO, unchanged.                |
| MP4                        | `lib/write/mp4/mp4.ts`     | Box-based rebuild; tags via `tags.ts`, atoms via `atoms.ts`.                                          |
| Ogg Vorbis/Opus/Speex/FLAC | `lib/write/ogg/ogg.ts`     | Page-based rebuild; Vorbis comments via `vorbis/comment.ts`, FLAC metadata blocks via `flac/flac.ts`. |

### Common mapping (`lib/write/mapping/`)

- `common.ts` — `normalizeCommonPatch` handles aliases such as `year` → `date` and `trackTotal` → `track.of`, and converts ReplayGain values to text.
- `fields.ts` — Groups native tags by common field for the writers and resolves the preferred text field for ID3 and Vorbis.
- `id3v2.ts` — Applies common patch to ID3 frames (text, APIC, USLT/SYLT, POPM, TXXX, etc.).
- `vorbis.ts` — Applies common patch to Vorbis comment fields (including `METADATA_BLOCK_PICTURE` for pictures).

## Parser selection (`lib/ParserFactory.ts`)

1. Probe up to 16 bytes at the current tokenizer position.
2. Select the loader from the signature. For inconclusive bytes, try the supplied MIME type, then the filename extension, then look for an MPEG or ADTS sync word after up to ten leading bytes.
3. A detected format without a registered loader, possible with `music-metadata/parsers` only, rejects with `UnsupportedFileTypeError`.
4. Parse leading ID3v2 and APEv2 tags individually and repeat detection after each one. After selecting the audio parser, scan for trailing metadata on random-access inputs except Ogg.
5. The parser is constructed with a `MetadataCollector`, the tokenizer and the options. `parse()` runs, track info is finalized (`lib/common/TrackInfo.ts`), and `metadata.toCommonMetadata()` is returned.

## From native tags to common tags

Parsers call `MetadataCollector.addTag(tagType, id, value)` (`lib/common/MetadataCollector.ts`). The collector keeps the native tags and maps them through `CombinedTagMapper` (`lib/common/CombinedTagMapper.ts`), which has one mapper per tag format: ID3v1, ID3v2.2, ID3v2.3/ID3v2.4, MP4, Vorbis, APEv2, ASF, RIFF INFO, Matroska, AIFF and CAF. `CommonMetadataBuilder` (`lib/common/CommonMetadataBuilder.ts`) applies tag precedence from `TagPriority` and normalizes values for `common`. The tags of a single track go through `MetadataCollector.addTrackTags`, which gives each track its own `CommonMetadataBuilder`, limited to the tags of `ISharedTagsResult`; unmapped native tags remain available in `native`. [doc/mapping/generate.mjs](mapping/generate.mjs) uses the same mappers to generate the `mapping.json` of the [tag mapping viewer](https://borewit.github.io/music-metadata/doc/mapping/), which the Pages workflow publishes from master.

## From common tags to native tags (writer)

ID3 and Vorbis writers reuse native names from the reader maps.
When several names map to the same common field, the writer specifies which name to write.
Each writer keeps its own field order and handles structured fields such as track numbers, lyrics and pictures.
MP4 shares its writable text items in [MP4TextAtoms.ts](../lib/mp4/MP4TextAtoms.ts) and keeps read-only aliases in the reader.
The [test fixtures](../test/helpers/common-tags.ts) specify the expected native names independently.

## Resource limits (`lib/common/Allocation.ts`)

| Option                | Default | Scope                                                                                                                                      |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxMemoryAllocation` | 64 MiB  | A single metadata payload, accumulated Ogg packet, tokenizer lookahead or `file-type` read buffer.                                         |
| `maxMetadataEntries`  | 100,000 | An individual decoded metadata list, table or buffered container structure.                                                                |
| `maxChapterCount`     | 1,000   | Returned MP4, ID3v2 and Vorbis comment chapters; excess chapters are omitted with a warning. MP4 chapters still require `includeChapters`. |

`ParserFactory.parse()` validates all three options as positive safe integers before scanning or parsing. Parsers use `validateAllocation`/`readBuffer`/`readToken` before allocating buffers from untrusted lengths, and the entry/chapter helpers where those limits apply. These are per-buffer or per-structure limits, not a cap on total process memory or total collected metadata. See [read-allocation-limits.test.ts](../test/read-allocation-limits.test.ts).

## Known import cycles

- `lib/core.ts` ↔ `lib/ParserFactory.ts` (`ParserFactory` imports `scanAppendingHeaders`).
- `lib/id3v2/FrameParser.ts` ↔ `lib/id3v2/FrameHeader.ts` (`FrameHeader` imports `Id3v2ContentError`).

Both work under ESM because the imported values are only used at call time.

## Adding a format

1. Add `lib/<format>/` with a loader and parser implementing the interfaces in [ParserFactory.ts](../lib/ParserFactory.ts). Reuse shared tag readers when the format embeds ID3v2, APEv2 or Vorbis comments.
2. Add the loader to `allParsers` in [AllParsers.ts](../lib/AllParsers.ts) and export it from [parsers.ts](../lib/parsers.ts), declare its extensions and MIME types, and add its identifier to `ParserType` in [lib/type.ts](../lib/type.ts).
3. For a new native tag format, register a mapper in [CombinedTagMapper.ts](../lib/common/CombinedTagMapper.ts). Add the tag identifier to `TagType` in [GenericTagTypes.ts](../lib/common/GenericTagTypes.ts) and set its priority in `TagPriority` in [CommonMetadataBuilder.ts](../lib/common/CommonMetadataBuilder.ts).
4. Apply the allocation, entry and chapter limits when reading untrusted lengths or counts.
5. Add a `test/test-file-<format>.ts` suite for a new format. Extend the matching suite for an existing format; DSDIFF uses `test/test-dsdiff.ts`. Use small local fixtures in `test/samples` and follow [CONTRIBUTING.md](../CONTRIBUTING.md#unit-tests-and-fixtures).

## Adding writer support for a format

1. Implement format writer in `lib/write/<format>/` following the pattern of existing writers (detect → rebuild metadata → copy audio).
2. Add a format case to `buildUpdate` in `lib/write/core/shared.ts`. Load the writer there with a dynamic `import()`, so it is not part of the code loaded with the entry points.
3. Reuse the format's reader map for native IDs and specify the preferred name where aliases exist.
4. Add format-specific mapping in `lib/write/mapping/<format>.ts` if needed.
5. Add `test/write-file-<format>.test.ts` with fixtures.

## Dependencies

The main binary-reading dependencies are shown below. `strtok3` selects its Node.js or runtime-neutral entry point through export conditions; its file-system support is only loaded in Node.js. Byte-array hex formatting and variable-length unsigned integer decoding use internal helpers.

```mermaid
graph TD;
    MMN("music-metadata (Node.js entry point)")-->MMP
    MMN-->S(strtok3)
    S-->SC("strtok3/core")
    S-. "Node.js" .->FS("node:fs/promises")
    MMP("music-metadata (core entry point)")-->S
    MMP-->TY(token-types)
    SC-->TO("@tokenizer/token")
    TY-->TO
    TY-->IE(ieee754)
    TY-->TC("@borewit/text-codec")
    MMP-->TC
    style FS fill:#F88,stroke:#A44
    style IE fill:#CCC,stroke:#888
    style MMN fill:#FAA,stroke:#A44
```

Direct dependencies and their roles (see [package.json](../package.json) for versions):

| Dependency                                                                                                   | Role                                                       |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| [strtok3](https://github.com/Borewit/strtok3)                                                                | Tokenizers for files, buffers, blobs and streams.          |
| [@tokenizer/token](https://github.com/Borewit/tokenizer-token)                                               | Token interfaces shared by tokenizers and binary decoders. |
| [token-types](https://github.com/Borewit/token-types)                                                        | Binary numeric and string tokens.                          |
| [@borewit/text-codec](https://github.com/Borewit/text-codec)                                                 | Metadata text encoding and decoding.                       |
| [content-type](https://github.com/jshttp/content-type), [media-typer](https://github.com/jshttp/media-typer) | Content-Type and MIME parsing for loader selection.        |
| [win-guid](https://github.com/Borewit/win-guid)                                                              | Windows GUID decoding for ASF.                             |
