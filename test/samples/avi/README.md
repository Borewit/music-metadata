# AVI fixtures

Generated with FFmpeg 9, each from a test pattern and a sine wave.

```sh
ffmpeg -f lavfi -i "testsrc=s=32x24:r=10" -f lavfi -i "sine=f=440:r=22050" -t 2 -c:v mpeg4 -q:v 20 -c:a libmp3lame -b:a 32k -ac 1 -metadata title="AVI title" -metadata artist="AVI artist" -fflags +bitexact -flags:v +bitexact -flags:a +bitexact video-audio.avi
ffmpeg -f lavfi -i "testsrc=s=32x24:r=25" -t 1.2 -c:v mjpeg -q:v 20 -fflags +bitexact -flags:v +bitexact video-only.avi
ffmpeg -f lavfi -i "sine=f=440:r=8000" -t 1.5 -c:a pcm_s16le -ac 1 -fflags +bitexact audio-only.avi
```
