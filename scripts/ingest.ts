import { z } from 'zod';
import { TRACKED_SETS } from '../src/config/sets';
import { closeDb, createDb } from '../src/db/client';
import { checkDatabase } from '../src/db/preflight';
import { describeError } from '../src/lib/errors';
import { fetchJson, fetchText } from '../src/lib/http';
import { cleanupOldData, databaseSizeBytes } from '../src/ingest/retention';
import { DB_SIZE_ALERT_BYTES, INGEST_STALE_AFTER_MINUTES } from '../src/config/settings';
import { finishRun, getIngestStatus, startRun } from '../src/ingest/runLog';
import { missingIngestSecrets, parseIngestMode, runIngestion, type IngestMode, type IngestionReport } from '../src/ingest/run';
import { createCardTraderClient } from '../src/providers/cardtrader/client';
import { createCardTraderProvider } from '../src/providers/cardtrader/provider';
import { createPptClient } from '../src/providers/ppt/client';
import type { ListingProvider } from '../src/providers/types';

// Below the workflows' timeout-minutes (15): a run that stalls mid-way (a query the database never
// answers) ends red with a message instead of being cancelled by GitHub without one.
const RUN_DEADLINE_MS = 13 * 60 * 1000;
/** The step the run is in, named by the deadline message. */
let currentStep = 'start';
/** Error lines of this run, stored with its ingestion_runs row. */
const runErrors: string[] = [];

/** Prints an error line, keeps it for the run log and turns the run red. */
function fail(line: string) {
  console.log(line);
  runErrors.push(line.trim());
  process.exitCode = 1;
}

/** Prints one set's report; any error sets the exit code. */
function printReport(r: IngestionReport) {
  console.log(`Set ${r.set}`);
  if (!r.cardmarket) {
    // listings mode: no Cardmarket step
  } else if ('error' in r.cardmarket) {
    fail(`  ${r.set} Cardmarket: ERROR ${r.cardmarket.error}`);
  } else {
    console.log(`  Cardmarket: ${r.cardmarket.products} products, ${r.cardmarket.snapshots} new snapshots`);
  }
  for (const p of r.providers) {
    if (p.error !== undefined) {
      fail(`  ${r.set} ${p.marketplace}: ERROR ${p.error}`);
    } else if (p.result) {
      const x = p.result;
      console.log(`  ${p.marketplace}: ${x.upserted} upserted, ${x.skipped} skipped, ${x.markedUnavailable} marked unavailable`);
      for (const [reason, n] of Object.entries(x.skipReasons)) console.log(`    skipped ${reason}: ${n}`);
    }
  }
  if (r.fx) {
    if ('error' in r.fx) {
      fail(`  FX: ERROR ${r.fx.error}`);
    } else {
      console.log(`  FX: ${r.fx.inserted ? 'stored' : 'already stored'} (${r.fx.rateDate})`);
    }
  }
  if (r.usPrices) {
    if (!('fetched' in r.usPrices)) {
      fail(`  ${r.set} US prices: ERROR ${r.usPrices.error}`);
    } else {
      const u = r.usPrices;
      const stop = u.stopReason === 'error' ? ` — stopped early: ERROR ${u.error}` : u.stoppedEarly ? ' — stopped early (daily credits used up)' : '';
      const line = `  US prices: ${u.fetched} fetched, ${u.alreadyToday} already today, ${u.noPrice} without price${u.failed > 0 ? `, ${u.failed} failed` : ''}${stop}`;
      if (u.stopReason === 'error') fail(`  ${r.set}${line.slice(1)}`);
      else console.log(line);
    }
  }
}

async function main() {
  setTimeout(() => {
    console.error(`Ingestion still running after ${RUN_DEADLINE_MS / 60_000} min, stuck in step "${currentStep}": stopped. The database or an API stopped answering.`);
    process.exit(1);
  }, RUN_DEADLINE_MS).unref();
  let mode: IngestMode;
  try {
    mode = parseIngestMode(process.argv.slice(2));
  } catch (err) {
    console.error(describeError(err));
    process.exitCode = 1;
    return;
  }
  // A scheduled run fails on a missing secret (names only, never values). The rest of the run
  // still goes ahead, so the cleanup and the size check are not skipped.
  const missing = missingIngestSecrets(mode, process.env);
  for (const name of missing) fail(`${name} is not set: the --${mode} run needs it (GitHub secret of the same name).`);

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env.local and run again.');
    process.exitCode = 1;
    return;
  }
  const providers: ListingProvider[] = [];
  const token = process.env.CARDTRADER_TOKEN;
  if (token) providers.push(createCardTraderProvider(createCardTraderClient({ token })));
  else if (mode === 'all') console.log('CARDTRADER_TOKEN not set: skipping CardTrader');

  const pptKey = process.env.POKEMONPRICETRACKER_API_KEY;
  const ppt = mode !== 'listings' && pptKey ? createPptClient({ apiKey: pptKey }) : undefined;
  if (mode === 'all' && !ppt) console.log('POKEMONPRICETRACKER_API_KEY not set: skipping US prices');

  // connect_timeout in seconds: a pooler that cannot reach the database fails fast instead of hanging.
  const db = createDb(url, { connect_timeout: 15 });
  let runId: number | undefined;
  try {
    currentStep = 'Database check';
    const dbError = await checkDatabase(db, { log: (line) => console.error(line) });
    if (dbError !== undefined) {
      console.error(`Database unreachable, ingest skipped: ${dbError}`);
      console.error('Check that the Supabase project is running (not paused) and that the INGEST_DATABASE_URL secret is current.');
      process.exitCode = 1;
      return;
    }
    console.log('Database check: ok');
    const startedAt = new Date();
    const status = await getIngestStatus(db, startedAt);
    // The GitHub schedule is only a fallback for the database's own 30-minute trigger
    // (supabase/maintenance/ingest-trigger.sql): it skips the run when one just succeeded.
    const skipMinutes = Number(process.env.INGEST_SKIP_IF_RECENT_MINUTES ?? '');
    if (skipMinutes > 0 && status.lastSuccessAt && startedAt.getTime() - status.lastSuccessAt.getTime() < skipMinutes * 60_000) {
      console.log(`Skipped: the last successful run finished ${Math.round((startedAt.getTime() - status.lastSuccessAt.getTime()) / 60_000)} min ago.`);
      return;
    }
    // The daily run also reports a stalled 30-minute trigger, so it does not go unnoticed for weeks.
    if (mode === 'daily' && status.lastSuccessAt && startedAt.getTime() - status.lastSuccessAt.getTime() > INGEST_STALE_AFTER_MINUTES * 60_000) {
      const hours = ((startedAt.getTime() - status.lastSuccessAt.getTime()) / 3_600_000).toFixed(1);
      fail(`No successful ingest run in the last ${hours} h before this one: the 30-minute trigger is not working (see README, "Data updates").`);
    }
    runId = await startRun(db, mode, startedAt);
    // Each step and each set's result are printed as they happen, so a stalled run shows where it stopped.
    await runIngestion(
      db,
      {
        fetchJson: (u) => fetchJson(u, { schema: z.unknown() }),
        providers,
        fetchText: (u) => fetchText(u, {}),
        ppt,
        onStep: (step) => {
          currentStep = step;
          console.log(`… ${step}`);
        },
        onReport: printReport,
      },
      TRACKED_SETS,
      new Date(),
      mode,
    );
    if (mode === 'daily') {
      currentStep = 'Cleanup';
      console.log('… Cleanup');
      const c = await cleanupOldData(db, new Date());
      console.log(`Cleanup: ${c.listings} listings, ${c.priceHistory} price history, ${c.usPrices} US prices, ${c.benchmarks} benchmarks, ${c.runs} run log entries deleted`);
      const size = await databaseSizeBytes(db);
      console.log(`Database size: ${(size / 1024 / 1024).toFixed(1)} MB`);
      if (size > DB_SIZE_ALERT_BYTES) {
        fail('Database size over 400 MB: shorten retention');
      }
    }
  } catch (err) {
    fail(`Ingestion failed: ${describeError(err)}`);
  } finally {
    if (runId !== undefined) {
      try {
        await finishRun(db, runId, runErrors, new Date());
      } catch (err) {
        console.error(`Could not record the end of the run: ${describeError(err)}`);
        process.exitCode = 1;
      }
    }
    await closeDb(db);
  }
}

main().catch((err) => {
  console.error('Ingestion failed:', describeError(err));
  process.exitCode = 1;
});
