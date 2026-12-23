'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parsePlaylistSelection } = require('../modules/playlist-selection');

test('parses comma-separated positions and inclusive ranges', () => {
  assert.deepEqual(
    parsePlaylistSelection('1, 2,3,4,9-15', 20),
    [1, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15]
  );
});

test('supports descending ranges and removes duplicate positions', () => {
  assert.deepEqual(parsePlaylistSelection('9-6,7,2', 10), [9, 8, 7, 6, 2]);
});

test('ignores repeated commas but rejects invalid and out-of-range values', () => {
  assert.deepEqual(parsePlaylistSelection('1,,4,', 5), [1, 4]);
  assert.throws(() => parsePlaylistSelection('2-x', 5), /Invalid video number or range/);
  assert.throws(() => parsePlaylistSelection('6', 5), /between 1 and 5/);
});

test('empty selection means all videos and empty playlists select none', () => {
  assert.deepEqual(parsePlaylistSelection('', 3), [1, 2, 3]);
  assert.deepEqual(parsePlaylistSelection(' ', 0), []);
});
