import { describe, expect, it, vi } from 'vitest';
import { createTestDb } from '../../test/helpers/db';
import { AUTH_ATTEMPT_LIMIT, allowAuthAttempt, attemptKey, clientIp } from './rateLimit';

vi.mock('next/headers', () => ({ headers: vi.fn() }));

const hdrs = (values: Record<string, string>) => new Headers(values);

describe('clientIp', () => {
  it('prefers x-real-ip, then the first x-forwarded-for entry', () => {
    expect(clientIp(hdrs({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' }))).toBe('203.0.113.7');
    expect(clientIp(hdrs({ 'x-forwarded-for': ' 198.51.100.1 , 10.0.0.1' }))).toBe('198.51.100.1');
    expect(clientIp(hdrs({}))).toBe('unknown');
  });
});

describe('attemptKey', () => {
  it('stores a hash, not the address', () => {
    const key = attemptKey('203.0.113.7');
    expect(key).toMatch(/^ip:[0-9a-f]{64}$/);
    expect(key).not.toContain('203.0.113.7');
    expect(attemptKey('203.0.113.7')).toBe(key);
    expect(attemptKey('203.0.113.8')).not.toBe(key);
  });
});

describe('allowAuthAttempt', () => {
  it('allows the limit per address and then refuses', async () => {
    const db = await createTestDb();
    const attempt = (ip: string) => allowAuthAttempt({ db: () => db, ip: async () => ip });
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i++) expect(await attempt('203.0.113.7')).toBe(true);
    expect(await attempt('203.0.113.7')).toBe(false);
    expect(await attempt('203.0.113.8')).toBe(true);
  });

  it('fails open, and logs no address, when the database is unavailable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await allowAuthAttempt({
      db: () => { throw new Error('DATABASE_URL is not set'); },
      ip: async () => '203.0.113.7',
    });
    expect(ok).toBe(true);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain('203.0.113.7');
    log.mockRestore();
  });

  it('logs the reason without the query parameters', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const key = attemptKey('203.0.113.7');
    const failing = { execute: async () => { throw new Error(`Failed query: select 1\nparams: ${key}`, { cause: new Error('connection refused') }); } };
    expect(await allowAuthAttempt({ db: () => failing as never, ip: async () => '203.0.113.7' })).toBe(true);
    expect(JSON.stringify(log.mock.calls)).toContain('connection refused');
    expect(JSON.stringify(log.mock.calls)).not.toContain(key);
    log.mockRestore();
  });
});
