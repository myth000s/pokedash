import { INGEST_STALE_AFTER_MINUTES } from '@/config/settings';
import type { IngestStatus } from '@/ingest/runLog';
import { formatAge } from '@/lib/format';

/**
 * Warnings about the data updates: a failed or stalled last run, and data older than
 * INGEST_STALE_AFTER_MINUTES. Empty when the ingest is healthy.
 */
export function ingestWarnings(status: IngestStatus, lastCheckedAt: Date | null, now: Date): string[] {
  const warnings: string[] = [];
  if (status.lastFailure) {
    const firstLine = status.lastFailure.error.split('\n')[0];
    warnings.push(`The last data update (${formatAge(status.lastFailure.startedAt, now)}) failed: ${firstLine}`);
  }
  if (lastCheckedAt === null) {
    if (status.lastFailure) warnings.push('No data update has succeeded yet.');
  } else if (now.getTime() - lastCheckedAt.getTime() > INGEST_STALE_AFTER_MINUTES * 60_000) {
    warnings.push(`Listings may be out of date: the last successful update was ${formatAge(lastCheckedAt, now)}.`);
  }
  return warnings;
}

export function IngestStatusBanner({ status, lastCheckedAt, now }: { status: IngestStatus; lastCheckedAt: Date | null; now: Date }) {
  const warnings = ingestWarnings(status, lastCheckedAt, now);
  if (warnings.length === 0) return null;
  return (
    <div role="status" className="mt-4 rounded-2xl border border-amber-300/40 bg-amber-300/10 px-4 py-3 text-sm text-amber-200">
      {warnings.map((w) => (
        <p key={w}>{w}</p>
      ))}
    </div>
  );
}
