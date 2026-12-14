import { createHash } from 'node:crypto';
import { headers } from 'next/headers';
import { sql } from 'drizzle-orm';
import { getDb, type Db } from '@/db/client';

/** Login, MFA and password-change attempts per visitor IP. A normal login takes two (password, code). */
export const AUTH_ATTEMPT_LIMIT = 10;
export const AUTH_ATTEMPT_WINDOW_SECONDS = 10 * 60;

/**
 * The visitor's address. On Vercel both headers are set by Vercel's edge, which overwrites what the
 * client sent, so they can't be picked by the visitor. Elsewhere (local dev) they may be missing.
 */
export function clientIp(h: Pick<Headers, 'get'>): string {
  const real = h.get('x-real-ip')?.trim();
  if (real) return real;
  const forwarded = h.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || 'unknown';
}

/** The stored key: a hash, never the address itself. */
export function attemptKey(ip: string): string {
  return `ip:${createHash('sha256').update(ip).digest('hex')}`;
}

/**
 * Records an attempt by this visitor and says whether it is within the limit. Supabase Auth has its
 * own limits, but every call reaches it from Vercel's addresses, so they can't tell visitors apart.
 * Fails open: when the database can't be asked, the attempt is allowed (and logged without the
 * address), so a database outage never locks everyone out.
 */
export async function allowAuthAttempt(deps: { db?: () => Db; ip?: () => Promise<string> } = {}): Promise<boolean> {
  try {
    const ip = deps.ip ? await deps.ip() : clientIp(await headers());
    const db = (deps.db ?? getDb)();
    const res = await db.execute(
      sql`select private.allow_auth_attempt(${attemptKey(ip)}, ${AUTH_ATTEMPT_LIMIT}, ${AUTH_ATTEMPT_WINDOW_SECONDS}) as ok`,
    );
    // postgres-js returns the rows as an array, PGlite wraps them in { rows }.
    const rows = (Array.isArray(res) ? res : (res as unknown as { rows: unknown[] }).rows) as { ok: boolean }[];
    return rows[0]?.ok !== false;
  } catch (err) {
    // The driver's reason only: drizzle's own message repeats the query with its parameters.
    const reason = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : 'unknown error';
    console.error(`Auth rate limit check failed, attempt allowed: ${reason}`);
    return true;
  }
}
