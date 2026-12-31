#!/bin/bash
# Temporary: where macOS keeps the crash alert's words, and what the alert is made of.
sw_vers
defaults read com.apple.CrashReporter DialogType; defaults read com.apple.CrashReporter
for d in /System/Library/CoreServices /System/Library/PrivateFrameworks /System/Library/Frameworks/ApplicationServices.framework; do
  grep -rlaE "quit unexpectedly" $d --include='*.strings' --include='*.loctable' --include='*.stringsdict' 2>/dev/null
done
for f in $(for d in /System/Library/CoreServices /System/Library/PrivateFrameworks; do find $d \( -name '*.loctable' -o -name '*.strings' \) 2>/dev/null; done | grep -v " " ); do
  plutil -convert xml1 -o - "$f" 2>/dev/null | grep -qE "quit unexpectedly|is not responding" && echo "HAS $f"
done
