-- A workflow that somebody published with a token deletes only what that token may delete. While it runs nobody acts
-- with the token, app.begin_automation_step names it instead.

CREATE FUNCTION app.may_delete() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE((SELECT t.can_delete FROM app.api_token t WHERE t.id = x.token), x.token IS NULL)
    FROM (SELECT COALESCE(app.acting_token(), NULLIF(current_setting('app.acting_scope', true), '')::uuid)) x (token)
$$;

-- As before, and for the token of a workflow.
CREATE OR REPLACE FUNCTION app.require_token_delete() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT app.may_delete() THEN
    RAISE EXCEPTION 'the token may not delete' USING ERRCODE = 'BZ003';
  END IF;
  RETURN NEW;
END;
$$;
