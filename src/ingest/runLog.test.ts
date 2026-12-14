import { describe, it, expect, beforeEach } from 'vitest';
import { ingestionRuns } from '@/db/schema';
import type { Db } from '@/db/client';
import { createTestDb } from '../../test/helpers/db';
import { finishRun, getIngestStatus, startRun } from './runLog';

const T0 = new Date('2026-12-14T12:00:00Z');
const min = (m: number) => new Date(T0.getTime() + m * 60_000);
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
});

describe('ingest run log', () => {
  it('reports nothing before the first run', async () => {
    expect(await getIngestStatus(db, T0)).toEqual({ lastSuccessAt: null, lastFailure: null });
  });

  it('records a successful run', async () => {
    const id = await startRun(db, 'listings', T0);
    await finishRun(db, id, [], min(4));
    const [row] = await db.select().from(ingestionRuns);
    expect(row).toMatchObject({ mode: 'listings', status: 'success', error: null });
    expect(await getIngestStatus(db, min(5))).toEqual({ lastSuccessAt: min(4), lastFailure: null });
  });

  it('reports the newest run when it failed, keeping the last success', async () => {
    await finishRun(db, await startRun(db, 'listings', T0), [], min(4));
    const failed = await startRun(db, 'listings', min(30));
    const errors = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    await finishRun(db, failed, errors, min(33));
    const status = await getIngestStatus(db, min(35));
    expect(status.lastSuccessAt).toEqual(min(4));
    expect(status.lastFailure?.startedAt).toEqual(min(30));
    expect(status.lastFailure?.error).toBe('a\nb\nc\nd\ne\n... 7 errors in total');
  });

  it('clears the failure once a later run succeeds', async () => {
    await finishRun(db, await startRun(db, 'listings', T0), ['boom'], min(2));
    await finishRun(db, await startRun(db, 'daily', min(30)), [], min(34));
    expect(await getIngestStatus(db, min(35))).toEqual({ lastSuccessAt: min(34), lastFailure: null });
  });

  it('treats a run still running after 20 minutes as failed, a younger one not', async () => {
    await startRun(db, 'listings', T0);
    expect((await getIngestStatus(db, min(10))).lastFailure).toBeNull();
    expect((await getIngestStatus(db, min(21))).lastFailure).toEqual({
      startedAt: T0, error: 'The run did not finish (stopped or timed out).',
    });
  });
});
