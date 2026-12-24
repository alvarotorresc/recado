// Everything secret goes through here: what is stored encrypted, the digests that find it
// again, the API keys and the tokens a device confirms with.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_PREFIX = 'rcd';

export interface Vault {
  /**
   * `context` names the row and column the value belongs to. It is authenticated, so a value
   * copied to another place cannot be opened there.
   */
  encrypt: (value: unknown, context: string) => Buffer;
  decrypt: <T>(sealed: Buffer, context: string) => T;
  /** A keyed digest: equal inputs match, and it cannot be guessed without the key. */
  digest: (value: string, purpose: string) => Buffer;
  /** The token a device sends back to confirm a notification. Not stored anywhere. */
  ackToken: (notificationId: string) => string;
  /** The notification a token belongs to, or null if this service did not issue it. */
  readAckToken: (token: string) => string | null;
}

export function createVault(masterKey: Buffer): Vault {
  if (masterKey.length !== 32) {
    throw new Error('The encryption key must be 32 bytes long.');
  }
  const derive = (purpose: string) =>
    Buffer.from(hkdfSync('sha256', masterKey, '', `recado:${purpose}`, 32));
  const encryptionKey = derive('encryption');
  const digestKey = derive('digest');
  const ackKey = derive('ack');

  const mac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest();

  return {
    encrypt(value, context) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv).setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.from([FORMAT]), iv, cipher.getAuthTag(), body]);
    },
    decrypt<T>(sealed: Buffer, context: string) {
      if (sealed[0] !== FORMAT || sealed.length < 1 + IV_BYTES + TAG_BYTES) {
        throw new Error('Unknown format of an encrypted value.');
      }
      const iv = sealed.subarray(1, 1 + IV_BYTES);
      const tag = sealed.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, iv, {
        authTagLength: TAG_BYTES,
      })
        .setAAD(Buffer.from(context))
        .setAuthTag(tag);
      const body = sealed.subarray(1 + IV_BYTES + TAG_BYTES);
      const text = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      return JSON.parse(text) as T;
    },
    digest: (value, purpose) => mac(digestKey, `${purpose}\0${value}`),
    ackToken: (notificationId) =>
      `${notificationId}.${mac(ackKey, notificationId).toString('base64url')}`,
    readAckToken(token) {
      const [id = '', signature = '', ...rest] = token.split('.');
      const given = Buffer.from(signature, 'base64url');
      return rest.length === 0 && sameBytes(given, mac(ackKey, id)) ? id : null;
    },
  };
}

export function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

const sha256 = (text: string) => createHash('sha256').update(text).digest();

/** The secret is random and long, so a plain digest is enough to store it. */
export function createApiKey(): { id: string; key: string; secretHash: Buffer } {
  const id = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return { id, key: `${KEY_PREFIX}_${id}_${secret}`, secretHash: sha256(secret) };
}

export function parseApiKey(key: string): { id: string; secretHash: Buffer } | null {
  const match = /^rcd_([0-9a-f]{16})_([\w-]{43})$/.exec(key);
  return match ? { id: match[1]!, secretHash: sha256(match[2]!) } : null;
}
