-- pokedash: start the ingest workflows on time, from the database.
--
-- GitHub runs scheduled workflows late or not at all under load: the 30-minute "Ingest listings"
-- schedule ran only 3 to 4 times a day. These pg_cron jobs start both workflows through the GitHub
-- API (workflow_dispatch), which GitHub runs right away. The schedules in the workflow files stay as
-- a fallback; a scheduled listings run skips itself when a run succeeded in the last 20 minutes.
--
-- Before running this file, once:
--   1. On GitHub: Settings, Developer settings, Personal access tokens, Fine-grained tokens,
--      "Generate new token". Repository access: only myth000s/pokedash. Permissions: Actions,
--      Read and write. Nothing else. Pick an expiry and renew the token before it runs out
--      (the dashboard warns when the data goes stale).
--   2. In the Supabase SQL editor, as postgres, store it in Vault (paste the token in place of the
--      placeholder; never commit it):
--        select vault.create_secret('<token>', 'pokedash_github_dispatch_token',
--          'Fine-grained GitHub token: Actions read/write on myth000s/pokedash');
--      To replace it later:
--        select vault.update_secret(id, '<new token>') from vault.secrets
--        where name = 'pokedash_github_dispatch_token';
--
-- Then run this file in the SQL editor, as postgres. Running it again is safe: pg_cron replaces a
-- job of the same name instead of adding a second one.
--
-- Check afterwards (GitHub answers 204 to a dispatch; responses are kept for 6 hours):
--   select jobname, schedule, active from cron.job where jobname like 'pokedash-ingest-%';
--   select status, return_message, start_time from cron.job_run_details
--   where jobid in (select jobid from cron.job where jobname like 'pokedash-ingest-%')
--   order by start_time desc limit 5;
--   select created, status_code, left(content, 200) from net._http_response order by created desc limit 5;
--
-- To stop it: select cron.unschedule('pokedash-ingest-listings'); select cron.unschedule('pokedash-ingest-daily');

-- The same as switching on pg_cron and pg_net under Database, Extensions.
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Each job starts one workflow on main. The token is read from Vault on every call, so a renewed
-- token needs no change here. Only postgres (pg_cron's role) runs these commands.

-- Every 30 minutes, at the minutes of the workflow's own schedule.
select cron.schedule('pokedash-ingest-listings', '5,35 * * * *', $job$
  select net.http_post(
    url := 'https://api.github.com/repos/myth000s/pokedash/actions/workflows/ingest-listings.yml/dispatches',
    body := '{"ref":"main"}'::jsonb,
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'pokedash_github_dispatch_token'),
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'pokedash-pg-cron',
      'Content-Type', 'application/json'),
    timeout_milliseconds := 10000)
$job$);

-- Once a day, at the time of the workflow's own schedule (UTC).
select cron.schedule('pokedash-ingest-daily', '20 1 * * *', $job$
  select net.http_post(
    url := 'https://api.github.com/repos/myth000s/pokedash/actions/workflows/ingest-daily.yml/dispatches',
    body := '{"ref":"main"}'::jsonb,
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'pokedash_github_dispatch_token'),
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'pokedash-pg-cron',
      'Content-Type', 'application/json'),
    timeout_milliseconds := 10000)
$job$);
