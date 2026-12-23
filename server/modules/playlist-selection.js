'use strict';

const MAX_SELECTED_VIDEOS = 10000;

function parsePlaylistSelection(expression, maxPosition) {
  if (!Number.isSafeInteger(maxPosition) || maxPosition < 0) {
    throw new Error('Playlist video count is invalid');
  }

  const input = String(expression ?? '').trim();
  if (!input) return Array.from({ length: maxPosition }, (_, index) => index + 1);

  const selected = [];
  const seen = new Set();
  const tokens = input.split(',').map(token => token.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error('Enter video numbers or ranges');

  const addPosition = position => {
    if (!Number.isSafeInteger(position) || position < 1 || position > maxPosition) {
      throw new Error(`Video number must be between 1 and ${maxPosition}`);
    }
    if (!seen.has(position)) {
      seen.add(position);
      selected.push(position);
      if (selected.length > MAX_SELECTED_VIDEOS) {
        throw new Error(`Select no more than ${MAX_SELECTED_VIDEOS} videos at once`);
      }
    }
  };

  for (const token of tokens) {
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 1 || end < 1 || start > maxPosition || end > maxPosition) {
        throw new Error(`Video range "${token}" must be between 1 and ${maxPosition}`);
      }
      const step = start <= end ? 1 : -1;
      for (let position = start; ; position += step) {
        addPosition(position);
        if (position === end) break;
      }
      continue;
    }

    if (!/^\d+$/.test(token)) {
      throw new Error(`Invalid video number or range: "${token}"`);
    }
    addPosition(Number(token));
  }

  return selected;
}

module.exports = { parsePlaylistSelection };
