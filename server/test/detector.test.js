'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  applyYouTubeSizeMode,
  buildFullFormatsFromMeta,
  classifyStreamProtocol,
  detectYouTubeType
} = require('../modules/detector');

test('a YouTube watch URL with a playlist parameter remains a single video', () => {
  assert.equal(
    detectYouTubeType('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123'),
    'video'
  );
  assert.equal(
    detectYouTubeType('https://www.youtube.com/playlist?list=PL123'),
    'playlist'
  );
  assert.equal(
    detectYouTubeType('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123'),
    'video'
  );
});

test('YouTube format rows only show available resolutions and estimate merged sizes', () => {
  const { videoFormats } = buildFullFormatsFromMeta({
    duration: 100,
    filesize_approx: 5_000_000,
    formats: [
      { format_id: 'v1080', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 1080, filesize: 100_000_000 },
      { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 720, filesize: 40_000_000 },
      { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 10_000_000 }
    ]
  });

  assert.deepEqual(videoFormats.map(format => format.height), [1080, 720]);
  assert.equal(videoFormats[0].size, 110_000_000);
  assert.equal(videoFormats[0].sizeIsEstimate, false);
  assert.equal(videoFormats[0].isRecommended, false);
  assert.equal(videoFormats[1].isRecommended, true);
});

test('bitrate-derived YouTube sizes are marked as estimates', () => {
  const { videoFormats } = buildFullFormatsFromMeta({
    duration: 60,
    formats: [
      { format_id: 'v720', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 720, vbr: 500 },
      { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128 }
    ]
  });

  assert.equal(videoFormats[0].size, 4_710_000);
  assert.equal(videoFormats[0].sizeIsEstimate, true);
});

test('average mode estimates playlist video and audio totals from duration', () => {
  const result = applyYouTubeSizeMode({
    contentType: 'playlist',
    duration: 600,
    videoTotals: { 720: null },
    subtitleTotals: { 720: null },
    audioTotals: { mp3: null },
    entries: [{ id: 'one' }],
    enriching: true
  }, 'A');

  assert.equal(result.videoTotals[720], 172_500_000);
  assert.equal(result.audioTotals.mp3, 14_400_000);
  assert.equal(result.videoSubTotals[720], 172_504_000);
  assert.equal(result.enriching, false);
  assert.equal(result.entries.length, 1);
});

test('average mode estimates single-video and audio format sizes', () => {
  const result = applyYouTubeSizeMode({
    contentType: 'video',
    duration: 60,
    videoFormats: [{ height: 720, size: 1, available: true }],
    audioFormats: [{ fmt: 'mp3', size: 1 }]
  }, 'A');

  assert.equal(result.videoFormats[0].size, 17_250_000);
  assert.equal(result.videoSubFormats[0].size, 17_250_400);
  assert.equal(result.audioFormats[0].size, 1_440_000);
  assert.equal(result.estimatedSize, 17_250_000);
});

test('no-size mode clears all displayed single-video sizes', () => {
  const result = applyYouTubeSizeMode({
    contentType: 'video',
    estimatedSize: 10,
    videoFormats: [{ size: 10, available: true }],
    videoSubFormats: [{ size: 12, available: true }],
    audioFormats: [{ fmt: 'mp3', size: 5 }],
    videoTotals: { 720: 10 },
    subtitleTotals: { 720: 2 },
    videoSubTotals: { 720: 12 },
    audioTotals: { mp3: 7 }
  }, 'N');

  assert.equal(result.estimatedSize, null);
  assert.equal(result.videoFormats[0].size, null);
  assert.equal(result.videoSubFormats[0].size, null);
  assert.equal(result.audioFormats[0].size, null);
  assert.equal(result.videoTotals[720], null);
  assert.equal(result.subtitleTotals[720], null);
  assert.equal(result.videoSubTotals[720], null);
  assert.equal(result.audioTotals.mp3, null);
});

test('stream protocols classify HDS and Smooth Streaming manifest URLs', () => {
  assert.equal(classifyStreamProtocol('https://cdn.example/video.f4m?token=abc'), 'hds');
  assert.equal(classifyStreamProtocol('https://cdn.example/video.f4m?token=abc', { protocol: 'https' }), 'hds');
  assert.equal(classifyStreamProtocol('https://cdn.example/channel.ism/Manifest'), 'smoothstreaming');
  assert.equal(classifyStreamProtocol('https://cdn.example/channel.isml/manifest?token=abc'), 'smoothstreaming');
});
