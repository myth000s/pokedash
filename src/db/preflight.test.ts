import { describe, it, expect, vi } from 'vitest';
import type { Db } from './client';
import { checkDatabase } from './preflight';

function fakeDb(results: (() => Promise<unknown>)[]): Db {
  let i = 0;
  return { execute: vi.fn(() => results[Math.min(i++, results.length - 1)]()) } as unknown as Db;
}

describe('checkDatabase', () => {
  it('returns undefined when the first query answers', async () => {
    const sleep = vi.fn(async () => {});
    expect(await checkDatabase(fakeDb([async () => []]), { sleep })).toBeUndefined();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries with growing waits and succeeds later', async () => {
    const sleep = vi.fn(async (ms: number) => { void ms; });
    const fail = async () => { throw new Error('(EAUTHQUERY) auth_query secret check timed out'); };
    const db = fakeDb([fail, fail, async () => []]);
    expect(await checkDatabase(db, { sleep, delayMs: 100 })).toBeUndefined();
    expect(sleep.mock.calls).toEqual([[100], [200]]);
  });

  it('gives up after the last attempt with the error text', async () => {
    const sleep = vi.fn(async () => {});
    const log = vi.fn();
    const db = fakeDb([async () => { throw new Error('(ECIRCUITBREAKER) blocked'); }]);
    expect(await checkDatabase(db, { sleep, log, attempts: 3 })).toBe('(ECIRCUITBREAKER) blocked');
    expect(log).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('treats a query that never answers as a failure', async () => {
    const db = fakeDb([() => new Promise(() => {})]);
    const text = await checkDatabase(db, { attempts: 1, attemptTimeoutMs: 20 });
    expect(text).toContain('no answer');
  });
});
