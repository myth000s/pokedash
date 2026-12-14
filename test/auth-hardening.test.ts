import { beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb } from './helpers/db';
import type { Db } from '@/db/client';

// A stand-in for Supabase's auth.users with the columns the migration touches, and the role
// Supabase Auth writes with. The real table has many more columns.
const setupSql = [
  'CREATE ROLE anon NOLOGIN',
  'CREATE ROLE supabase_auth_admin NOLOGIN',
  'CREATE SCHEMA auth',
  `CREATE TABLE auth.users (
    id int PRIMARY KEY,
    encrypted_password text,
    raw_app_meta_data jsonb,
    raw_user_meta_data jsonb
  )`,
  `INSERT INTO auth.users VALUES
    (1, 'hash-1', '{"provider": "email"}', '{"must_change_password": true}'),
    (2, 'hash-2', '{"provider": "email"}', '{"must_change_password": false, "other": 1}')`,
  'GRANT USAGE ON SCHEMA auth TO supabase_auth_admin',
  'GRANT SELECT, UPDATE ON auth.users TO supabase_auth_admin',
];

let db: Db;
const rows = async <T>(q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: T[] }).rows;
const meta = async (id: number) =>
  (await rows<{ app: Record<string, unknown>; usr: Record<string, unknown> }>(
    sql`SELECT raw_app_meta_data AS app, raw_user_meta_data AS usr FROM auth.users WHERE id = ${id}`,
  ))[0];
const asAuth = async (q: ReturnType<typeof sql>) => {
  await db.execute(sql`SET ROLE supabase_auth_admin`);
  try {
    await db.execute(q);
  } finally {
    await db.execute(sql`RESET ROLE`);
  }
};
const allow = async (key: string, limit = 3, windowSeconds = 600) =>
  (await rows<{ ok: boolean }>(sql`SELECT private.allow_auth_attempt(${key}, ${limit}, ${windowSeconds}) AS ok`))[0].ok;

beforeAll(async () => {
  db = await createTestDb({ setupSql });
});

describe('must_change_password', () => {
  it('moves the flag from user_metadata to app_metadata', async () => {
    expect(await meta(1)).toEqual({ app: { provider: 'email', must_change_password: true }, usr: {} });
    expect(await meta(2)).toEqual({ app: { provider: 'email' }, usr: { other: 1 } });
  });

  it("clears the flag when the user sets their own password", async () => {
    await db.execute(sql`UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data || '{"must_change_password": true}' WHERE id = 2`);
    await asAuth(sql`UPDATE auth.users SET encrypted_password = 'new-hash' WHERE id = 2`);
    expect((await meta(2)).app).toEqual({ provider: 'email' });
  });

  it('keeps a flag set in the same update as the password, and one set afterwards', async () => {
    await asAuth(sql`UPDATE auth.users SET encrypted_password = 'reset-1', raw_app_meta_data = raw_app_meta_data || '{"must_change_password": true}' WHERE id = 2`);
    expect((await meta(2)).app).toEqual({ provider: 'email', must_change_password: true });
    // The user script: password first, then the flag in its own update.
    await asAuth(sql`UPDATE auth.users SET encrypted_password = 'reset-2' WHERE id = 2`);
    await asAuth(sql`UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data || '{"must_change_password": true}' WHERE id = 2`);
    expect((await meta(2)).app).toEqual({ provider: 'email', must_change_password: true });
  });

  it('leaves the flag alone when the password does not change', async () => {
    await asAuth(sql`UPDATE auth.users SET encrypted_password = encrypted_password WHERE id = 2`);
    await asAuth(sql`UPDATE auth.users SET raw_user_meta_data = '{}' WHERE id = 2`);
    expect((await meta(2)).app).toEqual({ provider: 'email', must_change_password: true });
  });
});

describe('private.allow_auth_attempt', () => {
  it('allows the limit and then refuses until the window has passed', async () => {
    expect([await allow('ip:a'), await allow('ip:a'), await allow('ip:a'), await allow('ip:a')]).toEqual([true, true, true, false]);
    // Another key has its own budget.
    expect(await allow('ip:b')).toBe(true);
    // Attempts that left the window no longer count; refused ones were never recorded.
    await db.execute(sql`UPDATE private.auth_attempts SET attempted_at = now() - interval '11 minutes' WHERE key = 'ip:a'`);
    expect(await allow('ip:a')).toBe(true);
    const count = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM private.auth_attempts WHERE key = 'ip:a'`);
    expect(count[0].n).toBe(4);
  });

  it('deletes attempts older than a day', async () => {
    await db.execute(sql`INSERT INTO private.auth_attempts (key, attempted_at) VALUES ('ip:old', now() - interval '25 hours')`);
    await allow('ip:c');
    const old = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM private.auth_attempts WHERE key = 'ip:old'`);
    expect(old[0].n).toBe(0);
  });

  it('refuses nonsense arguments', async () => {
    await expect(allow('x'.repeat(201))).rejects.toThrow();
    await expect(allow('ip:d', 0)).rejects.toThrow();
    await expect(allow('ip:d', 3, 86401)).rejects.toThrow();
  });

  it('lets pokedash_app call it but not touch the table, and nobody else call it', async () => {
    const can = async (role: string, q: ReturnType<typeof sql>) =>
      (await rows<{ ok: boolean }>(q))[0].ok;
    expect(await can('pokedash_app', sql`SELECT has_function_privilege('pokedash_app', 'private.allow_auth_attempt(text, integer, integer)', 'EXECUTE') AS ok`)).toBe(true);
    for (const role of ['anon', 'pokedash_ingest']) {
      expect(await can(role, sql`SELECT has_function_privilege(${role}, 'private.allow_auth_attempt(text, integer, integer)', 'EXECUTE') AS ok`), role).toBe(false);
      expect(await can(role, sql`SELECT has_schema_privilege(${role}, 'private', 'USAGE') AS ok`), role).toBe(false);
    }
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      expect(await can('pokedash_app', sql`SELECT has_table_privilege('pokedash_app', 'private.auth_attempts', ${p}) AS ok`), p).toBe(false);

    await db.execute(sql`SET ROLE pokedash_app`);
    try {
      expect(await allow('ip:app')).toBe(true);
      await expect(db.execute(sql`SELECT * FROM private.auth_attempts`)).rejects.toThrow();
    } finally {
      await db.execute(sql`RESET ROLE`);
    }
  });
});
