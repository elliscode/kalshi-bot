// Kalshi API request signing (docs.kalshi.com, "API keys"). Each request carries:
//   KALSHI-ACCESS-KEY        the key id
//   KALSHI-ACCESS-TIMESTAMP  milliseconds since epoch
//   KALSHI-ACCESS-SIGNATURE  base64 signature of  timestamp + METHOD + path
// where path includes /trade-api/v2 and excludes the query string. Ed25519 keys sign the message
// directly; RSA keys use RSA-PSS with SHA-256, MGF1-SHA256 and salt length = digest length.
import crypto from 'node:crypto';
import fs from 'node:fs';

export interface Signer {
  keyId: string;
  keyType: 'ed25519' | 'rsa';
  sign(message: string): string;
}

export function signerFromPem(keyId: string, pem: string): Signer {
  const key = crypto.createPrivateKey(pem);
  const type = key.asymmetricKeyType;
  if (type === 'ed25519') {
    return { keyId, keyType: 'ed25519', sign: (m) => crypto.sign(null, Buffer.from(m), key).toString('base64') };
  }
  if (type === 'rsa') {
    return {
      keyId,
      keyType: 'rsa',
      sign: (m) => crypto.sign('sha256', Buffer.from(m), {
        key,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
      }).toString('base64'),
    };
  }
  throw new Error('Unsupported Kalshi key type ' + type + ' (expected Ed25519 or RSA)');
}

// Loads the private key file. Refuses a key file that other users can read.
export function loadSigner(keyId: string, keyPath: string): Signer {
  const stat = fs.statSync(keyPath);
  if ((stat.mode & 0o077) !== 0) {
    throw new Error('Kalshi private key ' + keyPath + ' is readable by other users; run: chmod 600 ' + keyPath);
  }
  return signerFromPem(keyId, fs.readFileSync(keyPath, 'utf8'));
}

// The string Kalshi expects to be signed for a request to `url` (full URL or path).
export function signingMessage(timestampMs: string, method: string, url: string): string {
  const pathname = url.startsWith('http') ? new URL(url).pathname : url.split('?')[0];
  return timestampMs + method.toUpperCase() + pathname;
}

export function authHeaders(signer: Signer, method: string, url: string, nowMs: number = Date.now()): Record<string, string> {
  const ts = String(nowMs);
  return {
    'KALSHI-ACCESS-KEY': signer.keyId,
    'KALSHI-ACCESS-TIMESTAMP': ts,
    'KALSHI-ACCESS-SIGNATURE': signer.sign(signingMessage(ts, method, url)),
  };
}
