#!/usr/bin/env bash
# One-line installer for Mac and Linux. Downloads the latest LocalShare and sets it up.
set -euo pipefail
REPO="krishnasmiles/localshare"   # <- replace with your GitHub user/repo
# Newest release that already has the file for this system (a release can exist before its Mac build finishes).
asset="LocalShare-mac.zip"; [ "$(uname -s)" = "Linux" ] && asset="LocalShare-linux.AppImage"
if [ -n "${VERSION:-}" ]; then URL="https://github.com/$REPO/releases/download/$VERSION/$asset"; else
URL="$(curl -fsSL "https://api.github.com/repos/$REPO/releases?per_page=10" | grep -o "https://[^\"]*/$asset" | head -1)"; fi
[ -n "$URL" ] || { echo "No build found yet. The cloud build may still be running - try again in a few minutes."; exit 1; }
case "$(uname -s)" in
  Darwin)
    tmp="$(mktemp -d)"; echo "Downloading LocalShare…"
    curl -fL --progress-bar "$URL" -o "$tmp/ls.zip"
    pkill -x LocalShare 2>/dev/null || true
    rm -rf /Applications/LocalShare.app
    ditto -x -k "$tmp/ls.zip" /Applications
    xattr -dr com.apple.quarantine /Applications/LocalShare.app 2>/dev/null || true
    rm -rf "$tmp"; open /Applications/LocalShare.app
    echo "Installed. LocalShare is open and will start at login." ;;
  Linux)
    dir="$HOME/.local/bin"; mkdir -p "$dir"
    curl -fL --progress-bar "$URL" -o "$dir/LocalShare.AppImage"
    chmod +x "$dir/LocalShare.AppImage"
    mkdir -p "$HOME/.config/autostart"
    printf '[Desktop Entry]\nType=Application\nName=LocalShare\nExec=%s --hidden\n' "$dir/LocalShare.AppImage" > "$HOME/.config/autostart/localshare.desktop"
    nohup "$dir/LocalShare.AppImage" >/dev/null 2>&1 &
    echo "Installed in $dir and set to start at login." ;;
  *) echo "Unsupported system"; exit 1 ;;
esac
