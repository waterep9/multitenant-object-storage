'use strict';

const crypto = require('node:crypto');

function randomToken(prefix) {
  return `${prefix}${crypto.randomBytes(24).toString('base64url')}`;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function signText(text, secret) {
  return crypto.createHmac('sha256', secret).update(text).digest('base64url');
}

function makeSignedToken(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${signText(body, secret)}`;
}

function verifySignedToken(token, secret) {
  if (typeof token !== 'string') return null;
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  const expected = signText(body, secret);
  if (signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

module.exports = { randomToken, sha256, makeSignedToken, verifySignedToken };
