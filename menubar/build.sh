#!/usr/bin/env bash
# Builds "CineHarbor Menu.app", the icon in the Mac's menu bar, and packs it for the release:
#   bash menubar/build.sh <out dir> [version]   ->  <out dir>/CineHarbor Menu.app and <out dir>/menubar.tar.gz
# macOS only (it needs swiftc and AppKit, from the Xcode command line tools). No Xcode project: one Swift file.
# Signed ad hoc (`codesign -s -`): Apple silicon runs no program without a signature, and Gatekeeper never
# looks at it, since Core writes it from the update package and it carries no quarantine flag.
set -euo pipefail
OUT="${1:?usage: bash menubar/build.sh <out dir> [version]}"
VERSION="${2:-0.0.0}"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$OUT/CineHarbor Menu.app"

[[ "$(uname -s)" == Darwin ]] || { echo "The menu bar icon is built on macOS only." >&2; exit 1; }
rm -rf "$APP" "$OUT/menubar.tar.gz"
mkdir -p "$APP/Contents/MacOS"
swiftc -O -parse-as-library -target arm64-apple-macos12.0 -framework AppKit \
  -o "$APP/Contents/MacOS/CineHarborMenu" "$HERE/CineHarborMenu.swift"
sed "s/__VERSION__/$VERSION/g" "$HERE/Info.plist" > "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist"
codesign --force --sign - --timestamp=none "$APP"
codesign --verify --strict --verbose=2 "$APP"
lipo -archs "$APP/Contents/MacOS/CineHarborMenu" | grep -qw arm64
# No "._" files beside each file (macOS's tar keeps extended attributes that way): they would break the seal.
COPYFILE_DISABLE=1 tar --no-xattrs -czf "$OUT/menubar.tar.gz" -C "$OUT" "CineHarbor Menu.app"
echo "==> $OUT/menubar.tar.gz"
