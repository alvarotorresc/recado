import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApiKey, createVault, parseApiKey } from '../src/crypto.js';

const vault = createVault(randomBytes(32));

describe('createVault', () => {
  it('should give back what was encrypted', () => {
    const value = { text: 'mañana 🐈', list: [1, null] };

    expect(vault.decrypt(vault.encrypt(value, 'row:1'), 'row:1')).toEqual(value);
  });

  it('should not show the value, nor repeat itself for equal values', () => {
    const first = vault.encrypt('ana@customer.example', 'row:1');

    expect(first.toString('latin1')).not.toContain('ana');
    expect(first.equals(vault.encrypt('ana@customer.example', 'row:1'))).toBe(false);
  });

  it('should refuse a value moved to another row', () => {
    expect(() => vault.decrypt(vault.encrypt('x', 'row:1'), 'row:2')).toThrow();
  });

  it('should refuse a value that was changed or cut', () => {
    const sealed = vault.encrypt('some text', 'row:1');
    const changed = Buffer.from(sealed);
    changed[changed.length - 1]! ^= 1;

    expect(() => vault.decrypt(changed, 'row:1')).toThrow();
    expect(() => vault.decrypt(sealed.subarray(0, 12), 'row:1')).toThrow();
  });

  it('should refuse a value of another key', () => {
    const other = createVault(randomBytes(32));

    expect(() => other.decrypt(vault.encrypt('x', 'row:1'), 'row:1')).toThrow();
  });

  it('should give digests that match only for the same value, purpose and key', () => {
    const digest = vault.digest('value', 'device').toString('hex');

    expect(vault.digest('value', 'device').toString('hex')).toBe(digest);
    expect(vault.digest('value', 'email').toString('hex')).not.toBe(digest);
    expect(vault.digest('other', 'device').toString('hex')).not.toBe(digest);
    expect(createVault(randomBytes(32)).digest('value', 'device').toString('hex')).not.toBe(digest);
  });

  it('should only recognise the confirmation tokens it issued', () => {
    const token = vault.ackToken('one');
    const [, signature] = token.split('.');

    expect(vault.readAckToken(token)).toBe('one');
    for (const forged of ['', '.', 'one', 'one.', `two.${signature}`, `${token}.x`, `${token}A`]) {
      expect(vault.readAckToken(forged), forged).toBeNull();
    }
    expect(createVault(randomBytes(32)).readAckToken(token)).toBeNull();
  });

  it('should refuse a key of the wrong length', () => {
    expect(() => createVault(randomBytes(16))).toThrow('32 bytes');
  });
});

describe('API keys', () => {
  it('should find the identifier and the digest of a key', () => {
    const { id, key, secretHash } = createApiKey();

    expect(parseApiKey(key)).toEqual({ id, secretHash });
    expect(key).not.toContain(secretHash.toString('hex'));
  });

  it('should refuse anything that does not look like a key', () => {
    for (const key of ['', 'rcd_', 'rcd_0123456789abcdef_short', `x${createApiKey().key}`]) {
      expect(parseApiKey(key), key).toBeNull();
    }
  });
});
