#!/usr/bin/env bash
set -euo pipefail

case "$(uname -s)" in
  Linux)
    manifests=(
      "$HOME/.config/google-chrome/NativeMessagingHosts/com.grabit.native.json"
      "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.grabit.native.json"
      "$HOME/.config/microsoft-edge/NativeMessagingHosts/com.grabit.native.json"
    )
    ;;
  Darwin)
    manifests=(
      "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.grabit.native.json"
      "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.grabit.native.json"
      "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.grabit.native.json"
    )
    ;;
  *) echo "Unsupported operating system." >&2; exit 1 ;;
esac

for manifest in "${manifests[@]}"; do
  rm -f "$manifest"
done
echo "GrabIt Native Messaging registrations removed from Chrome, Brave, and Edge."
echo "Application files and user data were preserved under $HOME/.local/share/GrabIt."
