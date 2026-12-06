'use strict';

const crypto = require('node:crypto');

const PREFIX = 'enc:v1:';

function masterKeyBytes(secret = null) {
  const raw =
    secret ||
    process.env.FERAS_AGENT_SECRET_KEY ||
    process.env.FERAS_ADMIN_TOKEN ||
    process.env.POSTGRES_PASSWORD ||
    'feras-dev-agent-secret-change-in-prod';
  return crypto.createHash('sha256').update(String(raw), 'utf8').digest();
}

function encryptSecret(plaintext, secret = null) {
  if (typeof plaintext !== 'string' || !plaintext.trim()) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKeyBytes(secret), iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext.trim(), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(encoded, secret = null) {
  if (typeof encoded !== 'string' || !encoded.trim()) return null;
  if (!encoded.startsWith(PREFIX)) return encoded.trim();
  const body = encoded.slice(PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) throw new Error('Malformed encrypted API key');
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    masterKeyBytes(secret),
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

module.exports = {
  encryptSecret,
  decryptSecret,
};
