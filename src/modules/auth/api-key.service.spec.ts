import { API_KEY_PREFIX, ApiKeyService } from './api-key.service';

describe('ApiKeyService', () => {
  const service = new ApiKeyService();

  it('generates a gw_live_ prefixed key with matching SHA-256 hash', () => {
    const key = service.generate();
    expect(key.raw.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(key.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(service.hash(key.raw)).toBe(key.hash);
    expect(key.raw.startsWith(key.prefix)).toBe(true);
  });

  it('never stores the raw key inside the hash and generates unique keys', () => {
    const a = service.generate();
    const b = service.generate();
    expect(a.raw).not.toBe(b.raw);
    expect(a.hash).not.toContain(a.raw);
  });

  it('hashes deterministically', () => {
    expect(service.hash('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
