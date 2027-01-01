# CAF fixtures

`flac-24bit-ffmpeg.caf` contains 10 ms of generated mono silence at 48 kHz.
FFmpeg 8.1.1 writes zero to `mBitsPerChannel` and produces no Magic Cookie
chunk for this file. The first FLAC frame header declares 24 bits per sample.

Generate the fixture from the repository root.

```sh
ffmpeg -hide_banner -loglevel error -f lavfi -i anullsrc=r=48000:cl=mono \
  -t 0.01 -c:a flac -sample_fmt s32 -bits_per_raw_sample 24 \
  -fflags +bitexact -flags:a +bitexact -f caf test/samples/caf/flac-24bit-ffmpeg.caf
```
