import crypto from 'node:crypto';

/**
 * Computes an HMAC-SHA256 hex digest over a string or raw byte payload.
 */
export function signHmacSha256(secret: string, payload: string | Uint8Array): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(payload);
  return hmac.digest('hex');
}

/**
 * Verifies an HMAC-SHA256 signature header against a payload using constant-time
 * `crypto.timingSafeEqual`. Supports optional prefixes such as `sha256=`.
 */
export function verifyHmacSignature(
  secret: string,
  payload: string | Uint8Array,
  signatureHeader: string,
  prefix?: string
): boolean {
  if (!secret || !signatureHeader) {
    return false;
  }

  let candidateHex: string;
  if (prefix !== undefined) {
    if (!signatureHeader.startsWith(prefix)) {
      return false;
    }
    candidateHex = signatureHeader.slice(prefix.length);
  } else if (signatureHeader.startsWith('sha256=')) {
    candidateHex = signatureHeader.slice(7);
  } else {
    candidateHex = signatureHeader;
  }

  if (candidateHex.length === 0) {
    return false;
  }

  const expectedHex = signHmacSha256(secret, payload);
  const sigBuf = Buffer.from(candidateHex, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  if (sigBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}
