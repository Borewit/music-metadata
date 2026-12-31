# Contributing

For an overview of how the code is organised, see [doc/architecture.md](doc/architecture.md).

## Code style

Biome is the source of truth for TypeScript and JavaScript formatting, import organization, and linting.
Use the version pinned in `package.json` and the settings in `biome.jsonc`.

- Use two spaces, LF line endings, single quotes, and semicolons.
- Let Biome wrap code at 120 columns and normalize spacing. Trailing commas are disabled.
- Omit parentheses around a single arrow parameter when possible.
- Let Biome organize imports and exports; keep type-only imports marked with `type`.
- Use braces for control-flow statements, shorthand array types (`T[]`), and `node:` imports for Node.js built-ins.

Run `yarn lint:fix` to format code and Markdown, organize imports, and apply safe lint fixes.
Run `yarn lint` to check the result; CI runs this same check.
Some rules, including missing braces, require manual changes or a reviewed rule-specific unsafe fix.
Do not apply all unsafe fixes indiscriminately.

Checks cover TypeScript in `lib` and `test`, the Markdown files, the scripts of the tag mapping viewer in `doc/mapping`, and the Biome configuration itself.
Git-ignored files and generated declaration files are excluded so building does not change the lint input.
Existing recommended-rule warnings remain advisory; the explicitly enabled style rules are errors.

For editor integration, use the Biome extension with this workspace configuration and enable Biome formatting
and import organization on save. Avoid configuring a second formatter for these TypeScript files.

## Documentation

Write README content as user-facing API and how-to documentation.
Explain how to accomplish a task with concise examples, required options, and essential caveats.
Keep detailed field semantics and edge cases in API/type documentation, and reference it rather than duplicating it in the README.
Integrate additions with existing guidance and avoid repeating information.
Avoid implementation narratives, test inventories, and changelog-style explanations in the README.

### Tag mapping

The [tag mapping viewer](https://borewit.github.io/music-metadata/doc/mapping/) shows which native tags are read into each common tag.
`doc/mapping/generate.mjs` writes its `mapping.json` from the tag mappers of the compiled library; the file is not committed.
The Pages workflow generates it and publishes the site from master on each push.
When you add a common tag, describe it in `doc/mapping/descriptions.json`; a test checks that each common tag is described.

To preview the viewer locally:

```shell
yarn compile-src:dev
yarn build:mapping
python3 -m http.server --directory doc
```

Then open <http://localhost:8000/mapping/>.

## Unit tests and fixtures

Add focused unit tests for new behavior and regression tests for bug fixes.
Use local fixtures in `test/samples` so tests are deterministic and do not depend on network access.
Reuse an existing fixture when it represents the case being tested.

- Use valid, decodable audio files and trim the audio portion to one second or less.
- Use generated silence or tones, or audio permitted for redistribution, with any required attribution.
- Keep fixtures as small as possible and omit metadata or artwork unrelated to the test.
- Store audio fixtures under their format directory in `test/samples` (for example, `mp3`, `flac`, `ape`, `mp4`, or `ogg`), not directly in the sample root.
- Keep feature-specific sets such as `rating` and `replay-gain` beneath the format directory, and keep companion artwork alongside its audio fixture.
- Deliberately malformed or truncated fixtures are appropriate for tests of invalid input. Clearly identify
  the intended defect in the test and fixture name, and keep the sample minimal.

Assert the specific metadata, format properties, or error behavior that the test is intended to verify.

Extend an existing suite instead of creating a test file for each issue or PR. Choose the suite by
the format or behavior being tested, then place the case next to related tests:

| Coverage                                                           | Location                                                                                                                                                                                                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| File/container parsing                                             | The matching `test/read-file-*.test.ts` suite; DSDIFF uses `test/read-file-dsdiff.test.ts`                                                                                                                                     |
| MP4 parsing                                                        | `test/read-file-mp4.test.ts` for tags, and `test/read-file-mp4-format.test.ts`, `test/read-file-mp4-fragments.test.ts`, `test/read-file-mp4-atoms.test.ts` (atom sizes and limits) or `test/read-file-mp4-chapters.test.ts`    |
| MPEG audio parsing                                                 | `test/read-file-mpeg.test.ts`, and `test/read-file-mpeg-frames.test.ts`, `test/read-file-mpeg-duration.test.ts` or `test/read-file-mpeg-tags.test.ts`                                                                          |
| Ogg parsing                                                        | `test/read-file-ogg.test.ts`, `test/read-file-ogg-tracks.test.ts`, `test/read-ogg-chained.test.ts`, and `test/read-ogg-duration*.test.ts` for the duration                                                                     |
| Shared ID3v2 headers, padding, encodings, lyrics and embedded tags | `test/read-id3v2.test.ts`                                                                                                                                                                                                      |
| Version-specific ID3 frames and mappings                           | `test/read-id3v1.1.test.ts`, `test/read-id3v2.2.test.ts`, `test/read-id3v2.3.test.ts`, `test/read-id3v2.4.test.ts`                                                                                                             |
| APEv2 tags and shared Vorbis comment decoding                      | `test/read-apev2.test.ts`, `test/read-vorbis-comments.test.ts`                                                                                                                                                                 |
| File/container writing                                             | The matching `test/write-file-*.test.ts` suite, also for a test which writes and reads back. Shared APEv2 writing for Monkey’s Audio, WavPack and Musepack uses `test/write-file-ape.test.ts`.                                 |
| MP4 writing                                                        | `test/write-file-mp4.test.ts` for tags, and `test/write-file-mp4-structure.test.ts`, `test/write-file-mp4-fragmented.test.ts`, `test/write-file-mp4-chapters-nero.test.ts` or `test/write-file-mp4-chapters-quicktime.test.ts` |
| ID3v2 writing (MP3, and the tag of AAC, WAV and AIFF)              | The matching `test/write-id3v2-*.test.ts` suite; ADTS AAC files use `test/write-file-aac.test.ts`                                                                                                                              |
| Writing a common tag to every format                               | The existing `test/write-tag-*.test.ts` suite                                                                                                                                                                                  |
| Writer internals: patches, byte sources, file replacement          | The matching `test/write-core-*.test.ts` suite                                                                                                                                                                                 |
| Cross-format tag mapping                                           | The existing `test/read-common.test.ts`, `test/read-picard-parsing.test.ts`, `test/read-discogs.test.ts`, or `test/read-replay-gain.test.ts` suite                                                                             |
| Public API behavior and shared policies                            | The existing `test/read-options.test.ts`, `test/read-mime.test.ts`, `test/read-parse-file.test.ts`, `test/read-async.test.ts`, `test/read-trackinfo.test.ts`, or `test/read-allocation-limits.test.ts` suite                   |

Use nested `describe` groups for related chunks, frames or behaviors, with descriptive `it` names.
Assert with `expect`; `describe`, `it`, `expect` and `vi` are globals and are not imported.
Use `async`/`await`, and `for...of` or `it.each` to generate tests.
Keep format variants and input adapters together, and reuse `Parsers` from `test/helpers/metadata-parsers.ts`
when checking the same fixture across supported input APIs. Retain issue/PR references in comments
or case names as context. Create a new test file when introducing a format or a distinct shared concern.
Keep synthetic fixture builders local to their group; builders used by multiple suites live in
`test/helpers`, such as `mp4-boxes.ts`, `ogg.ts`, `wav.ts` and `id3v2.ts`. Use `sampleFile` and `readSample`
from `test/helpers/util.ts` to locate or read a fixture.

## Issues and pull requests

For issues and PRs concerning audio or metadata formats, cite the relevant formal specification.
Include a link, the specification version, and the section, field, or frame that defines the expected behavior.
Explain how the reported behavior or proposed change relates to that requirement.
If no formal specification is available, state this and identify the reference used.

PR descriptions should state which issue is resolved. Leave test validation details to CI.

## Checks

Run `yarn compile:dev` to compile the source and tests.
Run `yarn test` for the test suite and `yarn lint` to check code and Markdown.

Run `yarn build:test` for a clean development build of the source and tests.
Run `yarn test:compiled` to test an existing build without cleaning or recompiling it. CI uses this command to test
the downloaded build artifacts on each runtime.

Run `yarn test-coverage` for a clean development build followed by coverage, or `yarn test-coverage:compiled` to collect coverage from an existing development build.

Run `yarn test:watch` to rebuild and rerun tests after changing TypeScript sources or compiler configuration.
Each run cleans generated library and test files before compilation so deleted or renamed tests do not leave stale
JavaScript behind.
Generated JavaScript and declaration files do not trigger a rebuild.

Use the Vitest integration in your editor with `vitest.config.ts` and the project root as the working directory. Reader and writer tests use Vitest assertions and share the same runner.
