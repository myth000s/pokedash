import { createServer, type Server, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, createDb, sslFor } from './client';

describe('createDb', () => {
  it('disables prepared statements for the Supabase pooler', () => {
    const db = createDb('postgres://u:p@127.0.0.1:1/x');
    expect((db as unknown as { $client: { options: { prepare: boolean } } }).$client.options.prepare).toBe(false);
  });
  it('requires TLS for a remote database even when the URL does not ask for it', () => {
    const ssl = (url: string) => (createDb(url) as unknown as { $client: { options: { ssl: unknown } } }).$client.options.ssl;
    expect(ssl('postgres://u:p@aws-0-eu-west-1.pooler.supabase.com:6543/postgres')).toBe('require');
    expect(ssl('postgres://u:p@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=disable')).toBe('require');
    expect(ssl('postgres://u:p@127.0.0.1:54322/postgres')).toBe(false);
  });
});

describe('sslFor', () => {
  it('forces require for remote hosts and leaves local ones to their URL', () => {
    expect(sslFor('postgresql://u:p@db.example.com:5432/postgres')).toBe('require');
    expect(sslFor('postgresql://u:p@db.example.com:5432/postgres?sslmode=prefer')).toBe('require');
    expect(sslFor('postgresql://u:p@db.example.com:5432/postgres?sslmode=require')).toBeUndefined();
    expect(sslFor('postgresql://u:p@db.example.com:5432/postgres?sslmode=verify-full')).toBeUndefined();
    expect(sslFor('postgresql://postgres:postgres@127.0.0.1:54322/postgres')).toBeUndefined();
    expect(sslFor('postgresql://postgres:postgres@localhost:54322/postgres')).toBeUndefined();
    expect(sslFor('not a url')).toBe('require');
  });
});

describe('closeDb', () => {
  let server: Server | undefined;
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  });

  it('returns even when a query is never answered', async () => {
    // A server that accepts the login and then never answers a query: the "connected but silent" pooler.
    server = createServer((socket) => {
      sockets.push(socket);
      const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
      let messages = 0;
      socket.on('data', () => {
        messages++;
        if (messages === 1) {
          // Startup: AuthenticationOk, ReadyForQuery.
          socket.write(Buffer.concat([Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]), ready]));
        } else if (messages === 2) {
          // The driver's own array-type lookup: an empty result (ParseComplete, BindComplete, NoData, CommandComplete).
          const tag = Buffer.from('SELECT 0\0');
          const complete = Buffer.concat([Buffer.from([0x43, 0, 0, 0, 4 + tag.length]), tag]);
          socket.write(Buffer.concat([Buffer.from([0x31, 0, 0, 0, 4, 0x32, 0, 0, 0, 4, 0x6e, 0, 0, 0, 4]), complete, ready]));
        }
        // Every later query is never answered.
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const { port } = server.address() as { port: number };
    const db = createDb(`postgres://u:p@127.0.0.1:${port}/x`, { quiet: true });
    const pending = Promise.resolve(db.execute(sql`select 1`)).catch(() => 'rejected');
    await new Promise((r) => setTimeout(r, 100));
    await closeDb(db, 0.2);
    expect(await pending).toBe('rejected');
  });
});
