import { desc, eq } from 'drizzle-orm';
import type { Db } from '@/db/client';
import { ingestionRuns } from '@/db/schema';
import { INGEST_RUN_STALE_MINUTES } from '@/config/settings';

const MAX_ERROR_LINES = 5;
const MAX_ERROR_CHARS = 1000;

/** Records the start of a run and returns its id. */
export async function startRun(db: Db, mode: string, now: Date): Promise<number> {
  const [row] = await db.insert(ingestionRuns).values({ mode, status: 'running', startedAt: now }).returning({ id: ingestionRuns.id });
  return row.id;
}

/** Marks a run finished: failed when it collected any error, with the first few kept. */
export async function finishRun(db: Db, id: number, errors: string[], now: Date): Promise<void> {
  const error = errors.length === 0
    ? null
    : errors.slice(0, MAX_ERROR_LINES).join('\n').slice(0, MAX_ERROR_CHARS)
      + (errors.length > MAX_ERROR_LINES ? `\n... ${errors.length} errors in total` : '');
  await db.update(ingestionRuns)
    .set({ status: errors.length === 0 ? 'success' : 'failed', finishedAt: now, error })
    .where(eq(ingestionRuns.id, id));
}

export interface IngestStatus {
  /** When the newest successful run finished. */
  lastSuccessAt: Date | null;
  /** The newest run, if it failed or never finished; null when it succeeded or is still running. */
  lastFailure: { startedAt: Date; error: string } | null;
}

/** The ingest health the dashboard shows. */
export async function getIngestStatus(db: Db, now: Date): Promise<IngestStatus> {
  const [[success], [latest]] = await Promise.all([
    db.select({ at: ingestionRuns.finishedAt }).from(ingestionRuns)
      .where(eq(ingestionRuns.status, 'success'))
      .orderBy(desc(ingestionRuns.finishedAt)).limit(1),
    db.select().from(ingestionRuns).orderBy(desc(ingestionRuns.startedAt)).limit(1),
  ]);
  let lastFailure: IngestStatus['lastFailure'] = null;
  if (latest?.status === 'failed') {
    lastFailure = { startedAt: latest.startedAt, error: latest.error ?? 'Unknown error' };
  } else if (latest?.status === 'running' && now.getTime() - latest.startedAt.getTime() > INGEST_RUN_STALE_MINUTES * 60_000) {
    lastFailure = { startedAt: latest.startedAt, error: 'The run did not finish (stopped or timed out).' };
  }
  return { lastSuccessAt: success?.at ?? null, lastFailure };
}
