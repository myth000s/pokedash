import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import * as schema from './schema';

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const STRONG_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

function urlParts(url: string): { host: string; sslmode: string | null } | null {
  try {
    const u = new URL(url);
    return { host: u.hostname, sslmode: u.searchParams.get('sslmode') ?? u.searchParams.get('ssl') };
  } catch {
    return null;
  }
}

/**
 * TLS for every database that is not on this machine, whatever the URL says: a connection string
 * without `sslmode=require` must not fall back to plain text (Supabase enforces SSL). A stronger
 * mode in the URL (verify-full) is kept. Local databases (tests, the Supabase CLI stack) are left
 * to their URL.
 */
export function sslFor(url: string): 'require' | undefined {
  const parts = urlParts(url);
  if (parts && LOCAL_HOSTS.has(parts.host)) return undefined;
  if (parts?.sslmode && STRONG_SSL_MODES.has(parts.sslmode)) return undefined;
  return 'require';
}

export function createDb(url: string, options: { quiet?: boolean; max?: number; idle_timeout?: number; connect_timeout?: number } = {}): Db {
  // prepare: false is required by the Supabase transaction pooler.
  const ssl = sslFor(url);
  const client = postgres(url, {
    prepare: false,
    ...(ssl ? { ssl } : {}),
    ...(options.quiet ? { onnotice: () => {} } : {}),
    ...(options.max !== undefined ? { max: options.max } : {}),
    ...(options.idle_timeout !== undefined ? { idle_timeout: options.idle_timeout } : {}),
    ...(options.connect_timeout !== undefined ? { connect_timeout: options.connect_timeout } : {}),
  });
  return drizzle(client, { schema }) as unknown as Db;
}

/**
 * Ends the underlying postgres connection of a Db made by createDb. Queries still running are
 * given `timeoutSeconds`, then their sockets are destroyed: without the bound, a query the server
 * never answers would keep end() and so the process waiting forever.
 */
export async function closeDb(db: Db, timeoutSeconds = 5): Promise<void> {
  const client = (db as unknown as { $client?: { end?: (o?: { timeout?: number }) => Promise<void> } }).$client;
  await client?.end?.({ timeout: timeoutSeconds });
}

const globalForDb = globalThis as unknown as { __pokedashDb?: Db };

export function getDb(): Db {
  if (!globalForDb.__pokedashDb) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    globalForDb.__pokedashDb = createDb(url, { max: 3, idle_timeout: 20 });
  }
  return globalForDb.__pokedashDb;
}
