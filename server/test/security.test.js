'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequestGuard, isAllowedOrigin, isAuthorized } = require('../modules/security');

const extensionId = 'abcdefghijklmnopabcdefghijklmnop';

test('allows only the configured Chrome extension origin', () => {
  assert.equal(isAllowedOrigin(`chrome-extension://${extensionId}`, extensionId), true);
  assert.equal(isAllowedOrigin('https://example.com', extensionId), false);
  assert.equal(isAllowedOrigin('chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba', extensionId), false);
  assert.equal(isAllowedOrigin(undefined, extensionId), false);
});

test('development mode accepts Chrome extension origins but not web origins', () => {
  assert.equal(isAllowedOrigin(`chrome-extension://${extensionId}`, null), true);
  assert.equal(isAllowedOrigin('https://example.com', null), false);
});

test('compares server tokens without accepting missing or different-length values', () => {
  assert.equal(isAuthorized('secret-token', 'secret-token'), true);
  assert.equal(isAuthorized('secret-token', 'other-token'), false);
  assert.equal(isAuthorized('short', 'longer-token'), false);
  assert.equal(isAuthorized(undefined, 'secret-token'), false);
});

test('requires both the extension origin and token for non-preflight requests', () => {
  const guard = createRequestGuard({ extensionId, token: 'secret-token' });
  const invoke = (origin, authorization, method = 'GET') => {
    const result = { status: 200, body: null, next: false };
    const req = {
      method,
      get: name => name === 'Origin' ? origin : authorization
    };
    const res = {
      status(code) { result.status = code; return this; },
      json(body) { result.body = body; return this; }
    };
    guard(req, res, () => { result.next = true; });
    return result;
  };

  assert.equal(invoke(`chrome-extension://${extensionId}`, 'Bearer secret-token').next, true);
  assert.equal(invoke('https://example.com', 'Bearer secret-token').status, 403);
  assert.equal(invoke(`chrome-extension://${extensionId}`, '').status, 401);
  assert.equal(invoke(`chrome-extension://${extensionId}`, '', 'OPTIONS').next, true);
});
