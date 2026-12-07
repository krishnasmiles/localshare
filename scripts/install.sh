#!/usr/bin/env bash
# One-line installer for Mac and Linux. Downloads the latest LocalShare and sets it up.
set -euo pipefail
REPO="krishnasmiles/localshare"   # <- replace with your GitHub user/repo
BASE="https://github.com/$REPO/releases/latest/download"
case "$(uname -s)" in
  Darwin)
    tmp="$(mktemp -d)"; echo "Downloading LocalShare…"
    curl -fL --progress-bar "$BASE/LocalShare-mac.zip" -o "$tmp/ls.zip"
    pkill -x LocalShare 2>/dev/null || true
    rm -rf /Applications/LocalShare.app
    ditto -x -k "$tmp/ls.zip" /Applications
    xattr -dr com.apple.quarantine /Applications/LocalShare.app 2>/dev/null || true
    rm -rf "$tmp"; open /Applications/LocalShare.app
    echo "Installed. LocalShare is open and will start at login." ;;
  Linux)
    dir="$HOME/.local/bin"; mkdir -p "$dir"
    curl -fL --progress-bar "$BASE/LocalShare-linux.AppImage" -o "$dir/LocalShare.AppImage"
    chmod +x "$dir/LocalShare.AppImage"
    mkdir -p "$HOME/.config/autostart"
    printf '[Desktop Entry]\nType=Application\nName=LocalShare\nExec=%s --hidden\n' "$dir/LocalShare.AppImage" > "$HOME/.config/autostart/localshare.desktop"
    nohup "$dir/LocalShare.AppImage" >/dev/null 2>&1 &
    echo "Installed in $dir and set to start at login." ;;
  *) echo "Unsupported system"; exit 1 ;;
esac
