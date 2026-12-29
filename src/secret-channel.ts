// Ephemeral keys keep plaintext out of Pi Web card events and history. The
// authenticated HTTPS (or loopback) Pi Web session remains the trust boundary.
import { subtle } from 'node:crypto';

const curve = { name: 'ECDH', namedCurve: 'P-256' };

export async function secretChannel() {
  const pair = await subtle.generateKey(curve, false, ['deriveKey']);
  const recipient = Buffer.from(await subtle.exportKey('raw', pair.publicKey)).toString('base64');
  let consumed = false;
  return {
    recipient,
    async open(envelope) {
      if (consumed || typeof envelope !== 'string' || envelope.length > 820) throw Error();
      consumed = true;
      const bytes = Buffer.from(envelope, 'base64');
      const peer = await subtle.importKey('raw', bytes.subarray(0, 65), curve, false, []);
      const key = await subtle.deriveKey({ name: 'ECDH', public: peer }, pair.privateKey,
        { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
      const clear = await subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(65, 77) },
        key, bytes.subarray(77));
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(clear); }
      finally { new Uint8Array(clear).fill(0); }
    },
  };
}
