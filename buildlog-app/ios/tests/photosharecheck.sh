#!/bin/sh
# Compiles the Foundation-only part of PhotoSharePlugin.swift (between the BEGIN/END
# PhotoShareStore markers) with photosharecheck.swift and runs it on this Mac.
# Does not cover UIKit presentation, Capacitor bridging or a device; see the RUD-12 notes.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src="$here/../App/App/PhotoSharePlugin.swift"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sed -n '/^\/\/ BEGIN PhotoShareStore/,/^\/\/ END PhotoShareStore/p' "$src" > "$work/store.swift"
[ -s "$work/store.swift" ] || { echo "markers not found in $src"; exit 1; }
cp "$here/photosharecheck.swift" "$work/main.swift"
swiftc -swift-version 5 -O -o "$work/check" "$work/store.swift" "$work/main.swift"
"$work/check"
