# Offline LibAV worker assets

Copy these three files from `VDown/download_worker/` into this directory without renaming them:

- `main.js`
- `libav-6.5.7.1-h264-aac-mp3.wasm.mjs`
- `libav-6.5.7.1-h264-aac-mp3.wasm.wasm`

They are used only by the Stream tab for HLS streams with separate audio/video tracks and segmented DASH streams. The extension never sends those downloads to the local GrabIt server.
