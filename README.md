# garmin_music_node - overview

Inspired by the garmin_music python script https://github.com/rbbrdckybk/garmin_music 

This node script is passed the path to an existing .m3u playlist as its input.
It uses the name of the playlist file (excluding the .m3u part), preserving its original casing, as the output directory name under GARMIN/Music in this directory. e.g. if the playlist is called Running, then the output files will be in GARMIN/Music/Running

It takes each music file listed in the playlist and does two things:
1. It ensures that the bitrate is at or under 320kbps. If it is higher, it will make a system call to ffmpeg to create a new file with 320kbps and copy all meta data and album artwork from the source to the new file
2. Remove a track number or a disk-track prefix from the beginning of the filename when followed by a space, hyphen, or period, such as `06 Haddaway.mp3`, `01-Song.mp3`, `01 - Song.mp3`, `01. Song.mp3`, or `1-06 Song.mp3`. Replace any German umlaut characters with their 'long' non-umlaut version. Spaces are allowed in MP3 filenames, but consecutive whitespace is collapsed to a single space. Replace any characters that are not a-z, A-Z, 0-9, spaces, `_`, or `-` in the filename with an underscore, remove spaces around underscores, then collapse consecutive underscores to a single underscore. Remove trailing hyphens and underscores from the filename stem. Convert the resulting filename to lowercase.
Create a new .m3u8 playlist in the destination directory without the `#EXTM3U` header. The playlist paths use updated filenames and are relative to GARMIN/, so start with `Music/`.

## Usage

Install the Node dependencies and build the script:

```bash
npm install
npm run build
```

Run it with the path to an existing playlist:

```bash
node dist/garmin_music.js /absolute/path/to/Running.m3u
```

Preview the changes without creating or modifying files:

```bash
node dist/garmin_music.js --dry-run /absolute/path/to/Running.m3u
# Short form:
node dist/garmin_music.js -n /absolute/path/to/Running.m3u
```

The script requires `ffmpeg` and `ffprobe` to be available in `PATH`. Tracks with an audio
bitrate above 320 kbps are transcoded to MP3 at 320 kbps; metadata and artwork are preserved
where supported. Tracks at or below 320 kbps are copied unchanged. The output playlist and
tracks are written to `GARMIN/Music/<playlist-name>/`.