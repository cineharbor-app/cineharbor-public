Real Blu-ray picture subtitles (PGS) for the parser's tests (core/test/pgs.test.ts), from FFmpeg's public test samples:

- `bluray-cut.sup`: the first 21 presentations of `https://samples.ffmpeg.org/sub/BluRay/title03_track2.sup`, cut at a
  segment boundary. The expected times in the test are FFmpeg 6.1's own decode of this file
  (`ffprobe -show_frames -show_entries subtitle=pts,num_rects`).
- `dark-text.sup`: the picture track of `https://samples.ffmpeg.org/sub/PGS/supsample.mkv`, taken out with
  `ffmpeg -map 0:s:0 -c:s copy -f sup` as CineHarbor does. Its text is dark (luminance 37 to 62) on a darker outline.
- `supsample.mkv`: `https://samples.ffmpeg.org/sub/PGS/supsample.mkv` as it is (23 KB, a film of 10 s with one picture
  subtitle track): the track is taken out with CineHarbor's own command and compared with the film's own packets.
