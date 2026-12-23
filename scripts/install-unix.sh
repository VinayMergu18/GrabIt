#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
os_name="$(uname -s)"
architecture="$(uname -m)"
case "$os_name-$architecture" in
  Linux-x86_64)
    rid="linux-x64"
    manifest_dirs=(
      "$HOME/.config/google-chrome/NativeMessagingHosts"
      "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    )
    ;;
  Linux-aarch64|Linux-arm64)
    rid="linux-arm64"
    manifest_dirs=(
      "$HOME/.config/google-chrome/NativeMessagingHosts"
      "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    )
    ;;
  Darwin-x86_64)
    rid="osx-x64"
    manifest_dirs=(
      "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
      "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    )
    ;;
  Darwin-arm64)
    rid="osx-arm64"
    manifest_dirs=(
      "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
      "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
      "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    )
    ;;
  *) echo "Unsupported OS/architecture: $os_name-$architecture" >&2; exit 1 ;;
esac

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  if [[ "$os_name" == Darwin ]] && command -v brew >/dev/null &&
      read -r -p "Node.js 22+ is required. Install it with Homebrew now? [y/N] " answer &&
      [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    brew install node
  elif [[ "$os_name" == Linux ]] &&
      read -r -p "Node.js 22+ is required. Try your Linux package manager now? [y/N] " answer &&
      [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    if command -v apt-get >/dev/null; then
      sudo apt-get update
      sudo apt-get install -y nodejs npm
    elif command -v dnf >/dev/null; then
      sudo dnf install -y nodejs npm
    elif command -v pacman >/dev/null; then
      sudo pacman -S --needed nodejs npm
    else
      echo "No supported package manager found; install Node.js 22+ manually." >&2
      exit 1
    fi
  else
    echo "Install Node.js 22+ and npm with your OS package manager or from https://nodejs.org, then rerun." >&2
    exit 1
  fi
fi

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Node.js/npm were not found after installation. Restart your shell and rerun." >&2
  exit 1
fi
node_major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
if (( node_major < 22 )); then
  echo "Node.js 22+ is required; found $(node --version). Use the official Node.js instructions if your package manager is older." >&2
  exit 1
fi

extension_id="$(node "$repo_root/scripts/get-extension-id.js" "$repo_root/extension/manifest.json")"
if [[ ! "$extension_id" =~ ^[a-p]{32}$ ]]; then
  echo "Could not derive a valid Chrome extension ID from the extension manifest." >&2
  exit 1
fi

host_source="$repo_root/native-host/publish/$rid/GrabitServer"
if [[ ! -x "$host_source" ]]; then
  if command -v dotnet >/dev/null &&
      read -r -p "Native host binary missing. Build it with the installed .NET 10 SDK now? [y/N] " answer &&
      [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    dotnet publish "$repo_root/native-host/GrabIt.NativeHost.csproj" --configuration Release --runtime "$rid" --self-contained true -p:PublishSingleFile=true --output "$repo_root/native-host/publish/$rid"
  else
    echo "Native host binary missing: $host_source" >&2
    echo "Download a platform release bundle or install the .NET 10 SDK and rerun this installer." >&2
    exit 1
  fi
fi
if [[ ! -x "$host_source" ]]; then
  echo "Native host build did not create an executable at $host_source." >&2
  exit 1
fi

install_root="$HOME/.local/share/GrabIt"
mkdir -p "$install_root/server" "$install_root/logs" "${manifest_dirs[@]}"
install -m 755 "$host_source" "$install_root/GrabitServer"
install -m 644 "$repo_root/server/index.js" "$repo_root/server/package.json" "$repo_root/server/package-lock.json" "$install_root/server/"
cp -R "$repo_root/server/modules" "$install_root/server/"
(cd "$install_root/server" && npm ci --omit=dev --ignore-scripts)
printf '%s' "$extension_id" > "$install_root/extension-id.txt"

node -e 'const fs = require("node:fs"); const path = require("node:path"); const [root, id] = process.argv.slice(1); fs.writeFileSync(path.join(root, "com.grabit.native.json"), JSON.stringify({ name: "com.grabit.native", description: "Starts and manages the GrabIt local download server", path: path.join(root, "GrabitServer"), type: "stdio", allowed_origins: [`chrome-extension://${id}/`] }, null, 2));' "$install_root" "$extension_id"
for manifest_dir in "${manifest_dirs[@]}"; do
  install -m 644 "$install_root/com.grabit.native.json" "$manifest_dir/com.grabit.native.json"
done
echo "GrabIt host registered for Chrome, Brave, and Edge ($rid). Restart your browser to activate it."
echo "Application files: $install_root"
for tool in yt-dlp gallery-dl ffmpeg; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "[OK] $tool detected."
  else
    echo "[WARNING] $tool not detected. It is optional and may be required for some downloads; see README.md for install choices."
  fi
done

if command -v python3 >/dev/null; then
  missing_tools=()
  for tool in yt-dlp gallery-dl; do
    command -v "$tool" >/dev/null 2>&1 || missing_tools+=("$tool")
  done
  if ((${#missing_tools[@]})) &&
      read -r -p "Install missing optional tools (${missing_tools[*]}) from PyPI for your user? [y/N] " answer &&
      [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]; then
    python3 -m pip install --user "${missing_tools[@]}"
  fi
else
  echo "Install Python 3 if you want to use pip for yt-dlp/gallery-dl."
fi
