# Fixture with tags in a track

`chapter-track-comments.m4b` is muxed by FFmpeg from a generated tone; no third-party recording is used. The file has
the tags artist "Sample Author", album "Chapter Comments" and comment "Blurb", and the chapters "Chapter 1" and
"Chapter 10".

A `udta/meta/ilst` with two `©cmt` items, "Chapter 1" and "Chapter 10", is appended to the QuickTime chapter track
afterwards. Those are tags of the track, not of the file: `ffprobe -v error -show_entries format_tags:stream_tags <file>`
reports them on the stream, and only "Blurb" as the comment of the file.
