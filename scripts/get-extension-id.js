const fs = require('node:fs');
const crypto = require('node:crypto');

const manifestPath = process.argv[2];
if (!manifestPath) throw new Error('Usage: node get-extension-id.js <manifest.json>');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (typeof manifest.key !== 'string') {
  throw new Error(`Chrome extension manifest has no public key: ${manifestPath}`);
}

const publicKey = Buffer.from(manifest.key, 'base64');
if (!publicKey.length || publicKey.toString('base64') !== manifest.key) {
  throw new Error(`Chrome extension manifest has an invalid public key: ${manifestPath}`);
}

const digest = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16);
const extensionId = [...digest]
  .map(byte => byte.toString(16).padStart(2, '0'))
  .join('')
  .replace(/[0-9a-f]/g, character =>
    String.fromCharCode(character.charCodeAt(0) + (character >= '0' && character <= '9' ? 49 : 10))
  );

if (!/^[a-p]{32}$/.test(extensionId)) {
  throw new Error('Could not derive a valid Chrome extension ID from the manifest public key.');
}

process.stdout.write(extensionId);
