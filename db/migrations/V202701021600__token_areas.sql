-- A token can reach all places of an area in a workspace, also later ones, without reaching the workspace as a whole. The
-- area goes by the kind of a place, also in personal areas: projects, knowledge (teamspaces and personal areas), bases.
-- Each column names the workspaces for one of them. Existing tokens name none and keep exactly what they reach.
ALTER TABLE app.api_token
  ADD COLUMN all_projects_in uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN all_knowledge_in uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN all_bases_in uuid[] NOT NULL DEFAULT '{}',
  -- The token of an agent of a workspace names each place that it reaches. It gets those of these areas in which the
  -- agent gets a role later, as follows_agent does for all of them.
  ADD COLUMN follows_areas text[] NOT NULL DEFAULT '{}';
ALTER TABLE app.api_token
  DROP CONSTRAINT api_token_scope_check,
  ADD CONSTRAINT api_token_scope_check CHECK (
    CASE WHEN workspace_ids IS NULL
         THEN project_ids IS NULL AND follows_agent IS NULL
          AND cardinality(all_projects_in || all_knowledge_in || all_bases_in) = 0
         ELSE project_ids IS NOT NULL AND (follows_agent IS NOT NULL OR cardinality(
           workspace_ids || project_ids || all_projects_in || all_knowledge_in || all_bases_in) > 0) END),
  -- A workspace that is reached as a whole needs no area.
  ADD CONSTRAINT api_token_areas_check CHECK (
    NOT workspace_ids && (all_projects_in || all_knowledge_in || all_bases_in)),
  ADD CONSTRAINT api_token_follows_areas_check CHECK (
    follows_areas <@ '{projects,knowledge,bases}' AND (cardinality(follows_areas) = 0 OR follows_agent IS FALSE)
    AND (follows_agent IS NULL OR cardinality(all_projects_in || all_knowledge_in || all_bases_in) = 0));
GRANT UPDATE (all_projects_in, all_knowledge_in, all_bases_in, follows_areas) ON app.api_token TO buketz_app;

CREATE FUNCTION app.token_area(kind text) RETURNS text
  LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE kind WHEN 'project' THEN 'projects' WHEN 'teamspace' THEN 'knowledge' WHEN 'personal' THEN 'knowledge'
                   WHEN 'base' THEN 'bases' END
$$;
-- Whether the token reaches all places of this kind in the workspace without reaching it as a whole. It says nothing of
-- the level, of personal areas and of an assistant that is kept out.
CREATE FUNCTION app.token_spans_area(t app.api_token, kind text, ws uuid) RETURNS boolean
  LANGUAGE sql IMMUTABLE
AS $$
  SELECT ws = ANY (CASE kind WHEN 'project' THEN t.all_projects_in WHEN 'teamspace' THEN t.all_knowledge_in
                             WHEN 'personal' THEN t.all_knowledge_in WHEN 'base' THEN t.all_bases_in END)
$$;
-- The areas of which it reaches all places there, also those in which it has no access.
CREATE FUNCTION app.token_areas_in(t app.api_token, ws uuid) RETURNS text[]
  LANGUAGE sql IMMUTABLE
AS $$
  SELECT array_remove(ARRAY[CASE WHEN ws = ANY (t.all_projects_in) THEN 'projects' END,
                            CASE WHEN ws = ANY (t.all_knowledge_in) THEN 'knowledge' END,
                            CASE WHEN ws = ANY (t.all_bases_in) THEN 'bases' END], NULL)
$$;
-- Whether one of them is open to it, so that it reaches the workspace even while there is no place yet.
CREATE FUNCTION app.token_opens_area(t app.api_token, ws uuid) RETURNS boolean
  LANGUAGE sql IMMUTABLE
AS $$
  SELECT ws = ANY (t.all_projects_in) AND t.projects_level <> 'none'
      OR ws = ANY (t.all_knowledge_in) AND t.knowledge_level <> 'none'
      OR ws = ANY (t.all_bases_in) AND t.bases_level <> 'none'
$$;
REVOKE EXECUTE ON FUNCTION app.token_area(text), app.token_spans_area(app.api_token, text, uuid),
  app.token_areas_in(app.api_token, uuid), app.token_opens_area(app.api_token, uuid) FROM PUBLIC;

-- As before, and by area. The first condition asks for no place, so no other token looks up one more than before.
CREATE OR REPLACE FUNCTION app.acting_token_covers(p uuid, ws uuid, perm text) RETURNS SETOF boolean
  LANGUAGE sql STABLE ROWS 1
AS $$
  SELECT true FROM app.api_token t
   WHERE t.id = (SELECT app.acting_token()) AND t.user_id = (SELECT app.acting_account())
     AND app.token_is_live(t.revoked_at, t.expires_at)
     AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR p = ANY (t.project_ids)
       OR ws = ANY (t.all_projects_in) OR ws = ANY (t.all_knowledge_in) OR ws = ANY (t.all_bases_in))
     AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
     AND (NOT t.excludes_personal
         AND t.projects_level = 'manage' AND t.knowledge_level = 'manage' AND t.bases_level = 'manage'
         AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR p = ANY (t.project_ids))
       OR EXISTS (
         SELECT 1 FROM app.place pl
          WHERE pl.id = p AND NOT (t.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL))
            AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR p = ANY (t.project_ids)
              OR app.token_spans_area(t, pl.kind, ws))
            AND CASE app.token_level(t, pl.kind) WHEN 'manage' THEN true WHEN 'none' THEN false
                  ELSE app.token_level(t, pl.kind) = ANY (ARRAY(SELECT l.level FROM app.levels_allowing(perm) l (level)))
                    -- What a project keeps to its managers, its editors do not see either.
                    AND NOT (perm = 'project.history' AND EXISTS (
                      SELECT 1 FROM app.project x WHERE x.id = p AND x.history_access = 'managers')) END))
$$;

-- As before, and by area.
CREATE OR REPLACE FUNCTION app.token_covered_place(p uuid, lost_kind text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.acting_token() IS NULL OR EXISTS (
    SELECT 1 FROM app.api_token t LEFT JOIN app.place pl ON pl.id = p
     WHERE t.id = app.acting_token() AND t.user_id = app.acting_account()
       AND app.token_is_live(t.revoked_at, t.expires_at)
       AND (t.workspace_ids IS NULL OR pl.workspace_id = ANY (t.workspace_ids) OR p = ANY (t.project_ids)
         OR app.token_spans_area(t, pl.kind, pl.workspace_id))
       AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, pl.workspace_id))
       AND NOT (t.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL) IS TRUE)
       AND app.token_level(t, COALESCE(pl.kind, lost_kind)) <> 'none')
$$;

CREATE OR REPLACE FUNCTION app.token_spans(token uuid, p uuid) RETURNS boolean
  LANGUAGE sql STABLE
AS $$
  SELECT token IS NULL OR EXISTS (
    SELECT 1 FROM app.api_token t JOIN app.place pl ON pl.id = p
     WHERE t.id = token
       AND (t.workspace_ids IS NULL OR pl.workspace_id = ANY (t.workspace_ids) OR pl.id = ANY (t.project_ids)
         OR app.token_spans_area(t, pl.kind, pl.workspace_id))
       AND NOT (t.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL))
       AND app.token_level(t, pl.kind) <> 'none')
$$;

CREATE OR REPLACE FUNCTION app.token_reaches_workspace(ws uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.token_covers_workspace(ws) OR EXISTS (
    SELECT 1 FROM app.api_token t
    WHERE t.id = app.acting_token() AND t.user_id = app.acting_account()
      AND app.token_is_live(t.revoked_at, t.expires_at)
      AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
      AND (app.token_opens_area(t, ws) OR EXISTS (
        SELECT 1 FROM app.place pl
         WHERE pl.id = ANY (t.project_ids) AND pl.workspace_id = ws AND app.token_level(t, pl.kind) <> 'none'))
  )
$$;

-- As before, and with all of an area the token makes places there. Whatever else the workspace allows needs all of it.
CREATE OR REPLACE FUNCTION app.token_leaves(ws uuid, perm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.acting_token() IS NULL OR EXISTS (
    SELECT 1 FROM app.api_token t
     WHERE t.id = app.acting_token() AND t.user_id = app.acting_account()
       AND app.token_is_live(t.revoked_at, t.expires_at)
       AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR ws = ANY (CASE perm
             WHEN 'projects.create' THEN t.all_projects_in
             WHEN 'teamspaces.create' THEN t.all_knowledge_in
             WHEN 'bases.create' THEN t.all_bases_in
             WHEN 'personal.use' THEN t.all_knowledge_in END))
       AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
       AND CASE perm
             WHEN 'projects.create' THEN app.token_level(t, 'project') = 'manage'
             WHEN 'teamspaces.create' THEN app.token_level(t, 'teamspace') = 'manage'
             WHEN 'bases.create' THEN app.token_level(t, 'base') = 'manage'
             WHEN 'personal.use' THEN app.token_level(t, 'personal') = 'manage'
             ELSE t.projects_level = 'manage' AND t.knowledge_level = 'manage' AND t.bases_level = 'manage' END)
$$;

-- As before. Templates and roles are of the workspace, so making places in one area alone opens neither.
CREATE OR REPLACE FUNCTION app.token_manages_templates(ws uuid, of_kind text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.token_covers_workspace(ws) AND CASE
           WHEN of_kind IN ('page', 'board') THEN app.token_leaves(ws, 'projects.create') AND app.token_leaves(ws, 'teamspaces.create')
           WHEN of_kind = 'project' THEN app.token_leaves(ws, 'projects.create')
           WHEN of_kind = 'teamspace' THEN app.token_leaves(ws, 'teamspaces.create')
           WHEN of_kind = 'base' THEN app.token_leaves(ws, 'bases.create')
           ELSE false END
$$;

CREATE OR REPLACE FUNCTION app.visible_roles() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER COST 1 ROWS 10
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.id
    FROM app.workspace_member own JOIN app.role r ON r.workspace_id = own.workspace_id
   WHERE own.user_id = app.acting_account()
     AND NOT EXISTS (SELECT 1 FROM app.deleted_workspace d WHERE d.workspace_id = own.workspace_id)
     AND ((r.id = own.role_id AND app.token_reaches_workspace(own.workspace_id))
       OR EXISTS (
         SELECT 1 FROM app.role_permission rp
          WHERE rp.role_id = own.role_id
            AND (rp.permission LIKE '%.manage' OR (r.level = 'project'
              AND rp.permission IN ('projects.create', 'teamspaces.create', 'bases.create')
              AND app.token_covers_workspace(own.workspace_id)))
            AND app.token_leaves(own.workspace_id, rp.permission))
       OR (r.level = 'project' AND (
         EXISTS (SELECT 1 FROM app.place pl
                  WHERE pl.workspace_id = own.workspace_id AND pl.kind <> 'personal' AND pl.area_id IS NULL
                    AND pl.id IN (SELECT app.places_with_permission('project.manage')))
         OR EXISTS (SELECT 1 FROM app.place_member pm
                     WHERE pm.role_id = r.id AND pm.place_id IN (SELECT app.places_with_permission('project.view')))
         OR EXISTS (SELECT 1 FROM app.place_group pg
                     WHERE pg.role_id = r.id AND pg.place_id IN (SELECT app.places_with_permission('project.view'))))))
$$;

-- As before, and by area. A place in the personal area needs access to that area as well, or all of knowledge to open it.
CREATE OR REPLACE FUNCTION app.may_create_own(ws uuid, kind text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.workspace_member m
     WHERE m.workspace_id = ws AND m.user_id = app.acting_account()
       AND app.role_has_permission(m.role_id, 'personal.use'))
    AND NOT EXISTS (SELECT 1 FROM app.deleted_workspace d WHERE d.workspace_id = ws)
    AND (app.acting_token() IS NULL OR EXISTS (
      SELECT 1 FROM app.api_token t
       WHERE t.id = app.acting_token() AND t.user_id = app.acting_account()
         AND app.token_is_live(t.revoked_at, t.expires_at) AND NOT t.read_only AND NOT t.excludes_personal
         AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids)
           OR app.token_spans_area(t, may_create_own.kind, ws))
         AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
         AND app.token_level(t, may_create_own.kind) = 'manage'
         AND CASE WHEN t.knowledge_level = 'none' THEN false
                  WHEN t.knowledge_level = 'manage' AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids)
                    OR ws = ANY (t.all_knowledge_in)) THEN true
                  ELSE EXISTS (SELECT 1 FROM app.personal pe
                                WHERE pe.workspace_id = ws AND pe.owner_id = app.acting_account()
                                  AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids)
                                    OR ws = ANY (t.all_knowledge_in) OR pe.id = ANY (t.project_ids))) END))
$$;

-- As before, and a page shared on its own belongs to the area of its place, an app to bases.
CREATE OR REPLACE FUNCTION app.shared_pages(perm text) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER COST 1 ROWS 10
  SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan
AS $$
  SELECT s.page_id FROM app.account_shared_pages(app.acting_account(), perm) s
   WHERE (SELECT app.acting_token()) IS NULL
      OR EXISTS (
        SELECT 1 FROM app.api_token t JOIN app.place pl ON pl.id = s.place_id
         WHERE t.id = (SELECT app.acting_token()) AND t.user_id = (SELECT app.acting_account())
           AND app.token_is_live(t.revoked_at, t.expires_at) AND NOT t.excludes_personal
           AND (t.workspace_ids IS NULL OR s.workspace_id = ANY (t.workspace_ids)
             OR app.token_spans_area(t, pl.kind, s.workspace_id))
           AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, s.workspace_id))
           AND (perm = 'project.view' OR NOT t.read_only)
           AND CASE app.token_level(t, pl.kind) WHEN 'manage' THEN true WHEN 'none' THEN false
                 ELSE app.token_level(t, pl.kind) = ANY (
                   ARRAY(SELECT l.level FROM app.levels_allowing(perm) l (level))) END)
$$;

CREATE OR REPLACE FUNCTION app.app_access(of_app uuid)
  RETURNS TABLE(app_id uuid, workspace_id uuid, base_id uuid, account_id uuid, level text, grants uuid[], manages boolean)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.id, a.workspace_id, a.base_id, app.acting_account(),
         -- An archived or protected base and the area of an owner who may not use one right now leave only reading.
         CASE WHEN g.edits AND b.archived_at IS NULL AND app.base_refusal(b.id) IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM app.api_token t
                   WHERE t.id = app.acting_token() AND (t.read_only OR app.token_level(t, 'base') NOT IN ('edit', 'manage')))
                AND NOT EXISTS (
                  SELECT 1 FROM app.personal pe
                   WHERE pe.id = app.private_area(a.base_id) AND NOT EXISTS (
                     SELECT 1 FROM app.workspace_member wm
                      WHERE wm.workspace_id = pe.workspace_id AND wm.user_id = pe.owner_id
                        AND app.role_has_permission(wm.role_id, 'personal.use')))
              THEN 'edit' ELSE 'view' END,
         COALESCE(g.ids, '{}'), app.has_place_permission(a.base_id, 'project.manage')
    FROM app.base_app a JOIN app.base b ON b.id = a.base_id
   CROSS JOIN LATERAL (
     SELECT array_agg(x.id ORDER BY x.id) AS ids, bool_or(x.level = 'edit') AS edits
       FROM app.base_app_access x
      WHERE x.app_id = a.id
        AND (x.user_id = app.acting_account() OR x.group_id IN (
          SELECT gm.group_id FROM app.account_group_member gm WHERE gm.user_id = app.acting_account()))
        -- A token restricted to places reaches no app this way, as in app.shared_pages.
        AND (app.acting_token() IS NULL OR EXISTS (
          SELECT 1 FROM app.api_token t
           WHERE t.id = app.acting_token() AND t.user_id = app.acting_account()
             AND app.token_is_live(t.revoked_at, t.expires_at) AND NOT t.excludes_personal
             AND app.token_level(t, 'base') <> 'none'
             AND (t.workspace_ids IS NULL OR a.workspace_id = ANY (t.workspace_ids)
               OR a.workspace_id = ANY (t.all_bases_in))
             AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, a.workspace_id))))) g
   WHERE a.id = of_app AND a.deleted_at IS NULL AND NOT app.is_place_trashed(a.base_id)
     AND EXISTS (SELECT 1 FROM app.base_app_version v WHERE v.app_id = a.id)
     AND (g.ids IS NOT NULL OR app.has_place_permission(a.base_id, 'project.view'))
$$;

-- As before, and by area.
CREATE OR REPLACE FUNCTION app.agent_covers(of_agent uuid, p uuid, ws uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.api_token k
     WHERE k.agent_id = of_agent AND app.token_is_live(k.revoked_at, k.expires_at) AND NOT k.read_only
       AND k.projects_level IN ('edit', 'manage')
       AND (k.workspace_ids IS NULL OR ws = ANY (k.workspace_ids) OR p = ANY (k.project_ids)
         OR ws = ANY (k.all_projects_in))
       AND NOT (k.assistant IS NOT NULL AND app.is_shut_out(k.assistant, ws))
       AND NOT (k.excludes_personal AND app.is_private_place(p)))
    OR NOT EXISTS (
      SELECT 1 FROM app.api_token k WHERE k.agent_id = of_agent AND app.token_is_live(k.revoked_at, k.expires_at))
$$;

CREATE OR REPLACE FUNCTION app.claim_holds(t uuid, account uuid, token uuid, expires timestamp with time zone)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT expires > now()
     AND EXISTS (SELECT 1 FROM app.task x WHERE x.id = t AND x.deleted_at IS NULL)
     AND EXISTS (SELECT 1 FROM app.auth_user u WHERE u.id = account AND u.locked_at IS NULL)
     AND EXISTS (
       SELECT 1
         FROM app.task_project tp
        WHERE tp.task_id = t AND tp.grants
          AND app.account_has_place_permission(account, tp.project_id, 'project.edit')
          AND (token IS NULL OR EXISTS (
            SELECT 1 FROM app.api_token a
             WHERE a.id = token AND a.user_id = account
               AND app.token_is_live(a.revoked_at, a.expires_at) AND NOT a.read_only
               AND app.token_level(a, 'project') IN ('edit', 'manage')
               AND (a.workspace_ids IS NULL
                 OR tp.workspace_id = ANY (a.workspace_ids)
                 OR tp.project_id = ANY (a.project_ids)
                 OR tp.workspace_id = ANY (a.all_projects_in))
               AND NOT (a.assistant IS NOT NULL AND app.is_shut_out(a.assistant, tp.workspace_id))
               AND NOT (a.excludes_personal AND app.is_private_place(tp.project_id))))
     )
$$;

CREATE OR REPLACE FUNCTION app.may_mention(writer uuid, token uuid, account uuid, of_task uuid, of_page uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM (SELECT tp.project_id AS id, tp.workspace_id FROM app.task_project tp
             WHERE tp.task_id = of_task AND tp.grants
            UNION ALL
            SELECT p.place_id, p.workspace_id FROM app.page p WHERE p.id = of_page) o
     WHERE (token IS NULL OR EXISTS (
             SELECT 1 FROM app.api_token t JOIN app.place pl ON pl.id = o.id
              WHERE t.id = token AND (t.workspace_ids IS NULL OR o.workspace_id = ANY (t.workspace_ids)
                OR o.id = ANY (t.project_ids) OR app.token_spans_area(t, pl.kind, o.workspace_id))
                AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, o.workspace_id))
                AND app.token_level(t, pl.kind) <> 'none'
                AND NOT (t.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL))))
       AND app.account_has_place_permission(writer, o.id, 'project.view')
       AND app.account_has_place_permission(account, o.id, 'project.view'))
$$;

CREATE OR REPLACE FUNCTION app.may_mention_at_base_entry(writer uuid, token uuid, account uuid, entry uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.base_entry e
     WHERE e.id = entry
       AND (token IS NULL OR EXISTS (
             SELECT 1 FROM app.api_token t
              WHERE t.id = token AND (t.workspace_ids IS NULL OR e.workspace_id = ANY (t.workspace_ids)
                OR e.base_id = ANY (t.project_ids) OR e.workspace_id = ANY (t.all_bases_in))
                AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, e.workspace_id))
                AND app.token_level(t, 'base') <> 'none'
                AND NOT (t.excludes_personal AND app.is_private_place(e.base_id))))
       AND app.account_has_place_permission(writer, e.base_id, 'project.view')
       AND app.account_has_place_permission(account, e.base_id, 'project.view'))
$$;

CREATE OR REPLACE FUNCTION app.member_agents(ws uuid)
  RETURNS TABLE(agent_id uuid, name text, account_id uuid, account_name text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.id, a.name, u.id, u.name
    FROM app.workspace_member m
    JOIN app.auth_user u ON u.id = m.user_id AND NOT u.is_agent AND u.locked_at IS NULL
    JOIN app.agent a ON a.user_id = u.id AND a.workspace_id IS NULL AND a.deleted_at IS NULL
   WHERE m.workspace_id = ws AND app.may_manage_agents(ws)
     AND EXISTS (
       SELECT 1 FROM app.api_token t
        WHERE t.agent_id = a.id AND app.token_is_live(t.revoked_at, t.expires_at)
          AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR app.token_opens_area(t, ws))
          AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
             AND EXISTS (SELECT 1 FROM app.role_permission rp WHERE rp.role_id = m.role_id)
        OR t.agent_id = a.id AND app.token_is_live(t.revoked_at, t.expires_at) AND EXISTS (
          SELECT 1 FROM app.place pl
           WHERE pl.workspace_id = ws AND NOT app.is_private_place(pl.id) AND NOT app.is_place_trashed(pl.id)
             AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR pl.id = ANY (t.project_ids)
               OR app.token_spans_area(t, pl.kind, ws))
             AND NOT (t.assistant IS NOT NULL AND app.is_shut_out(t.assistant, ws))
             AND app.account_has_place_permission(u.id, pl.id, 'project.view')))
$$;

CREATE OR REPLACE FUNCTION app.refresh_workspace_usage(ws uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  today CONSTANT date := (now() AT TIME ZONE 'UTC')::date;
  told app.workspace_usage;
  places uuid[];
  sizes bigint[];
BEGIN
  PERFORM app.only_for_worker();
  -- Another worker is at it.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('workspace-usage:' || ws::text, 0)) THEN
    RETURN;
  END IF;
  SELECT * INTO told FROM app.workspace_usage u WHERE u.workspace_id = ws;
  IF told.calculated_at > now() - interval '1 hour' THEN
    RETURN;
  END IF;

  told.workspace_id := ws;
  told.calculated_at := now();
  SELECT count(*) FILTER (WHERE r.key IS DISTINCT FROM 'guest'), count(*) FILTER (WHERE r.key = 'guest')
    INTO told.members, told.guests
    FROM app.workspace_member m LEFT JOIN app.role r ON r.id = m.role_id AND r.workspace_id IS NULL
   WHERE m.workspace_id = ws AND NOT app.is_agent_account(m.user_id);
  SELECT count(*) FILTER (WHERE p.archived_at IS NULL), count(p.archived_at)
    INTO told.projects, told.archived_projects
    FROM app.project p JOIN app.place pl ON pl.id = p.id
   WHERE p.workspace_id = ws AND pl.area_id IS NULL AND NOT app.is_place_trashed(p.id);
  told.pages := (
    SELECT count(*) FROM app.page g JOIN app.place pl ON pl.id = g.place_id
     WHERE g.workspace_id = ws AND g.deleted_at IS NULL AND pl.kind = 'teamspace' AND NOT app.is_place_trashed(pl.id));

  WITH team AS MATERIALIZED (
    SELECT s.place_id, s.in_trash, sum(s.bytes)::bigint AS bytes FROM app.stored_bytes(ws) s
     WHERE s.area_id IS NULL AND s.bytes > 0 GROUP BY 1, 2
  ), chat AS (
    SELECT COALESCE(sum(v.size), 0)::bigint AS bytes FROM app.file f JOIN app.file_version v ON v.file_id = f.id
     WHERE f.workspace_id = ws AND f.channel_id IS NOT NULL)
  SELECT array_agg(t.place_id ORDER BY t.place_id) FILTER (WHERE t.place_id IS NOT NULL AND NOT t.in_trash),
         array_agg(t.bytes ORDER BY t.place_id) FILTER (WHERE t.place_id IS NOT NULL AND NOT t.in_trash),
         COALESCE(sum(t.bytes) FILTER (WHERE t.place_id IS NOT NULL AND t.in_trash), 0),
         COALESCE(sum(t.bytes) FILTER (WHERE t.place_id IS NULL), 0) - (SELECT c.bytes FROM chat c),
         (SELECT c.bytes FROM chat c)
    INTO places, sizes, told.trash_bytes, told.other_bytes, told.chat_bytes
    FROM team t;

  IF told.weekly_at IS NULL OR told.weekly_at <= now() - interval '7 days' THEN
    told.weekly_at := now();
    told.first_day := today - 30;
    told.last_day := today - 1;
    -- People are the owners of the areas, also former ones, whoever has put a file there.
    told.personal_bytes := (
      SELECT app.told_number(sum(p.bytes), count(DISTINCT p.account_id), 104857600)
        FROM (SELECT COALESCE(pe.owner_id, d.member_id) AS account_id, s.bytes
                FROM app.stored_bytes(ws) s
                JOIN app.personal pe ON pe.id = s.area_id
                LEFT JOIN app.personal_departure d ON d.area_id = pe.id
              UNION ALL
              SELECT e.account_id, e.size FROM app.personal_export e WHERE e.workspace_id = ws) p
       WHERE p.bytes > 0);
    told.agents := (
      SELECT app.told_number(count(DISTINCT t.agent_id), count(DISTINCT t.user_id) FILTER (WHERE NOT a.is_agent), 5)
        FROM app.api_token t
        JOIN app.workspace_member m ON m.workspace_id = ws AND m.user_id = t.user_id
        JOIN app.auth_user a ON a.id = t.user_id AND a.locked_at IS NULL
       WHERE app.token_is_live(t.revoked_at, t.expires_at)
         AND (t.workspace_ids IS NULL OR ws = ANY (t.workspace_ids) OR app.token_opens_area(t, ws) OR EXISTS (
           SELECT 1 FROM app.place pl
            WHERE pl.id = ANY (t.project_ids) AND pl.workspace_id = ws
              AND NOT app.is_private_place(pl.id) AND NOT app.is_place_trashed(pl.id))));
    WITH work AS MATERIALIZED (
      SELECT DISTINCT w.kind, w.object_id, (w.at AT TIME ZONE 'UTC')::date AS day, w.account_id, w.by_agent, w.completes
        FROM app.team_work(ws, told.first_day::timestamp AT TIME ZONE 'UTC', today::timestamp AT TIME ZONE 'UTC') w
    ), active AS (
      SELECT app.told_number(count(DISTINCT w.account_id), count(DISTINCT w.account_id), 5) AS members FROM work w
         WHERE NOT app.is_agent_account(w.account_id)
    ), completed AS (
      -- Those that are still done.
      SELECT app.told_number(count(DISTINCT w.object_id), count(DISTINCT w.account_id), 5) AS tasks
        FROM work w JOIN app.task t ON t.id = w.object_id
        JOIN app.task_status s ON s.id = t.status_id AND s.category = 'done'
       WHERE w.completes
    ), edited AS (
      SELECT app.told_number(count(DISTINCT w.object_id), count(DISTINCT w.account_id), 5) AS pages
        FROM work w WHERE w.kind = 'page'
    ), shared AS (
      -- An object that somebody changed on a day counts once, however often they did.
      SELECT CASE WHEN count(DISTINCT c.account_id) FILTER (WHERE c.by_agent) >= 3
                   AND count(DISTINCT c.account_id) FILTER (WHERE NOT c.by_agent) >= 3
                  THEN round(count(*) FILTER (WHERE c.by_agent) * 10.0 / count(*)) * 10 END AS percent
        FROM (SELECT DISTINCT w.kind, w.object_id, w.day, w.account_id, w.by_agent FROM work w) c)
    SELECT a.members, c.tasks, e.pages, s.percent
      INTO told.active_members, told.completed_tasks, told.edited_pages, told.agent_share
      FROM active a, completed c, edited e, shared s;
  END IF;

  -- Only now, so that nobody waits for the counting. From the outside in: the rows here go with their place and their
  -- workspace, and whoever deletes one of these holds it first.
  PERFORM 1 FROM app.workspace w WHERE w.id = ws FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM app.lock_places(places);
  DELETE FROM app.workspace_usage_place u WHERE u.workspace_id = ws;
  WITH added AS (
    INSERT INTO app.workspace_usage_place (place_id, workspace_id, bytes)
      SELECT pl.id, ws, n.bytes FROM unnest(places, sizes) AS n (id, bytes) JOIN app.place pl ON pl.id = n.id
      RETURNING bytes)
  SELECT COALESCE(sum(a.bytes), 0) INTO told.places_bytes FROM added a;
  INSERT INTO app.workspace_usage AS u (
      workspace_id, calculated_at, members, guests, projects, archived_projects, pages, places_bytes, trash_bytes,
      other_bytes, chat_bytes, weekly_at, first_day, last_day, personal_bytes, agents, active_members, completed_tasks,
      edited_pages, agent_share)
    VALUES (
      told.workspace_id, told.calculated_at, told.members, told.guests, told.projects, told.archived_projects,
      told.pages, told.places_bytes, told.trash_bytes, told.other_bytes, told.chat_bytes, told.weekly_at, told.first_day,
      told.last_day, told.personal_bytes, told.agents, told.active_members, told.completed_tasks,
      told.edited_pages, told.agent_share)
    ON CONFLICT (workspace_id) DO UPDATE SET
      calculated_at = excluded.calculated_at, members = excluded.members, guests = excluded.guests,
      projects = excluded.projects, archived_projects = excluded.archived_projects, pages = excluded.pages,
      places_bytes = excluded.places_bytes, trash_bytes = excluded.trash_bytes, other_bytes = excluded.other_bytes,
      chat_bytes = excluded.chat_bytes,
      weekly_at = excluded.weekly_at, first_day = excluded.first_day, last_day = excluded.last_day,
      personal_bytes = excluded.personal_bytes, agents = excluded.agents, active_members = excluded.active_members,
      completed_tasks = excluded.completed_tasks, edited_pages = excluded.edited_pages,
      agent_share = excluded.agent_share;
END;
$$;

CREATE OR REPLACE FUNCTION app.record_token_access() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  WITH reach AS MATERIALIZED (
    SELECT m.workspace_id,
           OLD.workspace_ids IS NULL OR m.workspace_id = ANY (OLD.workspace_ids)
             OR app.token_opens_area(OLD, m.workspace_id) OR EXISTS (
             SELECT 1 FROM app.place pl
              WHERE pl.id = ANY (OLD.project_ids) AND pl.workspace_id = m.workspace_id
                AND app.token_level(OLD, pl.kind) <> 'none') AS had,
           NEW.workspace_ids IS NULL OR m.workspace_id = ANY (NEW.workspace_ids)
             OR app.token_opens_area(NEW, m.workspace_id) OR EXISTS (
             SELECT 1 FROM app.place pl
              WHERE pl.id = ANY (NEW.project_ids) AND pl.workspace_id = m.workspace_id
                AND app.token_level(NEW, pl.kind) <> 'none') AS has
      FROM app.workspace_member m
     WHERE m.user_id = NEW.user_id
       AND NOT EXISTS (SELECT 1 FROM app.deleted_workspace d WHERE d.workspace_id = m.workspace_id)
  ), spot AS MATERIALIZED (
    SELECT pl.id, pl.workspace_id, pl.kind,
           (OLD.workspace_ids IS NULL OR pl.workspace_id = ANY (OLD.workspace_ids) OR pl.id = ANY (OLD.project_ids)
               OR app.token_spans_area(OLD, pl.kind, pl.workspace_id))
             AND NOT (OLD.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL))
             AND app.token_level(OLD, pl.kind) <> 'none' AS had,
           (NEW.workspace_ids IS NULL OR pl.workspace_id = ANY (NEW.workspace_ids) OR pl.id = ANY (NEW.project_ids)
               OR app.token_spans_area(NEW, pl.kind, pl.workspace_id))
             AND NOT (NEW.excludes_personal AND (pl.kind = 'personal' OR pl.area_id IS NOT NULL))
             AND app.token_level(NEW, pl.kind) <> 'none' AS has
      FROM app.place pl
     WHERE pl.id IN (SELECT a.place_id FROM app.account_places(NEW.user_id, 'project.view') a)
  ), told AS MATERIALIZED (
    SELECT r.workspace_id, NULL::uuid AS place_id, 'workspace' AS type, r.workspace_id AS object_id, r.had
      FROM reach r WHERE r.had <> r.has
    UNION ALL
    SELECT s.workspace_id, s.id, s.kind, s.id, s.had
      FROM spot s JOIN reach r ON r.workspace_id = s.workspace_id AND r.had AND r.has
     WHERE s.had <> s.has
  ), head AS (
    INSERT INTO app.change_head AS h (workspace_id, last_seq)
      SELECT t.workspace_id, count(*) FROM told t GROUP BY t.workspace_id ORDER BY t.workspace_id
    ON CONFLICT (workspace_id) DO UPDATE SET last_seq = h.last_seq + excluded.last_seq
    RETURNING h.workspace_id, h.last_seq
  )
  INSERT INTO app.change (workspace_id, seq, project_id, object_type, object_id, kind, token_id)
    SELECT t.workspace_id,
           head.last_seq + 1 - row_number() OVER (PARTITION BY t.workspace_id ORDER BY t.object_id DESC),
           t.place_id, t.type, t.object_id, CASE WHEN t.had THEN 'access_lost' ELSE 'access_gained' END, NEW.id
      FROM told t JOIN head ON head.workspace_id = t.workspace_id;
  RETURN NULL;
END;
$$;

-- As before. The areas go with a workspace that is deleted for good.
CREATE OR REPLACE FUNCTION app.purge_workspace_tokens(ws uuid) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT x.id, array_remove(x.workspace_ids, ws) AS workspaces, l.places,
           array_remove(x.all_projects_in, ws) AS projects, array_remove(x.all_knowledge_in, ws) AS knowledge,
           array_remove(x.all_bases_in, ws) AS bases
      FROM app.api_token x
     CROSS JOIN LATERAL (
       SELECT ARRAY(SELECT p.id FROM unnest(x.project_ids) WITH ORDINALITY p (id, n)
                     WHERE NOT EXISTS (SELECT 1 FROM app.purged g WHERE g.id = p.id AND g.workspace_id = ws)
                     ORDER BY p.n) AS places) l
     WHERE x.workspace_ids IS NOT NULL
       AND (ws = ANY (x.workspace_ids || x.all_projects_in || x.all_knowledge_in || x.all_bases_in)
         OR cardinality(l.places) < cardinality(x.project_ids))
     ORDER BY x.id FOR UPDATE OF x
  LOOP
    IF cardinality(t.workspaces || t.places || t.projects || t.knowledge || t.bases) = 0 THEN
      DELETE FROM app.api_token x WHERE x.id = t.id;
    ELSE
      UPDATE app.api_token x SET workspace_ids = t.workspaces, project_ids = t.places,
             all_projects_in = t.projects, all_knowledge_in = t.knowledge, all_bases_in = t.bases
       WHERE x.id = t.id;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION app.api_token_keep_restriction() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  limits CONSTANT text[] := '{workspace_ids,project_ids,all_projects_in,all_knowledge_in,all_bases_in}';
BEGIN
  IF OLD.follows_agent IS NOT NULL OR app.acting_account() IS NOT NULL THEN
    IF (OLD.follows_agent IS NOT NULL OR app.acting_account() = OLD.user_id) AND app.acting_token() IS NULL
       AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NULL
       AND (NEW.id, NEW.user_id, NEW.agent_id, NEW.token_hash, NEW.prefix)
           = (OLD.id, OLD.user_id, OLD.agent_id, OLD.token_hash, OLD.prefix) THEN
      RETURN NEW;
    END IF;
  ELSIF to_jsonb(NEW) - limits = to_jsonb(OLD) - limits
     AND NEW.workspace_ids <@ OLD.workspace_ids AND NEW.project_ids <@ OLD.project_ids
     AND NEW.all_projects_in <@ OLD.all_projects_in AND NEW.all_knowledge_in <@ OLD.all_knowledge_in
     AND NEW.all_bases_in <@ OLD.all_bases_in
     AND NOT EXISTS (
       SELECT 1 FROM (SELECT unnest(OLD.workspace_ids) EXCEPT SELECT unnest(NEW.workspace_ids)
                      UNION (SELECT unnest(OLD.all_projects_in) EXCEPT SELECT unnest(NEW.all_projects_in))
                      UNION (SELECT unnest(OLD.all_knowledge_in) EXCEPT SELECT unnest(NEW.all_knowledge_in))
                      UNION (SELECT unnest(OLD.all_bases_in) EXCEPT SELECT unnest(NEW.all_bases_in))) o (id)
        WHERE NOT EXISTS (
          SELECT 1 FROM app.deleted_workspace d WHERE d.workspace_id = o.id AND d.purge_started_at IS NOT NULL))
     AND NOT EXISTS (
       SELECT 1 FROM unnest(OLD.project_ids) o (id)
        WHERE o.id <> ALL (NEW.project_ids) AND NOT EXISTS (
          SELECT 1 FROM app.purged g JOIN app.deleted_workspace d ON d.workspace_id = g.workspace_id
           WHERE g.id = o.id AND d.purge_started_at IS NOT NULL)) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the restriction of a token cannot change' USING ERRCODE = 'check_violation';
END;
$$;

-- As before. An area to follow is like all of them: app.fit_agent_tokens judges each place when it comes.
CREATE OR REPLACE FUNCTION app.check_agent_token() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- What may change without a new look at every place: everything else could widen the token, also what is added later.
  -- The levels and rights may only narrow without that look, which the condition below holds.
  harmless CONSTANT text[] := '{label,name,version,last_used_at,revoked_at,request_limit,change_limit,concurrency_limit,
                                project_ids,follows_agent,read_only,issued_by,projects_level,knowledge_level,bases_level,
                                can_delete,can_export,can_import,expires_at,expires_set_at,chat_level,follows_areas}';
  ranked   CONSTANT text[] := '{none,read,comment,edit,manage}';
  chats    CONSTANT text[] := '{none,read,write}';
  acting   CONSTANT uuid := app.acting_account();
  judged   uuid[] := NEW.project_ids;
  narrows  boolean := false;
BEGIN
  IF NOT app.is_agent_account(NEW.user_id) THEN
    IF num_nonnulls(NEW.issued_by, NEW.follows_agent) > 0 THEN
      RAISE EXCEPTION 'only the token of a workspace agent has a creator' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.client_id IS NOT NULL THEN
    RAISE EXCEPTION 'an assistant acts for a person' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.follows_agent IS NULL OR NEW.workspace_ids IS DISTINCT FROM '{}' OR NOT NEW.excludes_personal
     OR (TG_OP = 'INSERT' AND (NEW.issued_by IS NULL OR NEW.issued_by IS DISTINCT FROM acting
                            OR app.acting_token() IS NOT NULL))
     OR (TG_OP = 'UPDATE' AND NEW.issued_by IS NOT NULL AND NEW.issued_by IS DISTINCT FROM OLD.issued_by) THEN
    RAISE EXCEPTION 'the token of an agent names its places and who created it' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM app.lock_assignee(NEW.user_id);
  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - harmless = to_jsonb(OLD) - harmless
     AND (NEW.read_only OR NOT OLD.read_only)
     AND array_position(ranked, NEW.projects_level) <= array_position(ranked, OLD.projects_level)
     AND array_position(ranked, NEW.knowledge_level) <= array_position(ranked, OLD.knowledge_level)
     AND array_position(ranked, NEW.bases_level) <= array_position(ranked, OLD.bases_level)
     AND array_position(chats, NEW.chat_level) <= array_position(chats, OLD.chat_level)
     AND NEW.can_delete <= OLD.can_delete AND NEW.can_export <= OLD.can_export AND NEW.can_import <= OLD.can_import
     AND COALESCE(NEW.expires_at, 'infinity') <= COALESCE(OLD.expires_at, 'infinity') THEN
    judged := ARRAY(SELECT unnest(NEW.project_ids) EXCEPT SELECT unnest(OLD.project_ids));
    narrows := true;
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(judged) p (id)
              WHERE NOT app.holds_rights_of_agent(NEW.issued_by, NEW.user_id, p.id)
                 OR (acting IS NOT NULL AND NOT app.holds_rights_of_agent(acting, NEW.user_id, p.id)))
     OR (NOT narrows AND NEW.chat_level <> 'none' AND NOT EXISTS (
       SELECT 1 FROM app.agent a JOIN app.auth_user u ON u.id = NEW.issued_by AND u.locked_at IS NULL
        WHERE a.id = NEW.agent_id AND app.is_full_member(a.workspace_id, u.id))) THEN
    RAISE EXCEPTION 'the token would open more than its creator may do'
      USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'agent_token_rights';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.fit_agent_tokens(account uuid, p uuid, narrows boolean) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  acting CONSTANT uuid := app.acting_account();
BEGIN
  PERFORM app.lock_assignee(account);
  IF narrows THEN
    UPDATE app.api_token t SET project_ids = array_remove(t.project_ids, p)
     WHERE t.user_id = account AND t.revoked_at IS NULL AND p = ANY (t.project_ids)
       AND NOT app.holds_rights_of_agent(t.issued_by, account, p);
  END IF;
  UPDATE app.api_token t SET project_ids = t.project_ids || p
   WHERE t.user_id = account AND t.revoked_at IS NULL AND p <> ALL (t.project_ids)
     AND (t.follows_agent OR app.token_area((SELECT pl.kind FROM app.place pl WHERE pl.id = p)) = ANY (t.follows_areas))
     AND app.holds_rights_of_agent(t.issued_by, account, p)
     AND (acting IS NULL OR app.holds_rights_of_agent(acting, account, p));
END;
$$;

-- As before, and an area stands beside the places, which are then only those of the others.
CREATE OR REPLACE FUNCTION app.audit_token_reach(t app.api_token, OUT workspace_id uuid, OUT places uuid[])
  RETURNS SETOF record
  LANGUAGE sql STABLE
AS $$
  SELECT m.workspace_id, CASE WHEN w.is_whole IS NOT TRUE THEN s.places END
    FROM app.workspace_member m
   CROSS JOIN LATERAL (SELECT t.workspace_ids IS NULL OR m.workspace_id = ANY (t.workspace_ids) AS is_whole) w
   CROSS JOIN LATERAL (
     SELECT ARRAY(SELECT pl.id FROM app.place pl
                   WHERE pl.id = ANY (t.project_ids) AND pl.workspace_id = m.workspace_id
                     AND NOT app.is_private_place(pl.id)
                   ORDER BY pl.id) AS places) s
   WHERE m.user_id = t.user_id
     AND NOT EXISTS (SELECT 1 FROM app.deleted_workspace d WHERE d.workspace_id = m.workspace_id)
     AND (w.is_whole OR cardinality(s.places) > 0 OR cardinality(app.token_areas_in(t, m.workspace_id)) > 0
       OR t.follows_agent IS NOT NULL)
$$;

DROP FUNCTION app.audit_token_state(app.api_token, uuid[]);
CREATE FUNCTION app.audit_token_state(t app.api_token, ws uuid, places uuid[]) RETURNS jsonb
  LANGUAGE sql STABLE
AS $$
  SELECT jsonb_build_object('readOnly', t.read_only, 'places', to_jsonb(places))
    || CASE WHEN cardinality(app.token_areas_in(t, ws)) = 0 THEN '{}'
            ELSE jsonb_build_object('areas', to_jsonb(app.token_areas_in(t, ws))) END
    || CASE WHEN t.client_id IS NULL THEN '{}' ELSE jsonb_build_object('assistant', t.client_id) END
    || CASE WHEN t.projects_level = 'manage' AND t.knowledge_level = 'manage' AND t.bases_level = 'manage' THEN '{}'
            ELSE jsonb_build_object('levels', jsonb_build_object(
              'projects', t.projects_level, 'knowledge', t.knowledge_level, 'bases', t.bases_level)) END
    || CASE WHEN t.chat_level = 'none' THEN '{}' ELSE jsonb_build_object('chat', t.chat_level) END
    || (SELECT CASE WHEN cardinality(w.names) = 0 THEN '{}' ELSE jsonb_build_object('withheld', to_jsonb(w.names)) END
          FROM (SELECT ARRAY(
                  SELECT r.name FROM (VALUES ('delete', t.can_delete OR (t.read_only AND t.chat_level <> 'write')),
                                             ('export', t.can_export),
                                             ('import', t.can_import OR t.read_only)) r (name, held)
                   WHERE NOT r.held) AS names) w)
    || CASE WHEN t.can_automate THEN jsonb_build_object('granted', jsonb_build_array('automate')) ELSE '{}' END
    || CASE WHEN t.expires_at IS NULL THEN '{}' ELSE jsonb_build_object('expiresAt', t.expires_at) END
$$;
REVOKE EXECUTE ON FUNCTION app.audit_token_state(app.api_token, uuid, uuid[]) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.audit_token() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Only app.follow_password revokes from a trigger. app.lock_account locks the account first.
  cause   CONSTANT text := CASE
    WHEN TG_OP = 'INSERT' THEN NULL
    WHEN pg_trigger_depth() > 1 THEN 'password'
    WHEN EXISTS (SELECT 1 FROM app.auth_user u WHERE u.id = NEW.user_id AND u.locked_at IS NOT NULL) THEN 'locked'
    WHEN app.acting_account() IS NOT NULL OR NEW.client_id IS NULL THEN NULL
    WHEN app.is_connection_unused(NEW) THEN 'unused'
    ELSE 'reused' END;
  -- Whoever sets a new password for themselves acts for no account yet.
  is_self CONSTANT boolean := cause = 'password' AND app.acting_account() IS NULL;
  reached record;
  scope   jsonb;
BEGIN
  IF is_self THEN
    PERFORM set_config('buketz.acting_account', NEW.user_id::text, true);
  ELSIF app.acting_account() IS NULL AND COALESCE(cause, '') NOT IN ('unused', 'reused') THEN
    RETURN NULL;
  END IF;
  FOR reached IN SELECT * FROM app.audit_token_reach(NEW) LOOP
    scope := app.audit_token_state(NEW, reached.workspace_id, reached.places);
    PERFORM app.write_audit('tokens', 'token', false, NULL,
      ARRAY[ROW(reached.workspace_id, NULL, NEW.id, NULL, NEW.name, NULL, NULL)::app.audit_object],
      CASE WHEN TG_OP = 'UPDATE' THEN scope END,
      CASE WHEN TG_OP = 'INSERT' THEN scope WHEN cause IS NOT NULL THEN jsonb_build_object('cause', cause) END,
      NULL, app.audit_holder(NEW.user_id, NULL, NULL));
    -- It is something of the workspace itself. In other_place_ids search and filter by place find it.
    UPDATE app.audit_item i SET other_place_ids = reached.places
     WHERE i.entry_id = currval('app.audit_entry_id_seq') AND cardinality(reached.places) > 0;
  END LOOP;
  IF is_self THEN
    PERFORM set_config('buketz.acting_account', '', true);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION app.audit_token_scope() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  reached record;
BEGIN
  FOR reached IN
    SELECT COALESCE(o.workspace_id, n.workspace_id) AS workspace_id,
           CASE WHEN o.workspace_id IS NOT NULL THEN
             app.audit_token_state(OLD, o.workspace_id, o.places) END AS old_scope,
           CASE WHEN n.workspace_id IS NOT NULL THEN
             app.audit_token_state(NEW, n.workspace_id, n.places) END AS new_scope,
           NULLIF(ARRAY(SELECT DISTINCT p.id FROM unnest(o.places || n.places) p (id)), '{}') AS places
      FROM app.audit_token_reach(OLD) o
      FULL JOIN app.audit_token_reach(NEW) n ON n.workspace_id = o.workspace_id
     ORDER BY 1
  LOOP
    CONTINUE WHEN reached.old_scope IS NOT DISTINCT FROM reached.new_scope;
    PERFORM app.write_audit('tokens', 'token', false, NULL,
      ARRAY[ROW(reached.workspace_id, NULL, NEW.id, NULL, NEW.name, NULL, NULL)::app.audit_object],
      reached.old_scope, reached.new_scope, NULL, app.audit_holder(NEW.user_id, NULL, NULL));
    UPDATE app.audit_item i SET other_place_ids = reached.places
     WHERE i.entry_id = currval('app.audit_entry_id_seq') AND reached.places IS NOT NULL;
  END LOOP;
  RETURN NULL;
END;
$$;

-- No place beside an area is none, not one that the reader may not know.
CREATE OR REPLACE FUNCTION app.audit_state(state jsonb, is_owner boolean, places uuid[]) RETURNS jsonb
  LANGUAGE plpgsql STABLE
  SET plan_cache_mode = auto
AS $$
DECLARE
  named uuid;
  ids   uuid[];
  seen  integer;
BEGIN
  IF state ->> 'parent' IS NOT NULL THEN
    named := (state ->> 'parent')::uuid;
    RETURN jsonb_set(state, '{parent}', COALESCE(
      (SELECT jsonb_build_object('id', p.id, 'title', p.title) FROM app.page p
        WHERE p.id = named AND app.audit_shows(is_owner, places, p.place_id, NULL, false)),
      '{"id": null, "title": null}'));
  ELSIF state ->> 'folder' IS NOT NULL THEN
    named := (state ->> 'folder')::uuid;
    RETURN jsonb_set(state, '{folder}', COALESCE(
      (SELECT jsonb_build_object('id', d.id, 'title', d.name) FROM app.file_folder d
        WHERE d.id = named AND app.audit_shows(is_owner, places, d.place_id, NULL, false)),
      '{"id": null, "title": null}'));
  ELSIF state ->> 'base' IS NOT NULL THEN
    named := (state ->> 'base')::uuid;
    RETURN jsonb_set(state, '{base}', app.audit_place(named, app.audit_shows(is_owner, places, named, NULL, false)));
  ELSIF state ->> 'person' IS NOT NULL THEN
    named := (state ->> 'person')::uuid;
    RETURN jsonb_set(state, '{person}', COALESCE(
      (SELECT jsonb_build_object('id', u.id, 'name', u.name) FROM app.auth_user u WHERE u.id = named),
      jsonb_build_object('id', named, 'name', 'Gelöschtes Konto')));
  ELSIF state ->> 'places' IS NOT NULL AND NOT (state ? 'areas' AND state -> 'places' = '[]') THEN
    ids := ARRAY(SELECT p.id::uuid FROM jsonb_array_elements_text(state -> 'places') p (id));
    seen := (SELECT count(*) FROM unnest(ids) p (id) WHERE app.audit_shows(is_owner, places, p.id, NULL, false));
    RETURN jsonb_set(state, '{places}', app.audit_side(ids, is_owner, places)
      || CASE WHEN NOT is_owner AND seen > 0 AND seen < cardinality(ids)
              THEN jsonb_build_array(app.audit_place(ids[1], false)) ELSE '[]' END);
  END IF;
  RETURN state;
END;
$$;

-- As before, and the areas count like the workspaces and places.
DROP TRIGGER api_token_claims ON app.api_token;
CREATE TRIGGER api_token_claims AFTER UPDATE ON app.api_token FOR EACH ROW
  WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at OR OLD.read_only IS DISTINCT FROM NEW.read_only
        OR OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level)
  EXECUTE FUNCTION app.end_claims_soon();
DROP TRIGGER api_token_revocation_notify ON app.api_token;
CREATE TRIGGER api_token_revocation_notify AFTER UPDATE ON app.api_token FOR EACH ROW
  WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at OR OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids
        OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.all_knowledge_in IS DISTINCT FROM NEW.all_knowledge_in
        OR OLD.all_bases_in IS DISTINCT FROM NEW.all_bases_in
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level
        OR OLD.knowledge_level IS DISTINCT FROM NEW.knowledge_level
        OR OLD.bases_level IS DISTINCT FROM NEW.bases_level)
  EXECUTE FUNCTION app.notify_streams('user_id');
DROP TRIGGER api_token_scope_access ON app.api_token;
CREATE TRIGGER api_token_scope_access AFTER UPDATE ON app.api_token FOR EACH ROW
  WHEN (app.acting_account() IS NOT NULL AND NEW.revoked_at IS NULL AND (
        OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.all_knowledge_in IS DISTINCT FROM NEW.all_knowledge_in
        OR OLD.all_bases_in IS DISTINCT FROM NEW.all_bases_in
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level
        OR OLD.knowledge_level IS DISTINCT FROM NEW.knowledge_level
        OR OLD.bases_level IS DISTINCT FROM NEW.bases_level))
  EXECUTE FUNCTION app.record_token_access();
DROP TRIGGER api_token_agent_released ON app.api_token;
CREATE TRIGGER api_token_agent_released AFTER UPDATE ON app.api_token FOR EACH ROW
  WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at OR OLD.read_only IS DISTINCT FROM NEW.read_only
        OR OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level OR OLD.token_hash IS DISTINCT FROM NEW.token_hash)
  EXECUTE FUNCTION app.release_token_tasks();
DROP TRIGGER api_token_released ON app.api_token;
CREATE CONSTRAINT TRIGGER api_token_released AFTER UPDATE ON app.api_token DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.revoked_at IS DISTINCT FROM NEW.revoked_at OR OLD.read_only IS DISTINCT FROM NEW.read_only
        OR OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level OR OLD.token_hash IS DISTINCT FROM NEW.token_hash)
  EXECUTE FUNCTION app.record_released_tasks();
DROP TRIGGER api_token_version ON app.api_token;
CREATE TRIGGER api_token_version BEFORE UPDATE ON app.api_token FOR EACH ROW
  WHEN (OLD.label IS DISTINCT FROM NEW.label OR OLD.read_only IS DISTINCT FROM NEW.read_only
        OR OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.all_knowledge_in IS DISTINCT FROM NEW.all_knowledge_in
        OR OLD.all_bases_in IS DISTINCT FROM NEW.all_bases_in
        OR OLD.follows_areas IS DISTINCT FROM NEW.follows_areas
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level
        OR OLD.knowledge_level IS DISTINCT FROM NEW.knowledge_level
        OR OLD.bases_level IS DISTINCT FROM NEW.bases_level OR OLD.can_delete IS DISTINCT FROM NEW.can_delete
        OR OLD.can_export IS DISTINCT FROM NEW.can_export OR OLD.can_import IS DISTINCT FROM NEW.can_import
        OR OLD.can_automate IS DISTINCT FROM NEW.can_automate
        OR OLD.request_limit IS DISTINCT FROM NEW.request_limit
        OR OLD.change_limit IS DISTINCT FROM NEW.change_limit
        OR OLD.concurrency_limit IS DISTINCT FROM NEW.concurrency_limit
        OR OLD.expires_at IS DISTINCT FROM NEW.expires_at)
  EXECUTE FUNCTION app.count_version();
DROP TRIGGER api_token_restriction_immutable ON app.api_token;
CREATE TRIGGER api_token_restriction_immutable BEFORE UPDATE ON app.api_token FOR EACH ROW
  WHEN (OLD.read_only IS DISTINCT FROM NEW.read_only OR OLD.workspace_ids IS DISTINCT FROM NEW.workspace_ids
        OR OLD.project_ids IS DISTINCT FROM NEW.project_ids
        OR OLD.all_projects_in IS DISTINCT FROM NEW.all_projects_in
        OR OLD.all_knowledge_in IS DISTINCT FROM NEW.all_knowledge_in
        OR OLD.all_bases_in IS DISTINCT FROM NEW.all_bases_in
        OR OLD.excludes_personal IS DISTINCT FROM NEW.excludes_personal
        OR OLD.projects_level IS DISTINCT FROM NEW.projects_level
        OR OLD.knowledge_level IS DISTINCT FROM NEW.knowledge_level
        OR OLD.bases_level IS DISTINCT FROM NEW.bases_level OR OLD.can_delete IS DISTINCT FROM NEW.can_delete
        OR OLD.can_export IS DISTINCT FROM NEW.can_export OR OLD.can_import IS DISTINCT FROM NEW.can_import
        OR OLD.can_automate IS DISTINCT FROM NEW.can_automate
        OR OLD.request_limit IS DISTINCT FROM NEW.request_limit
        OR OLD.change_limit IS DISTINCT FROM NEW.change_limit
        OR OLD.concurrency_limit IS DISTINCT FROM NEW.concurrency_limit)
  EXECUTE FUNCTION app.api_token_keep_restriction();
