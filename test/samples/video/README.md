# Video duration fixtures

Generated with FFmpeg: a test pattern of 32x24 pixels at 10 frames per second, and a 440 Hz sine tone.
No external media was downloaded.
A file is named `<variant>-v<seconds of video>-a<seconds of audio>`.
Commands run from this folder:

```sh
FF="ffmpeg -hide_banner -loglevel error -y -bitexact"
V3="-f lavfi -t 3 -i testsrc=size=32x24:rate=10"
V2="-f lavfi -t 2 -i testsrc=size=32x24:rate=10"
A3="-f lavfi -t 3 -i sine=frequency=440:sample_rate=22050"
A2="-f lavfi -t 2 -i sine=frequency=440:sample_rate=22050"
MPEG4="-c:v mpeg4 -b:v 20k"
VP8="-c:v libvpx -b:v 20k"
AAC="-c:a aac -b:a 16k"
OPUS="-c:a libopus -b:a 12k"

# MP4, QuickTime and 3GPP
$FF $V3 $A2 $MPEG4 $AAC moov-at-end-v3-a2.mp4
$FF $V2 $A3 $MPEG4 $AAC -movflags +faststart moov-at-start-v2-a3.mp4
$FF $V3 $A2 $MPEG4 $AAC -movflags +frag_keyframe+empty_moov+default_base_moof fragmented-v3-a2.mp4
$FF -itsoffset 1 $V2 $A3 $MPEG4 $AAC -movflags +faststart video-starts-at-1-v2-a3.mp4
$FF $V2 -itsoffset 1.5 -f lavfi -t 1 -i sine=frequency=440:sample_rate=22050 $MPEG4 $AAC -movflags +faststart audio-starts-at-1.5-v2-a1.mp4
$FF $V3 $MPEG4 -movflags +faststart video-only-v3.mp4
$FF $V3 $A2 $MPEG4 $AAC quicktime-v3-a2.mov
$FF $V3 $A2 $MPEG4 $AAC 3gpp-v3-a2.3gp
$FF $V3 $A2 $MPEG4 $AAC -movflags +dash+global_sidx dash-sidx-v3-a2.mp4
$FF $V3 $A2 $A3 -map 0 -map 1 -map 2 $MPEG4 $AAC -movflags +faststart two-audio-tracks-v3-a2-a3.mp4
$FF $V3 $A2 $MPEG4 $AAC -timecode 01:00:00:00 timecode-v3-a2.mov
$FF $V3 $A2 $MPEG4 -bf 2 $AAC -movflags +faststart b-frames-v3-a2.mp4
$FF $V3 $A2 -c:v libopenh264 -b:v 20k -pix_fmt yuv420p $AAC -movflags +faststart h264-v3-a2.mp4
$FF $V3 $A2 -c:v libsvtav1 -preset 12 -b:v 20k -s 64x64 $AAC -movflags +faststart av1-v3-a2.mp4
$FF $V3 $A2 -c:v mjpeg -q:v 31 $AAC motion-jpeg-v3-a2.mov

# From a copy of 3 seconds of video and 2 seconds of audio: rotated, and with the first second cut off by an edit list
$FF $V3 $A2 $MPEG4 $AAC -movflags +faststart source.mp4
$FF -display_rotation 90 -i source.mp4 -c copy -movflags +faststart rotated-90-v3-a2.mp4
$FF -ss 1 -i source.mp4 -c copy -movflags +faststart trimmed-start-v2-a1.mp4
rm source.mp4

# Matroska and WebM; "live" has no duration in the header, as a browser records it
$FF $V3 $A2 $VP8 $OPUS webm-v3-a2.webm
$FF $V2 $A3 $VP8 $OPUS webm-v2-a3.webm
$FF $V3 $A2 $MPEG4 $AAC matroska-v3-a2.mkv
$FF $V3 $A2 $VP8 $OPUS -f webm -live 1 webm-live-v3-a2.webm
$FF $V3 $VP8 -f webm -live 1 webm-live-video-only-v3.webm
$FF $V3 $A2 $VP8 $OPUS -cues_to_front 1 index-at-start-v3-a2.webm
$FF $V3 $A2 $A3 -map 0 -map 1 -map 2 $VP8 $OPUS two-audio-tracks-v3-a2-a3.webm
$FF $V3 $A2 -c:v libvpx-vp9 -b:v 20k $OPUS vp9-v3-a2.webm
$FF $V3 $A2 -c:v libsvtav1 -preset 12 -b:v 20k -s 64x64 $OPUS av1-v3-a2.webm
$FF $V3 $A2 -c:v mpeg2video -b:v 20k -c:a mp2 -b:a 32k mpeg2-v3-a2.mkv
printf '1\n00:00:00,000 --> 00:00:04,000\nHello\n' > subtitles.srt
$FF $V3 $A2 -i subtitles.srt $MPEG4 $AAC -c:s srt subtitles-v3-a2-s4.mkv
rm subtitles.srt

# ASF (Windows Media)
$FF $V3 $A2 -c:v wmv2 -b:v 20k -c:a wmav2 -b:a 24k windows-media-v3-a2.wmv
$FF $V2 $A3 -c:v wmv2 -b:v 20k -c:a wmav2 -b:a 24k windows-media-v2-a3.wmv
$FF $V3 -c:v wmv2 -b:v 20k windows-media-video-only-v3.wmv

# Ogg
$FF $V3 $A2 -c:v libtheora -b:v 20k -c:a libvorbis theora-vorbis-v3-a2.ogv
$FF $V3 -c:v libtheora -b:v 20k theora-video-only-v3.ogv

# AVI
$FF $V2 $A3 $MPEG4 -c:a libmp3lame -b:a 16k avi-v2-a3.avi
```

## Browser recordings

`chrome-*` (Chrome 157) and `firefox-*` (Firefox 162) are recorded with `MediaRecorder` in a headless browser, for about 3 seconds:
a canvas of 32x24 pixels captured at 10 frames per second, and for the files with audio an oscillator.

```js
const stream = canvas.captureStream(10);
stream.addTrack(audioContext.createMediaStreamDestination().stream.getAudioTracks()[0]); // fed by an oscillator
const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 20000, audioBitsPerSecond: 12000 });
recorder.start();
setTimeout(() => recorder.stop(), 3000);
```

| File                                            | `mimeType`                   |
| ----------------------------------------------- | ---------------------------- |
| `chrome-vp8-opus.webm`, `firefox-vp8-opus.webm` | `video/webm;codecs=vp8,opus` |
| `chrome-vp9-video-only.webm`                    | `video/webm;codecs=vp9`      |
| `firefox-video-only.webm`                       | `video/webm`                 |
| `chrome-vp9-opus.mp4`                           | `video/mp4;codecs=vp9,opus`  |

Chrome writes the duration in the header when the recording stops, Firefox writes none.

## Use

Used by `test/read-video-duration.test.ts`, with the durations `ffprobe` gives as reference.
Tests require no FFmpeg installation.
