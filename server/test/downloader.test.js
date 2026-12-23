'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  formatGalleryDlFailure,
  isGalleryDlFailureFatal,
  classifyDownloadError
} = require('../modules/downloader');

test('gallery-dl urllib3 compatibility errors include the actionable cause', () => {
  const message = formatGalleryDlFailure(
    `AttributeError: module 'urllib3.connection' has no attribute 'create_urllib3_context'`,
    1
  );

  assert.match(message, /incompatible with the installed urllib3 version/i);
  assert.match(message, /same Python environment used by gallery-dl/i);
});

test('gallery-dl failures preserve useful stderr details', () => {
  assert.equal(
    formatGalleryDlFailure('ERROR: login required', 1),
    'gallery-dl exited with code 1: ERROR: login required'
  );
});

test('gallery-dl exit code 1 with the urllib3 traceback is a fatal failure', () => {
  const traceback = `AttributeError: module 'urllib3.connection' has no attribute 'create_urllib3_context'`;
  assert.equal(isGalleryDlFailureFatal(1, 0, traceback), true);
  assert.equal(isGalleryDlFailureFatal(1, 1, traceback), true);
});

test('gallery-dl exit code 1 with downloaded files remains a partial success', () => {
  assert.equal(isGalleryDlFailureFatal(1, 1, 'Some files were skipped'), false);
  assert.equal(isGalleryDlFailureFatal(2, 1, 'Fatal error'), true);
});

test('gallery-dl exit code 1 for already-existing files is not treated as fatal', () => {
  assert.equal(isGalleryDlFailureFatal(1, 0, 'File already exists; skipping'), false);
});

test('download errors distinguish transient failures from non-retryable availability errors', () => {
  assert.deepEqual(classifyDownloadError(new Error('HTTP Error 429: Too Many Requests')), {
    retryable: true,
    category: 'rate_limit',
    delayMs: 30000
  });
  assert.equal(classifyDownloadError(new Error('ECONNRESET')).category, 'network');
  assert.equal(classifyDownloadError(new Error('Video is private')).retryable, false);
  assert.equal(classifyDownloadError(new Error('Requested format is not available')).retryable, false);
});

test('HTTP 403 is classified for a single alternate YouTube extraction attempt', () => {
  assert.deepEqual(classifyDownloadError(new Error('HTTP Error 403: Forbidden')), {
    retryable: true,
    category: 'forbidden',
    delayMs: 5000,
    alternateExtractor: true
  });
});
