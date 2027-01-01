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

The two video fixtures hold 2 seconds of video and 1 second of audio, in fragments of five video frames:

```sh
ffmpeg -v error -f lavfi -i testsrc=size=64x64:rate=10:duration=2 -f lavfi -i sine=frequency=440:duration=1 -c:v mpeg4 -g 5 -c:a aac -b:a 32k -ar 22050 -ac 1 -bitexact -fflags +bitexact -movflags frag_keyframe test/samples/mp4/fragmented-moov-samples.mp4
ffmpeg -v error -f lavfi -i testsrc=size=64x64:rate=10:duration=2 -f lavfi -i sine=frequency=440:duration=1 -c:v mpeg4 -g 5 -c:a aac -b:a 32k -ar 22050 -ac 1 -bitexact -fflags +bitexact -movflags frag_keyframe+empty_moov test/samples/mp4/fragmented-empty-moov.mp4
```

In `fragmented-moov-samples.mp4` the first fragment is in the movie box, so its movie header gives 0.557 seconds, the duration of those samples only.
In `fragmented-empty-moov.mp4` the movie box holds no samples and its movie header gives no duration.

`fragmented-starts-at-1.mp4` is a DASH stream of 2 seconds of audio which is joined after its start: the initialization segment and the last three media segments.
Its first fragment starts at 1.02 seconds:

```sh
ffmpeg -v error -bitexact -f lavfi -t 2 -i sine=frequency=440:sample_rate=22050 -c:a aac -b:a 16k -f dash -seg_duration 0.5 stream.mpd
cat init-stream0.m4s chunk-stream0-00003.m4s chunk-stream0-00004.m4s chunk-stream0-00005.m4s > test/samples/mp4/fragmented-starts-at-1.mp4
```
