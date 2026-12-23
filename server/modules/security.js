'use strict';

const crypto = require('crypto');

function isAllowedOrigin(origin, extensionId) {
  if (!origin) return false;
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
  if (!match) return false;
  return !extensionId || match[1] === extensionId;
}

function isAuthorized(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const supplied = Buffer.from(candidate);
  const required = Buffer.from(expected);
  return supplied.length === required.length && crypto.timingSafeEqual(supplied, required);
}

function createRequestGuard({ extensionId, token }) {
  return (req, res, next) => {
    const origin = req.get('Origin');
    if (!isAllowedOrigin(origin, extensionId)) {
      return res.status(403).json({ error: 'Origin is not authorized.' });
    }

    if (req.method === 'OPTIONS') return next();

    if (!isAuthorized(req.get('Authorization')?.replace(/^Bearer\s+/i, ''), token)) {
      return res.status(401).json({ error: 'Missing or invalid GrabIt token.' });
    }
    next();
  };
}

module.exports = { createRequestGuard, isAllowedOrigin, isAuthorized };
