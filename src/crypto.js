'use strict';
/**
 * 加密与设备身份派生（与 Python/Go 版逐字节对齐）。
 */
const crypto = require('node:crypto');

/** 确定性字节流：反复 SHA-256(salt:seed || 计数器大端4字节)。 */
function seededStream(seed, salt, n) {
  const data = Buffer.from(salt + ':' + String(seed), 'utf8');
  const parts = [];
  let len = 0;
  let i = 0;
  while (len < n) {
    const h = crypto.createHash('sha256');
    h.update(data);
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(i % 0x100000000, 0);
    h.update(ctr);
    const d = h.digest();
    parts.push(d);
    len += d.length;
    i += 1;
  }
  return Buffer.concat(parts).subarray(0, n);
}

/** 15 位纯数字 x-device-id。 */
function deviceIdFor(uid) {
  const bs = seededStream(uid, 'devid', 16);
  let out = '';
  for (let i = 0; i < 15; i += 1) out += String(bs[i] % 10);
  return out;
}

/** 64 位 hex vscode-sessionid。 */
function sessionIdFor(uid) {
  return seededStream(uid, 'sess', 32).toString('hex');
}

/** 标准 UUID v4 形状 x-market-user-id。 */
function marketUserIdFor(uid) {
  const bs = Buffer.from(seededStream(uid, 'market', 16));
  bs[6] = (bs[6] & 0x0f) | 0x40;
  bs[8] = (bs[8] & 0x3f) | 0x80;
  const h = bs.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function uuid4() {
  return crypto.randomUUID();
}

function randomHex(n) {
  return crypto.randomBytes(n).toString('hex');
}

function normalizeExpire(v) {
  return v > 1000000000000 ? Math.floor(v / 1000) : v;
}

function expireAtFromExchange(tokenExpireAt, tokenExpireDuration, now = 0) {
  const t = now || Math.floor(Date.now() / 1000);
  if (tokenExpireAt > 0) {
    const exp = normalizeExpire(tokenExpireAt);
    if (exp > t) return exp;
  }
  if (tokenExpireDuration > 0) return t + tokenExpireDuration;
  return 0;
}

function regionFromUid(uid) {
  return String(uid).length === 16 ? 'cn' : 'intl';
}

function isMaskedToken(s) {
  if (!s) return false;
  const str = String(s);
  if (str.includes('•') || str.includes('*')) return true;
  return str.length <= 24 && (str.split('.').length - 1) >= 4;
}

/** AES-GCM，key = sha256(secret)，格式 = base64(nonce||ciphertext||tag)。 */
class Codec {
  constructor(secret) {
    this.key = crypto.createHash('sha256').update(String(secret), 'utf8').digest();
  }

  encrypt(plain) {
    if (!plain) return '';
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonce);
    const ct = Buffer.concat([cipher.update(Buffer.from(String(plain), 'utf8')), cipher.final()]);
    return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
  }

  decrypt(encoded) {
    if (!encoded) return '';
    try {
      const raw = Buffer.from(String(encoded), 'base64');
      if (raw.length < 29) return '';
      const nonce = raw.subarray(0, 12);
      const tag = raw.subarray(raw.length - 16);
      const ct = raw.subarray(12, raw.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch {
      return '';
    }
  }
}

module.exports = {
  seededStream,
  deviceIdFor,
  sessionIdFor,
  marketUserIdFor,
  uuid4,
  randomHex,
  normalizeExpire,
  expireAtFromExchange,
  regionFromUid,
  isMaskedToken,
  Codec,
};