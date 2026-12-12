import { createServer, type Server, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, createDb } from './client';

describe('createDb', () => {
  it('disables prepared statements for the Supabase pooler', () => {
    const db = createDb('postgres://u:p@127.0.0.1:1/x');
    expect((db as unknown as { $client: { options: { prepare: boolean } } }).$client.options.prepare).toBe(false);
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
