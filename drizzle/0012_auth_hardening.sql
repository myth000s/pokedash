-- Login rate limit and a must-change-password flag users can't clear themselves.
--
-- 1. private.allow_auth_attempt: Supabase Auth limits attempts per IP address, but every login
--    reaches it from Vercel's servers, so it never sees the visitor's address. The app records each
--    login, MFA and password-change attempt here (keyed by a hash of the visitor's IP) and refuses
--    more than the limit. pokedash_app may only call the function; it can't read or write the
--    table, and the private schema is not served by the Data API.
-- 2. must_change_password moves from user_metadata (any signed-in user can rewrite it through the
--    Auth API) to app_metadata (only the secret key can). The app has no secret key, so a trigger
--    clears the flag when the user sets a new password. Only on Supabase: the block is skipped where
--    auth.users does not exist (the PGlite tests create a stand-in).
CREATE SCHEMA IF NOT EXISTS private;
--> statement-breakpoint
REVOKE ALL ON SCHEMA private FROM PUBLIC;
--> statement-breakpoint
CREATE TABLE private.auth_attempts (
  key text NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX auth_attempts_key_attempted_at_idx ON private.auth_attempts (key, attempted_at);
--> statement-breakpoint
CREATE INDEX auth_attempts_attempted_at_idx ON private.auth_attempts (attempted_at);
--> statement-breakpoint
ALTER TABLE private.auth_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Records one attempt for p_key and says whether it is within p_limit attempts per p_window_seconds.
-- A refused attempt is not recorded, so waiting out the window always lets the next one through.
CREATE FUNCTION private.allow_auth_attempt(p_key text, p_limit integer, p_window_seconds integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  recent integer;
BEGIN
  IF p_key IS NULL OR length(p_key) > 200 OR p_limit IS NULL OR p_limit < 1
     OR p_window_seconds IS NULL OR p_window_seconds < 1 OR p_window_seconds > 86400 THEN
    RAISE EXCEPTION 'invalid rate limit arguments';
  END IF;
  -- One caller per key at a time, so parallel attempts can't slip past the count.
  PERFORM pg_advisory_xact_lock(hashtext('pokedash_auth_attempt:' || p_key));
  -- No window is longer than a day; older rows are deleted on the way.
  DELETE FROM private.auth_attempts WHERE attempted_at < now() - interval '1 day';
  SELECT count(*) INTO recent FROM private.auth_attempts
    WHERE key = p_key AND attempted_at > now() - make_interval(secs => p_window_seconds);
  IF recent >= p_limit THEN
    RETURN false;
  END IF;
  INSERT INTO private.auth_attempts (key) VALUES (p_key);
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION private.allow_auth_attempt(text, integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA private TO pokedash_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION private.allow_auth_attempt(text, integer, integer) TO pokedash_app;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('auth.users') IS NULL THEN
    RETURN;
  END IF;

  -- Clears the flag when the password changes in an update that leaves the flag alone: the user's
  -- own password change. The user script sets the flag in a separate update after a reset, so a
  -- starting password keeps it.
  CREATE OR REPLACE FUNCTION private.clear_must_change_password()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = ''
  AS $fn$
  BEGIN
    IF NEW.encrypted_password IS DISTINCT FROM OLD.encrypted_password
       AND (NEW.raw_app_meta_data -> 'must_change_password') IS NOT DISTINCT FROM (OLD.raw_app_meta_data -> 'must_change_password') THEN
      NEW.raw_app_meta_data := NEW.raw_app_meta_data - 'must_change_password';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION private.clear_must_change_password() FROM PUBLIC;

  -- Flags set the old way move to app_metadata, and the user-editable copies go.
  UPDATE auth.users
    SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"must_change_password": true}'::jsonb
    WHERE raw_user_meta_data ->> 'must_change_password' = 'true';
  UPDATE auth.users
    SET raw_user_meta_data = raw_user_meta_data - 'must_change_password'
    WHERE raw_user_meta_data ? 'must_change_password';

  DROP TRIGGER IF EXISTS pokedash_clear_must_change_password ON auth.users;
  CREATE TRIGGER pokedash_clear_must_change_password
    BEFORE UPDATE OF encrypted_password ON auth.users
    FOR EACH ROW EXECUTE FUNCTION private.clear_must_change_password();
END
$$;
