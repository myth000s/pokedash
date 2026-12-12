import { sql } from 'drizzle-orm';
import { describeError } from '@/lib/errors';
import type { Db } from './client';

export interface PreflightOptions {
  /** How many times to try `select 1` before giving up. */
  attempts?: number;
  /** Wait between attempts, doubled after each failure. */
  delayMs?: number;
  /** Upper bound for one attempt, in case the pooler accepts the socket but never answers. */
  attemptTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Checks once, with a few retries, that the database answers before an ingest run starts.
 * Without it an unreachable database (e.g. the Supabase pooler failing its auth query) made
 * every single query of the run wait for its own timeout, and the job hung until GitHub
 * cancelled it. Returns undefined when the database answers, else the last error text.
 */
export async function checkDatabase(db: Db, options: PreflightOptions = {}): Promise<string | undefined> {
  const { attempts = 4, delayMs = 10_000, attemptTimeoutMs = 30_000, sleep = defaultSleep, log = () => {} } = options;
  let lastError = 'Unknown error';
  for (let i = 1; i <= attempts; i++) {
    try {
      await withTimeout(Promise.resolve(db.execute(sql`select 1`)), attemptTimeoutMs);
      return undefined;
    } catch (err) {
      lastError = describeError(err);
      log(`Database check ${i}/${attempts} failed: ${lastError}`);
      if (i < attempts) await sleep(delayMs * 2 ** (i - 1));
    }
  }
  return lastError;
}
