-- While a workflow runs nobody acts with its token, app.begin_automation_step only names it. The places that it covers
-- count then, but not what it may do there. Each step that writes entries asks for that here, as the level for bases is
-- the same in all of them.
CREATE FUNCTION app.may_edit_bases() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT x.token IS NULL OR EXISTS (
    SELECT 1 FROM app.api_token t
     WHERE t.id = x.token AND NOT t.read_only AND app.token_level(t, 'base') IN ('edit', 'manage'))
    FROM (SELECT COALESCE(app.acting_token(), NULLIF(current_setting('app.acting_scope', true), '')::uuid)) x (token)
$$;
