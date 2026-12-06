# QuickTime chapter-track fixture

`quicktime-chapters.m4b` is independently muxed by FFmpeg, not by the music-metadata writer. It contains ten seconds of a generated 440 Hz sine wave, mono AAC, and only QuickTime chapters (no Nero `chpl` list). No third-party recording is used.

Chapters start at 0, 3 and 7 seconds, and the final chapter ends at 9 seconds. The chapter track has one edit, which presents its three samples from media time zero. Reader tests replace that edit to delay or shorten the chapters. Writer tests use this independent input to generate a delayed first chapter through an empty edit followed by a unit-rate media edit, without an extra untitled chapter sample.

The tests expect a movie timescale of 22050, which the command pins: the default depends on the FFmpeg version.

Regenerate from the repository root:

```sh
ffmpeg -hide_banner -v error -y \
  -f lavfi -i 'sine=frequency=440:sample_rate=22050:duration=10' \
  -i test/samples/mp4/quicktime-chapters.ffmetadata \
  -map 0:a -map_chapters 1 -c:a aac -b:a 32k \
  -movflags +faststart+disable_chpl -movie_timescale 22050 \
  test/samples/mp4/quicktime-chapters.m4b
```

Inspect chapters independently with `ffprobe -v error -show_chapters -of json <file>`. Decode the original and a rewritten file with `ffmpeg -v error -xerror -i <file> -map 0:a:0 -f hash -hash sha256 -`; matching hashes establish decoded audio sample-data preservation, not playback timing (the hash muxer ignores timestamps) or native QuickTime Player UI compatibility.
