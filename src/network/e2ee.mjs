// Phase 3: Authenticated Application-Layer E2EE
// - Ephemeral P-256 ECDH bound to pairingToken via HMAC-SHA256 (prevents LAN MITM)
// - Separate directional keys via HKDF-SHA256 ('cg-c2s-v1' and 'cg-s2c-v1')
// - Deterministic 96-bit GCM Nonce: 4B directional sessionSalt || 8B big-endian monotonic seq
// - Strict AAD binding + monotonic anti-replay + rekey limits (2^32 frames or 24h)
import crypto from 'node:crypto';

const INFO_C2S_KEY = Buffer.from('cg-c2s-v1', 'utf8');
const INFO_S2C_KEY = Buffer.from('cg-s2c-v1', 'utf8');
const INFO_C2S_SALT = Buffer.from('cg-c2s-salt-v1', 'utf8');
const INFO_S2C_SALT = Buffer.from('cg-s2c-salt-v1', 'utf8');
const MAX_SEQ_BEFORE_REKEY = 0xffffffff;
const MAX_SESSION_AGE_MS = 24 * 60 * 60 * 1000;

function computeHandshakeMac(pairingToken, { sessionId, clientPublicKey, serverPublicKey, salt }) {
  return crypto
    .createHmac('sha256', Buffer.from(String(pairingToken), 'utf8'))
    .update(`v1:${sessionId}:${clientPublicKey}:${serverPublicKey}:${salt}`)
    .digest('base64');
}

function timingSafeEqualBase64(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function deriveDirectionalMaterials(sharedSecret, saltBuf) {
  return {
    c2sKey: Buffer.from(crypto.hkdfSync('sha256', sharedSecret, saltBuf, INFO_C2S_KEY, 32)),
    s2cKey: Buffer.from(crypto.hkdfSync('sha256', sharedSecret, saltBuf, INFO_S2C_KEY, 32)),
    c2sSalt: Buffer.from(crypto.hkdfSync('sha256', sharedSecret, saltBuf, INFO_C2S_SALT, 4)),
    s2cSalt: Buffer.from(crypto.hkdfSync('sha256', sharedSecret, saltBuf, INFO_S2C_SALT, 4)),
  };
}

export class E2EESession {
  constructor({ sessionId, c2sKey, s2cKey, c2sSalt, s2cSalt, salt }) {
    this.sessionId = sessionId;
    this.c2sKey = c2sKey;
    this.s2cKey = s2cKey;
    this.c2sSalt = c2sSalt;
    this.s2cSalt = s2cSalt;
    this.salt = salt;
    this.txCounters = { c2s: 0, s2c: 0 };
    this.rxMaxCounters = { c2s: 0, s2c: 0 };
    this.createdAt = Date.now();
  }

  static createServerHandshake(clientPubKeyBase64, pairingToken = null) {
    const serverEcdh = crypto.createECDH('prime256v1');
    const serverPubKey = serverEcdh.generateKeys();
    const clientPubBuf = Buffer.from(clientPubKeyBase64, 'base64');
    const sharedSecret = serverEcdh.computeSecret(clientPubBuf);

    const salt = crypto.randomBytes(16);
    const materials = deriveDirectionalMaterials(sharedSecret, salt);
    const sessionId = crypto.randomBytes(16).toString('hex');
    const serverPubB64 = serverPubKey.toString('base64');
    const saltB64 = salt.toString('base64');

    const serverMac = pairingToken
      ? computeHandshakeMac(pairingToken, {
          sessionId,
          clientPublicKey: clientPubKeyBase64,
          serverPublicKey: serverPubB64,
          salt: saltB64,
        })
      : null;

    const session = new E2EESession({ sessionId, salt, ...materials });
    return {
      session,
      handshakeResponse: {
        sessionId,
        serverPublicKey: serverPubB64,
        salt: saltB64,
        serverMac,
        curve: 'P-256',
        cipher: 'AES-256-GCM',
      },
    };
  }

  static createClientSession(handshakeResponse, clientEcdh, pairingToken = null) {
    const { sessionId, serverPublicKey, salt, serverMac } = handshakeResponse;
    if (pairingToken) {
      const clientPubB64 = clientEcdh.getPublicKey().toString('base64');
      const expectedMac = computeHandshakeMac(pairingToken, {
        sessionId,
        clientPublicKey: clientPubB64,
        serverPublicKey,
        salt,
      });
      if (!serverMac || !timingSafeEqualBase64(serverMac, expectedMac)) {
        throw new Error('E2EE_MITM_AUTH_FAILED');
      }
    }

    const serverPubBuf = Buffer.from(serverPublicKey, 'base64');
    const sharedSecret = clientEcdh.computeSecret(serverPubBuf);
    const saltBuf = Buffer.from(salt, 'base64');
    const materials = deriveDirectionalMaterials(sharedSecret, saltBuf);
    return new E2EESession({ sessionId, salt: saltBuf, ...materials });
  }

  _checkRekeyLimits(counter) {
    if (counter > MAX_SEQ_BEFORE_REKEY || Date.now() - this.createdAt > MAX_SESSION_AGE_MS) {
      throw new Error('E2EE_REKEY_REQUIRED');
    }
  }

  _keyAndSaltFor(direction) {
    if (direction === 'c2s') return { key: this.c2sKey, nonceSalt: this.c2sSalt };
    if (direction === 's2c') return { key: this.s2cKey, nonceSalt: this.s2cSalt };
    throw new Error('E2EE_INVALID_DIRECTION');
  }

  _buildNonce(nonceSalt, counter) {
    const iv = Buffer.alloc(12);
    nonceSalt.copy(iv, 0);
    iv.writeBigUInt64BE(BigInt(counter), 4);
    return iv;
  }

  encrypt(plaintextObj, direction = 's2c') {
    const { key, nonceSalt } = this._keyAndSaltFor(direction);
    const counter = ++this.txCounters[direction];
    this._checkRekeyLimits(counter);

    const iv = this._buildNonce(nonceSalt, counter);
    const aad = Buffer.from(`v1:${this.sessionId}:${direction}:${counter}`, 'utf8');
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);

    const plainBuf = Buffer.from(typeof plaintextObj === 'string' ? plaintextObj : JSON.stringify(plaintextObj), 'utf8');
    const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      e2ee: 1,
      sid: this.sessionId,
      dir: direction,
      ctr: counter,
      iv: iv.toString('base64'),
      ct: Buffer.concat([enc, tag]).toString('base64'),
    };
  }

  decrypt(envelope, expectedDirection = 'c2s') {
    if (!envelope || envelope.e2ee !== 1 || envelope.sid !== this.sessionId) {
      throw new Error('E2EE_INVALID_ENVELOPE');
    }
    if (envelope.dir !== expectedDirection) {
      throw new Error('E2EE_DIRECTION_MISMATCH');
    }
    const { key, nonceSalt } = this._keyAndSaltFor(expectedDirection);
    const counter = Number(envelope.ctr);
    if (!Number.isInteger(counter) || counter <= this.rxMaxCounters[expectedDirection]) {
      throw new Error('E2EE_REPLAY_DETECTED');
    }
    this._checkRekeyLimits(counter);

    const expectedIv = this._buildNonce(nonceSalt, counter);
    const iv = Buffer.from(envelope.iv, 'base64');
    if (iv.length !== 12 || !crypto.timingSafeEqual(iv, expectedIv)) {
      throw new Error('E2EE_NONCE_MISMATCH');
    }

    const combined = Buffer.from(envelope.ct, 'base64');
    if (combined.length < 16) {
      throw new Error('E2EE_MALFORMED_CIPHERTEXT');
    }

    const ct = combined.subarray(0, combined.length - 16);
    const tag = combined.subarray(combined.length - 16);
    const aad = Buffer.from(`v1:${this.sessionId}:${expectedDirection}:${counter}`, 'utf8');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);

    const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
    this.rxMaxCounters[expectedDirection] = counter;
    return JSON.parse(plainBuf.toString('utf8'));
  }
}
