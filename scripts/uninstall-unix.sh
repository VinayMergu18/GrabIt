#!/usr/bin/env bash
set -euo pipefail

case "$(uname -s)" in
  Linux) manifest="$HOME/.config/google-chrome/NativeMessagingHosts/com.grabit.native.json" ;;
  Darwin) manifest="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.grabit.native.json" ;;
  *) echo "Unsupported operating system." >&2; exit 1 ;;
esac

rm -f "$manifest"
echo "GrabIt Native Messaging registration removed."
echo "Application files and user data were preserved under $HOME/.local/share/GrabIt."
