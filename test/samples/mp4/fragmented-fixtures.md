# Fragmented MP4 fixtures

Generated with FFmpeg from a 1-second 440 Hz sine tone.
No external media was downloaded.
Commands run from the repository root:

```sh
ffmpeg -v error -f lavfi -i sine=frequency=440:duration=1 -c:a aac -b:a 32k -ar 22050 -ac 1 -bitexact -frag_duration 250000 -movflags frag_keyframe+empty_moov test/samples/mp4/fragmented-base-data-offset.m4a
ffmpeg -v error -f lavfi -i sine=frequency=440:duration=1 -c:a aac -b:a 32k -ar 22050 -ac 1 -bitexact -frag_duration 250000 -movflags dash+global_sidx test/samples/mp4/fragmented-sidx.m4a
```

Each file holds four movie fragments and a random access index (`mfra`) with 64-bit offsets.
In `fragmented-base-data-offset.m4a` each track fragment header holds the file offset of its movie fragment as base data offset.
In `fragmented-sidx.m4a` the track fragments are relative to their movie fragment, and a segment index (`sidx`) follows the movie.
Tests require no FFmpeg installation.
