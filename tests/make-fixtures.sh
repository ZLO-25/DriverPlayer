#!/usr/bin/env bash
# 產生自動化測試用的影音檔（需要 ffmpeg）。檔案很大，不 commit（已在 .gitignore）。
set -euo pipefail
OUT="${1:-tests/fixtures}"
mkdir -p "$OUT"
cd "$OUT"
F="ffmpeg -loglevel error -y"
$F -f lavfi -i testsrc2=size=640x360:rate=25 -f lavfi -i sine=frequency=440 -t 600 -c:v libx264 -preset ultrafast -b:v 1500k -g 50 -c:a aac -b:a 64k -movflags +faststart long_faststart.mp4
$F -f lavfi -i testsrc2=size=640x360:rate=25 -f lavfi -i sine=frequency=660 -t 120 -c:v libx264 -preset ultrafast -b:v 1000k -c:a aac moov_at_end.mp4
$F -f lavfi -i testsrc2=size=320x240:rate=25 -f lavfi -i sine=frequency=550 -t 30 -c:v libvpx-vp9 -b:v 300k -deadline realtime -c:a libopus clip.webm
$F -f lavfi -i testsrc2=size=320x240:rate=25 -f lavfi -i sine=frequency=500 -t 30 -c:v libx264 -preset ultrafast -c:a aac clip_h264.mkv
$F -f lavfi -i testsrc2=size=320x240:rate=25 -t 10 -c:v libx265 -preset ultrafast -tag:v hvc1 hevc.mp4 2>/dev/null
$F -f lavfi -i sine=frequency=330 -t 120 -b:a 128k song.mp3
$F -f lavfi -i sine=frequency=350 -t 60 -c:a aac song.m4a
$F -f lavfi -i sine=frequency=370 -t 30 song.flac
$F -f lavfi -i sine=frequency=390 -t 10 song.wav
printf '1\n00:00:01,000 --> 00:00:04,000\n第一行字幕\n\n2\n00:00:05,000 --> 00:00:08,500\nSecond line <i>italic</i>\n' > sub.srt
printf '1\r\n00:00:01,000 --> 00:00:04,000\r\n繁體中文字幕測試\r\n\r\n2\r\n00:00:05,000 --> 00:00:08,000\r\n第二句\r\n' | iconv -f utf-8 -t big5 > sub_big5.srt
echo "fixtures ready in $OUT"
