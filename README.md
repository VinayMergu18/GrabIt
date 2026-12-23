# GrabIt

GrabIt is a free, local-first Chrome extension and companion download server. The
extension detects media and offers browser-managed downloads or server-backed
downloads through `yt-dlp` and optional tools. The server listens only on
`127.0.0.1`; it does not upload browsing history or downloads to a GrabIt
service.

Use GrabIt only for content you are authorized to download, and follow the
website's terms, copyright rules, and applicable law. GrabIt does not promise
that every website or media format will work.

## Status and support

| Component | Current support |
|---|---|
| Browser | Chrome desktop, Manifest V3 |
| Native host installers | Windows, macOS, and Linux; x64 and arm64 host builds |
| Server runtime | Node.js 22 or newer |
| Browser-managed stream worker | Runs in the extension; does not need the local server for its supported flows |

Chrome is the first native-host target. Edge, Firefox, Opera, and minimum browser
versions are not certified by the current installer. Do not rely on the
previously advertised cross-browser compatibility until those targets have
separate manifests, installers, and CI coverage.

## Install

### 1. Install prerequisites

- Windows users: download and extract `GrabIt-win-x64.zip` from GitHub Releases,
  then run `GrabItSetup.exe`. It installs the local host and server, offers to
  install missing tools with winget, copies the extension to
  `%LOCALAPPDATA%\GrabIt\extension`, and opens Chrome's extensions page when
  needed. Load that folder as an unpacked extension; the installer derives its
  fixed Chrome ID automatically. If you already loaded an older GrabIt copy,
  remove that unpacked entry once before loading this folder.
- Running the standalone `GrabItSetup.exe` from a release downloads the
  matching Windows source bundle first. Internet access is required.
- For development from a source checkout, install Node.js 22+ and load
  `extension/` as an unpacked extension from `chrome://extensions`.

The installers do not silently install system packages or execute downloaded
third-party binaries. Choose an installation source you trust:

| Tool | Windows | macOS | Linux |
|---|---|---|---|
| Node.js | `OpenJS.NodeJS.LTS` (winget) | Homebrew (`brew install node`) or the official installer | Distribution package manager or the official Node.js instructions |
| yt-dlp | `yt-dlp.yt-dlp` (winget) | Homebrew or `python3 -m pip install --user yt-dlp` | Distribution package manager or `python3 -m pip install --user yt-dlp` |
| gallery-dl | `mikf.gallery-dl` (winget, optional) | `python3 -m pip install --user gallery-dl` | `python3 -m pip install --user gallery-dl` |
| ffmpeg | `Gyan.FFmpeg.Shared` (winget) | Homebrew (`brew install ffmpeg`) | Distribution package manager |

The Windows installer uses exact winget package IDs, asks before installing,
and verifies that required commands are available afterward. Review package
publisher information with `winget show --id <package-id> --exact` if you want
to inspect a package before accepting. Restart Chrome after installing tools
so the native host receives the updated `PATH`.

### Build the Native Messaging host from source

Windows release bundles contain `GrabItSetup.exe`, a compact installer and
Native Messaging host; end users do not need the .NET SDK. The other platform
hosts use the self-contained .NET 10 application. To build those, choose your
computer's OS and architecture from the repository root:

```powershell
dotnet publish native-host\GrabIt.NativeHost.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o native-host\publish\win-x64
```

```bash
dotnet publish native-host/GrabIt.NativeHost.csproj -c Release -r linux-x64 --self-contained true -p:PublishSingleFile=true -o native-host/publish/linux-x64
# macOS Apple silicon: osx-arm64; Intel macOS: osx-x64
# Linux ARM64: linux-arm64; Windows ARM64: win-arm64
```

The tagged-release workflow builds the host and attaches source bundles and
the Windows setup executable to GitHub Releases. If using the Windows
`install-windows.bat` script directly from a source checkout, first build a
Windows host with the command above; the release `GrabItSetup.exe` handles this
automatically from its bundle.

### Register the host manually

The installer copies the server files, installs locked npm dependencies,
registers Chrome's Native Messaging host for the current user, and binds it to
the fixed extension ID derived from the public key in `extension/manifest.json`.
No ID prompt is needed. Host registration is per-user; winget may request
elevation for a tool package depending on its installer.

Windows:

```bat
install-windows.bat
```

macOS or Linux (run from the repository root):

```bash
bash scripts/install-unix.sh
```

Restart Chrome after registering the host. When the extension popup opens, the
hidden `GrabitServer` host starts the local server. It shuts down after its
download queue has no queued, retrying, or active jobs, HTTP requests, or
playlist enrichment work for 15 seconds. Queue state is persisted so
interrupted server downloads can be recovered when the server starts again.
The installed host starts only after the extension popup requests it; it is not
registered as a login startup task or system service.

Downloads default to folders under `%USERPROFILE%\Downloads\GrabIt`. Change a
folder in the popup's **Settings** tab under YouTube, Instagram, or Web; the
extension saves each change automatically for server-backed downloads. These
choices persist in `%LOCALAPPDATA%\GrabIt\server\data\settings.json` across
Chrome and server restarts and installer updates. Resetting settings restores
the defaults. Browser-managed stream downloads are saved by Chrome under its
default `Downloads\Streams` folder.

The uninstall scripts unregister the host and preserve application files,
settings, history, cookies, and logs. Use `scripts/uninstall-windows.ps1` on
Windows or `bash scripts/uninstall-unix.sh` on macOS/Linux; remove the
application directory yourself only after backing up any data you want to keep.

## Usage

1. Browse to a page with media and open the GrabIt toolbar popup.
2. Select a detected stream or use the site-specific download options.
3. Use the queue and history views to monitor server-backed downloads.
4. On a YouTube playlist, open the **VIDEOS** tab to select positions and
   inclusive ranges (for example `1,2,4-9` or descending `9-1`).

Some streams are processed in the browser and do not require the server. Other
downloads require the native host, Node.js, and applicable media tools. The
extension reports an error if the native host is not installed or the server
cannot start.

## Local data and privacy

Server data is stored under `server/data/` in a source checkout, or in the
application install directory for an installed host:

| File | Contents |
|---|---|
| `settings.json` | Download and application preferences |
| `history.json` | Local download history |
| `queue.json` | Persisted server download queue |
| `cookies.txt` | Cookies explicitly imported or extracted for supported workflows |
| `server-token` | Per-install token used to authenticate extension requests |

Treat cookies, tokens, logs, and history as private. Do not attach them to public
bug reports. The server binds to loopback, checks the Chrome extension origin,
and requires the per-install token for HTTP and WebSocket requests. This is a
local application boundary, not a substitute for keeping the computer and its
user account secure.

## Development and tests

```powershell
cd server
npm ci
npm audit
npm test
```

The extension's source is under `extension/`; the local server is under
`server/`. The `extension/scripts/background/THIRD_PARTY_LICENSES.txt` file
records notices for bundled third-party browser assets. The GitHub Actions
workflow runs server tests on Node.js 22 and 24, validates the extension
manifest, and builds the Native Messaging host.

## Dependency and packaging choices

The Windows setup executable is a small online installer. It installs
Node.js, yt-dlp, and FFmpeg through winget with consent; gallery-dl is optional.
Tool packages are downloaded separately, so the installer stays small while
the total setup still depends on which tools are missing. Three future
distribution options are:

1. **Bundled desktop installer:** ship a pinned Node runtime and selected tools
   for each OS/architecture. This gives the smoothest setup, but increases
   release size and requires license/notice review, signed updates, and frequent
   security updates for every bundled component.
2. **Package-manager bootstrapper:** detect `winget`/Python on Windows,
   Homebrew on macOS, and apt/dnf/pacman or another supported manager on Linux.
   Ask before installing, pin/verify versions and sources, and provide a manual
   fallback when a manager or package is unavailable.
3. **Hybrid installer:** bundle only the Native Messaging
   host; detect Node and media tools; offer one-click package-manager commands
   with explicit consent; retain a manual install path. Later, bundle the most
   commonly needed runtime/tools if the project can maintain signed updates and
   notices for them.

The installer does not bundle a Node/media-tool runtime. Choosing between
these distribution models remains open. The extension public key fixes its
Chrome ID for Native Messaging. The matching private signing key is not in the
repository or release bundles; keep a secure backup before publishing updates
to a browser store, since losing it prevents signing updates under the same ID.

## Public release gates

The Native Messaging host and OS installers are new and still need clean-machine
end-to-end testing on every advertised OS/architecture. Store publication also
requires maintaining the extension signing key, signed/notarized binaries where
required, dependency update and vulnerability processes, a permissions review,
and verification that the MIT project license is compatible with all source
provenance and contributor rights. GitHub release bundles include SHA-256
checksums, but are not currently code-signed.

## Contributing and support

Please include the GrabIt version, Chrome version, OS/architecture, steps to
reproduce, and relevant sanitized logs when reporting a bug. Do not include
cookies, authorization tokens, or private download URLs. Security issues should
be reported privately as described in [SECURITY.md](SECURITY.md).

## License

GrabIt project code is provided under the MIT License; see [LICENSE](LICENSE).
Bundled third-party components retain their own licenses and notices.

See [PRIVACY.md](PRIVACY.md) for the local-data and permission summary. Before
publishing to a browser store, complete that store's privacy disclosures and
review the extension's broad site permissions.
