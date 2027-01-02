-- Carrying out workflows of any number of steps. What sets one off still adds a row to app.automation_run, which waits
-- and is the log afterwards. New is where the run is: every step is a transaction of its own and writes what it did to
-- app.automation_run_step together with what comes next. So a worker that ends at any point leaves a run that goes on
-- with the step that is not done yet.
--
-- A run that waited before this migration begins with its workflow as it is then, like any other.

-- ------------------------------------------------------------------------------------- where a run is

ALTER TABLE app.automation_run
  -- NULL until the run begins. From then on it goes on as what it began with, whatever is published meanwhile.
  ADD COLUMN began_at   timestamptz,
  -- Whom the workflow acted for then. NULL once that account is gone, which ends the run.
  ADD COLUMN account_id uuid REFERENCES app.auth_user (id) ON DELETE SET NULL,
  -- Limits what the run reaches, so it does not go on without it.
  ADD COLUMN token_id   uuid REFERENCES app.api_token (id) ON DELETE CASCADE,
  -- Of app.automation or app.automation_version.
  ADD COLUMN number     integer,
  -- The step that comes next, in which pass of which repetition: the last number is that of the innermost one.
  ADD COLUMN next_step  text,
  ADD COLUMN pass       integer[] NOT NULL DEFAULT '{}',
  -- Steps that were begun, the trigger included.
  ADD COLUMN step_count integer NOT NULL DEFAULT 0,
  -- Counts what the worker writes, so that it never writes the outcome of a step twice.
  ADD COLUMN revision   integer NOT NULL DEFAULT 0,
  -- Of a run that waits for its time.
  ADD COLUMN wakes_at   timestamptz,
  -- When somebody let a failed run go on, who it was, and step_count at that time. What had failed by then is done again.
  ADD COLUMN repeated_at   timestamptz,
  ADD COLUMN repeated_by   uuid REFERENCES app.auth_user (id) ON DELETE SET NULL,
  ADD COLUMN repeated_from integer,
  -- Of a step that is done again: its way ends with its own pass, this deep. The passes after that are done already.
  ADD COLUMN within     integer,
  ADD COLUMN is_begun   boolean GENERATED ALWAYS AS (began_at IS NOT NULL) STORED,
  ADD CHECK (began_at IS NULL OR number IS NOT NULL),
  -- 'test:' and an id: a test, see app.begin_automation_test.
  DROP CONSTRAINT automation_run_occasion_check,
  ADD CONSTRAINT automation_run_occasion_check
    CHECK (occasion ~ '^(event:[0-9a-f-]{36}|test:[0-9a-f-]{36}|day:\d{4,}-\d{2}-\d{2})$');
DROP INDEX app.automation_run_waiting_idx;
-- Of each workflow the one that is next, among those that have begun and among the others.
CREATE INDEX automation_run_waiting_idx ON app.automation_run (automation_id, is_begun, next_attempt_at, seq)
  WHERE status = 'waiting';
-- Those that count as running at the same time.
CREATE INDEX automation_run_active_idx ON app.automation_run (automation_id)
  WHERE status = 'waiting' AND is_begun AND wakes_at IS NULL;
CREATE INDEX automation_run_account_idx ON app.automation_run (account_id) WHERE account_id IS NOT NULL;
CREATE INDEX automation_run_repeated_by_idx ON app.automation_run (repeated_by) WHERE repeated_by IS NOT NULL;
-- For who looks for what went wrong.
CREATE INDEX automation_run_failed_idx ON app.automation_run (automation_id, seq) WHERE status = 'failed';
CREATE INDEX automation_run_token_idx ON app.automation_run (token_id) WHERE token_id IS NOT NULL;
DROP INDEX app.automation_run_created_at_idx;
CREATE INDEX automation_run_finished_at_idx ON app.automation_run (finished_at);
-- The log ends 30 days after the run, which can have waited longer than that.
ALTER POLICY automation_run_expired_select ON app.automation_run
  USING ((SELECT app.acting_account()) IS NULL AND finished_at <= now() - interval '30 days');
ALTER POLICY automation_run_expired_delete ON app.automation_run
  USING (app.acting_account() IS NULL AND finished_at <= now() - interval '30 days');

-- Each step of a run once in each pass, which also keeps it from being done twice.
CREATE TABLE app.automation_run_step (
  run_id      uuid        NOT NULL REFERENCES app.automation_run (id) ON DELETE CASCADE,
  -- In the order in which they began.
  n           integer     NOT NULL,
  step_id     text        NOT NULL,
  -- Empty outside of repetitions.
  pass        integer[]   NOT NULL DEFAULT '{}',
  -- running: a repetition with passes to come, or a step that waits for its time.
  status      text        NOT NULL CHECK (status IN ('running', 'done', 'failed', 'canceled')),
  -- The way that was taken, NULL while there is none.
  outlet      text,
  -- Why it failed or had nothing to do.
  reason      text,
  -- What later steps know of it: references and small values, never a copy of what an object holds.
  data        jsonb       NOT NULL DEFAULT '{}',
  -- The objects that it worked with, as references by the setting that names them.
  uses        jsonb       NOT NULL DEFAULT '{}',
  -- Of a repetition: what it goes through.
  items       jsonb,
  item_count  integer,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY (run_id, n),
  UNIQUE (run_id, step_id, pass),
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK ((items IS NULL) = (item_count IS NULL))
);
REVOKE INSERT, UPDATE, DELETE ON app.automation_run_step FROM buketz_app;
ALTER TABLE app.automation_run_step ENABLE ROW LEVEL SECURITY;
-- The subselect is subject to the policies of app.automation_run.
CREATE POLICY automation_run_step_select ON app.automation_run_step FOR SELECT
  USING (EXISTS (SELECT 1 FROM app.automation_run w WHERE w.id = run_id));

-- However a run ends, nothing of it goes on.
CREATE FUNCTION app.end_automation_steps() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE app.automation_run_step s SET status = 'canceled', finished_at = clock_timestamp()
   WHERE s.run_id = NEW.id AND s.status = 'running';
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION app.end_automation_steps() FROM PUBLIC;
CREATE TRIGGER automation_run_ended AFTER UPDATE OF status ON app.automation_run
  FOR EACH ROW WHEN (OLD.status = 'waiting' AND NEW.status <> 'waiting' AND OLD.began_at IS NOT NULL)
  EXECUTE FUNCTION app.end_automation_steps();

-- A test of a workflow carries out its steps in one transaction that is taken back, so that it cannot differ from a run.
-- Nothing may keep what it did, whatever goes wrong there.
CREATE FUNCTION app.refuse_kept_test() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'a test of a workflow leaves nothing behind';
END;
$$;
REVOKE EXECUTE ON FUNCTION app.refuse_kept_test() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER automation_run_tested AFTER INSERT ON app.automation_run DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (starts_with(NEW.occasion, 'test:')) EXECUTE FUNCTION app.refuse_kept_test();

-- As before, and a test takes no number, which the next task would lack: a sequence takes nothing back.
CREATE OR REPLACE FUNCTION app.number_tasks() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO app.task_number (project_id, number, task_id, workspace_id, is_origin)
    SELECT c.project_id, CASE WHEN NULLIF(current_setting('app.automation_test', true), '') IS NULL
                              THEN nextval(app.task_number_sequence(c.project_id)::regclass)
                              ELSE 2000000000 + floor(random() * 100000000) END, c.task_id, c.workspace_id, c.is_origin
      FROM (SELECT a.project_id, a.task_id, a.workspace_id,
                   row_number() OVER (PARTITION BY a.task_id ORDER BY pl.area_id IS NOT NULL, a.position) = 1
                     AND NOT EXISTS (SELECT 1 FROM app.task_number n WHERE n.task_id = a.task_id)
                     AND NOT EXISTS (
                       SELECT 1 FROM app.task_project o
                        WHERE o.task_id = a.task_id
                          -- Not asked by the task, which would read all that were added for each of them.
                          AND (o.task_id, o.project_id) NOT IN (SELECT x.task_id, x.project_id FROM added x)) AS is_origin
              FROM added a JOIN app.place pl ON pl.id = a.project_id
             WHERE NOT EXISTS (SELECT 1 FROM app.task_number n
                                WHERE n.task_id = a.task_id AND n.project_id = a.project_id)
             ORDER BY a.position) c
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

-- ------------------------------------------------------------------------------------- what is a rule

-- What the second step does in the terms of a rule, NULL for anything that no rule does. ruleOfWorkflow in
-- src/lib/automations/as-workflow.ts says the same. A rule is halted when what its action names is gone, and the log and
-- the former endpoints tell of it in these terms.
CREATE OR REPLACE FUNCTION app.rule_action(workflow jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
           WHEN s.type = s.kind || '.set_field' AND s.its ->> s.kind = s.about
                AND jsonb_typeof(s.its -> 'value') <> 'object' THEN
             jsonb_build_object('type', 'set_field', 'value', s.its -> 'value')
             || CASE s.kind WHEN 'task' THEN jsonb_build_object('field', s.its -> 'field')
                            ELSE jsonb_build_object('fieldId', s.its -> 'fieldId') END
           WHEN s.type = 'task.create'
                AND NOT EXISTS (SELECT 1 FROM regexp_split_to_table(s.its ->> 'title', '\{\{[^{}]*\}\}') t (part)
                                 WHERE t.part ~ '\{[^{}]*\}')
                AND NOT EXISTS (SELECT 1 FROM regexp_matches(s.its ->> 'title', '\{\{([^{}]*)\}\}', 'g') m (named)
                                 WHERE NOT s.names ? btrim(m.named[1], E' \t\n\r')) THEN
             jsonb_build_object('type', 'create_task', 'projectId', s.its -> 'projectId', 'title', (
               SELECT string_agg(CASE WHEN p.n % 2 = 1 THEN p.part ELSE '{' || (s.names ->> btrim(p.part, E' \t\n\r')) || '}' END,
                                 '' ORDER BY p.n)
                 -- Texts and names in turn. A text holds no such sign, JSON for the database has none.
                 FROM regexp_split_to_table(
                   regexp_replace(s.its ->> 'title', '\{\{([^{}]*)\}\}', E'\x01\\1\x01', 'g'), E'\x01') WITH ORDINALITY p (part, n)))
           WHEN s.type = 'notification.send' AND s.its ->> 'about' = s.about THEN
             CASE WHEN jsonb_typeof(s.its -> 'to') = 'string'
                  THEN jsonb_build_object('type', 'notify', 'accountId', s.its -> 'to')
                  WHEN s.kind = 'task' AND s.its #>> '{to,data}' = s.about || '.assignee'
                  THEN '{"type": "notify", "accountId": null}'
                  WHEN s.kind = 'entry' AND starts_with(s.its #>> '{to,data}', s.about || '.values.')
                  THEN jsonb_build_object('type', 'notify', 'fieldId',
                                          substr(s.its #>> '{to,data}', length(s.about || '.values.') + 1)) END
           WHEN s.type = 'webhook.call' AND s.its ->> 'about' = s.about THEN
             jsonb_build_object('type', 'call_webhook', 'webhookId', s.its -> 'webhookId')
         END
    FROM (SELECT x.*, x.trigger || '.' || x.kind AS about, CASE x.kind
                   WHEN 'task' THEN jsonb_build_object(x.trigger || '.task.title', 'Name',
                                                       x.trigger || '.project.name', 'Projekt', x.trigger || '.day', 'Datum')
                   ELSE jsonb_build_object(x.trigger || '.entry.name', 'Name', x.trigger || '.table.name', 'Tabelle',
                                           x.trigger || '.base.name', 'Base', x.trigger || '.day', 'Datum') END AS names
            FROM (SELECT workflow #>> '{steps,1,type}' AS type, workflow #> '{steps,1,settings}' AS its,
                         COALESCE(workflow #>> '{steps,0,id}', '') AS trigger,
                         split_part(workflow #>> '{steps,0,type}', '.', 1) AS kind) x) s
   WHERE jsonb_array_length(workflow -> 'steps') = 2
$$;

-- ------------------------------------------------------------------------------------- whom a run acts for

-- As before, and within app.acting_scope: the token with which somebody published a workflow. It limits the workflow to
-- what it covers, also once it has ended, when it could not act itself any more.
CREATE OR REPLACE FUNCTION app.has_place_permission(p uuid, perm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.account_places(app.acting_account(), perm) a
     WHERE a.place_id = p
       AND ((SELECT app.acting_token()) IS NULL
         OR EXISTS (SELECT 1 FROM app.acting_token_covers(a.place_id, a.workspace_id, perm)))
       AND (NULLIF(current_setting('app.acting_scope', true), '') IS NULL
         OR app.token_spans(NULLIF(current_setting('app.acting_scope', true), '')::uuid, a.place_id))
       AND (NULLIF(current_setting('buketz.only_private_place', true), '') IS NULL
         OR a.place_id::text = current_setting('buketz.only_private_place', true)
         OR NOT app.is_private_place(a.place_id))
       AND (NULLIF(current_setting('buketz.seen_by', true), '') IS NULL
         OR app.account_has_place_permission(
              NULLIF(current_setting('buketz.seen_by', true), '')::uuid, a.place_id, perm)))
    OR (perm = 'project.view' AND NULLIF(current_setting('buketz.inspection_access', true), '') IS NOT NULL
      AND p IN (SELECT app.inspected_places()))
$$;
CREATE OR REPLACE FUNCTION app.places_with_permission(perm text) RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER COST 1 ROWS 10
  SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = force_generic_plan
AS $$
BEGIN
  RETURN QUERY
  SELECT p.place_id
    FROM (SELECT DISTINCT a.place_id, a.workspace_id
            FROM app.account_places(app.acting_account(), perm) a) p
   WHERE ((SELECT app.acting_token()) IS NULL
      OR EXISTS (SELECT 1 FROM app.acting_token_covers(p.place_id, p.workspace_id, perm)))
     AND (NULLIF(current_setting('app.acting_scope', true), '') IS NULL
      OR app.token_spans(NULLIF(current_setting('app.acting_scope', true), '')::uuid, p.place_id))
     AND (NULLIF(current_setting('buketz.only_private_place', true), '') IS NULL
      OR p.place_id::text = current_setting('buketz.only_private_place', true)
      OR NOT app.is_private_place(p.place_id))
     AND (NULLIF(current_setting('buketz.seen_by', true), '') IS NULL
      OR app.account_has_place_permission(
           NULLIF(current_setting('buketz.seen_by', true), '')::uuid, p.place_id, perm))
  UNION ALL
  SELECT i.id FROM app.inspected_places() i (id)
   WHERE perm = 'project.view' AND NULLIF(current_setting('buketz.inspection_access', true), '') IS NOT NULL;
END;
$$;

-- ------------------------------------------------------------------------------------- the worker

DROP FUNCTION app.next_automation_run();
DROP FUNCTION app.begin_automation_run(uuid);
DROP FUNCTION app.finish_automation_run(uuid, text);
DROP FUNCTION app.fail_automation_run(uuid, text);
DROP FUNCTION app.tell_of_automation(uuid);

-- Whether the place has as many runs at the same time as it may. Those that wait for their time are none of them.
CREATE FUNCTION app.is_automation_place_full(place uuid, most integer) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT count(*) >= most
    FROM (SELECT 1 FROM app.automation r JOIN app.automation_run w ON w.automation_id = r.id
           WHERE r.place_id = place AND w.status = 'waiting' AND w.is_begun AND w.wakes_at IS NULL LIMIT most) x
$$;

-- The run whose turn it is, for whom it acts and whether it only begins, no row when none is due. run is NULL when one
-- was dropped instead. Locks nothing beyond itself: app.begin_automation_step asks again. most: runs at the same time in
-- a place.
CREATE FUNCTION app.next_automation_run(most integer, OUT run uuid, OUT account uuid, OUT begins boolean)
  RETURNS SETOF record
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- No function in the query below, which could not use its index then and would read every run that sleeps.
  moment     CONSTANT timestamptz := clock_timestamp();
  taken      uuid[] := '{}';
  full_ones  uuid[] := '{}';
  pick       record;
  rule       app.automation;
BEGIN
  IF app.acting_account() IS NOT NULL THEN
    RAISE EXCEPTION 'only the worker carries out workflows' USING ERRCODE = 'insufficient_privilege';
  END IF;
  LOOP
    -- The oldest one of any place, so that thousands in one do not hold up the others. A run has the time of its last
    -- step, so a long one gives way after each.
    WITH RECURSIVE queued AS (
      (SELECT w.automation_id FROM app.automation_run w WHERE w.status = 'waiting' ORDER BY w.automation_id LIMIT 1)
      UNION ALL
      SELECT (SELECT w.automation_id FROM app.automation_run w
               WHERE w.status = 'waiting' AND w.automation_id > q.automation_id ORDER BY w.automation_id LIMIT 1)
        FROM queued q WHERE q.automation_id IS NOT NULL
    ), oldest AS (
      SELECT DISTINCT ON (r.place_id) w.id, w.is_begun, w.account_id, r.id AS automation_id, r.place_id
        FROM queued q
        JOIN app.automation r ON r.id = q.automation_id
       CROSS JOIN LATERAL (
         (SELECT x.id, x.is_begun, x.account_id, x.next_attempt_at, x.seq FROM app.automation_run x
           WHERE x.automation_id = r.id AND x.status = 'waiting' AND x.is_begun AND x.next_attempt_at <= moment
             AND x.id <> ALL (taken)
           ORDER BY x.next_attempt_at, x.seq LIMIT 1)
         UNION ALL
         (SELECT x.id, x.is_begun, x.account_id, x.next_attempt_at, x.seq FROM app.automation_run x
           WHERE x.automation_id = r.id AND x.status = 'waiting' AND NOT x.is_begun AND x.next_attempt_at <= moment
             AND x.id <> ALL (taken) AND r.place_id <> ALL (full_ones)
           ORDER BY x.next_attempt_at, x.seq LIMIT 1)) w
       ORDER BY r.place_id, w.next_attempt_at, w.seq
    )
    SELECT o.* INTO pick FROM oldest o ORDER BY random() LIMIT 1;
    IF NOT FOUND THEN
      RETURN;
    END IF;
    SELECT r.* INTO rule FROM app.automation r WHERE r.id = pick.automation_id;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    IF rule.paused_at IS NOT NULL OR app.is_automation_at_rest(rule)
       OR app.automation_fault(rule) IS NOT NULL THEN
      PERFORM app.check_automation(rule.id);
      RETURN NEXT;
      RETURN;
    END IF;
    IF NOT pick.is_begun AND app.is_automation_place_full(pick.place_id, most) THEN
      full_ones := full_ones || pick.place_id;
      CONTINUE;
    END IF;
    PERFORM 1 FROM app.automation_run w WHERE w.id = pick.id AND w.status = 'waiting' FOR UPDATE SKIP LOCKED;
    IF FOUND THEN
      IF pick.is_begun AND app.automation_fault(pick.account_id, pick.place_id, NULL, '{}') IS NOT NULL THEN
        -- The workflow acts for somebody else by now and goes on.
        UPDATE app.automation_run w SET status = 'canceled', reason = 'access_lost', finished_at = clock_timestamp()
         WHERE w.id = pick.id;
      ELSE
        run := pick.id;
        begins := NOT pick.is_begun;
        account := CASE WHEN pick.is_begun THEN pick.account_id ELSE rule.account_id END;
      END IF;
      RETURN NEXT;
      RETURN;
    END IF;
    taken := taken || pick.id;
  END LOOP;
END;
$$;

-- What a step has to know of its run.
CREATE FUNCTION app.automation_step_state(w app.automation_run, rule app.automation) RETURNS jsonb
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'revision', w.revision, 'stepId', w.next_step, 'pass', to_jsonb(w.pass), 'within', COALESCE(w.within, 0),
    -- Of a run that somebody let go on those since then.
    'stepCount', w.step_count - COALESCE(w.repeated_from - 1, 0),
    'placeId', rule.place_id, 'workspaceId', rule.workspace_id,
    'objectType', w.object_type, 'objectId', w.object_id, 'happenedAt', w.happened_at,
    'accountZone', z.own,
    'zone', COALESCE((SELECT app.zone_or_default(b.time_zone) FROM app.base b WHERE b.id = rule.place_id), z.own),
    'now', clock_timestamp(),
    -- When the step began that had to wait.
    'since', (SELECT s.started_at FROM app.automation_run_step s
               WHERE s.run_id = w.id AND s.step_id = w.next_step AND s.pass = w.pass AND s.status = 'running'),
    'loops', (SELECT COALESCE(jsonb_agg(jsonb_build_object('stepId', s.step_id, 'pass', to_jsonb(s.pass), 'count', s.item_count)
                                        ORDER BY s.n), '[]')
                FROM app.automation_run_step s WHERE s.run_id = w.id AND s.status = 'running' AND s.items IS NOT NULL))
    FROM (SELECT app.zone_or_default((SELECT t.time_zone FROM app.account_time_zone t WHERE t.account_id = w.account_id))) z (own)
$$;
REVOKE EXECUTE ON FUNCTION app.automation_step_state(app.automation_run, app.automation) FROM PUBLIC;

-- Begins the transaction of the step that is next, as the account that the run acts for, and begins the run with the
-- first one. Names the workflow to the transaction, so that nothing it does sets off another one and the histories know
-- what it was. NULL when there is nothing to do here: another worker has it, or it may not go on. expected: the revision
-- of the run that somebody has in mind.
CREATE FUNCTION app.begin_automation_step(run uuid, most integer, expected integer) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  rule     app.automation;
  pending  app.automation_run;
  document jsonb;
BEGIN
  SELECT r.* INTO rule FROM app.automation r
   WHERE r.id = (SELECT w.automation_id FROM app.automation_run w WHERE w.id = run) FOR KEY SHARE;
  IF NOT FOUND OR app.acting_account() IS NULL OR app.acting_token() IS NOT NULL OR rule.paused_at IS NOT NULL
     OR app.is_automation_at_rest(rule) OR app.automation_fault(rule) IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT w.* INTO pending FROM app.automation_run w
   WHERE w.id = run AND w.status = 'waiting' AND w.next_attempt_at <= clock_timestamp()
     AND (expected IS NULL OR w.revision = expected)
     FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF pending.began_at IS NULL THEN
    IF rule.account_id <> app.acting_account() THEN
      RETURN NULL;
    END IF;
    -- One after the other, or two workers would both find room for one more.
    PERFORM pg_advisory_xact_lock(hashtextextended('automation_runs:' || rule.place_id, 0));
    IF app.is_automation_place_full(rule.place_id, most) THEN
      RETURN NULL;
    END IF;
    UPDATE app.automation_run w
       SET began_at = clock_timestamp(), account_id = rule.account_id, token_id = rule.token_id,
           number = rule.published_number, next_step = rule.published #>> '{steps,0,id}'
     WHERE w.id = run RETURNING w.* INTO pending;
  ELSIF pending.account_id IS DISTINCT FROM app.acting_account()
     OR app.automation_fault(pending.account_id, rule.place_id, NULL, '{}') IS NOT NULL THEN
    RETURN NULL;
  END IF;
  document := CASE WHEN pending.number = rule.published_number THEN rule.published
                   ELSE (SELECT v.document FROM app.automation_version v
                          WHERE v.automation_id = rule.id AND v.number = pending.number) END;
  PERFORM set_config('buketz.automation', rule.id::text, true),
          set_config('app.acting_scope', COALESCE(pending.token_id::text, ''), true);
  RETURN app.automation_step_state(pending, rule) || jsonb_build_object('document', document);
END;
$$;

-- The run of this transaction, see above. NULL for every other one.
CREATE OR REPLACE FUNCTION app.begun_automation_run(run uuid) RETURNS app.automation_run
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w FROM app.automation_run w
   WHERE w.id = run AND w.status = 'waiting' AND w.automation_id::text = current_setting('buketz.automation', true)
     AND w.account_id = app.acting_account() AND (app.acting_token() IS NULL OR starts_with(w.occasion, 'test:'))
$$;

-- What a step brought that came before the next one, in the same pass or around it. item: that of the pass, when the
-- step is a repetition.
CREATE FUNCTION app.automation_step_result(run uuid, of_step text, OUT data jsonb, OUT item jsonb)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.data, s.items -> (w.pass[k.depth + 1] - 1)
    FROM app.begun_automation_run(run) w
   CROSS JOIN LATERAL generate_series(0, cardinality(w.pass)) k (depth)
    JOIN app.automation_run_step s ON s.run_id = w.id AND s.step_id = of_step AND s.pass = w.pass[1:k.depth]
   WHERE s.status <> 'failed'
$$;

-- Makes a step that failed the one that is next. It gets a new line in the log, before those that follow it now.
CREATE FUNCTION app.repeat_automation_step(failed app.automation_run_step) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM app.automation_run_step s WHERE s.run_id = failed.run_id AND s.n = failed.n;
  UPDATE app.automation_run w SET next_step = failed.step_id, pass = failed.pass, within = cardinality(failed.pass)
   WHERE w.id = failed.run_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION app.repeat_automation_step(app.automation_run_step) FROM PUBLIC;

-- Writes what became of the step and what comes next, in the transaction of the step. its:
--   status, outlet, reason, data, items, startedAt: of the step
--   wakesAt: it is not done yet and goes on then
--   closed: the repetitions that are over with it
--   next, pass: what comes now, without next the run is over
--   uses: the objects that it worked with
--   actions: the steps that do something, to tell whether there was anything to do
--   ends: true when the step failed in a way that ends the run as a whole
CREATE FUNCTION app.note_automation_step(run uuid, its jsonb) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  w        CONSTANT app.automation_run := app.begun_automation_run(run);
  moment   CONSTANT timestamptz := clock_timestamp();
  is_known boolean;
  again    app.automation_run_step;
  why      text;
BEGIN
  IF w.id IS NULL THEN
    RAISE EXCEPTION 'this run was not begun here' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE app.automation_run_step s
     SET status = its ->> 'status', outlet = its ->> 'outlet', reason = its ->> 'reason',
         data = COALESCE(NULLIF(its -> 'data', 'null'), '{}'), uses = COALESCE(its -> 'uses', '{}'),
         finished_at = CASE WHEN its ->> 'status' <> 'running' THEN moment END
   WHERE s.run_id = run AND s.step_id = w.next_step AND s.pass = w.pass AND s.status = 'running';
  is_known := FOUND;
  IF NOT is_known THEN
    INSERT INTO app.automation_run_step
      (run_id, n, step_id, pass, status, outlet, reason, data, uses, items, item_count, started_at, finished_at)
    VALUES (run, w.step_count + 1, w.next_step, w.pass, its ->> 'status', its ->> 'outlet', its ->> 'reason',
            COALESCE(NULLIF(its -> 'data', 'null'), '{}'), COALESCE(its -> 'uses', '{}'), NULLIF(its -> 'items', 'null'),
            jsonb_array_length(NULLIF(its -> 'items', 'null')), (its ->> 'startedAt')::timestamptz,
            CASE WHEN its ->> 'status' <> 'running' THEN moment END);
  END IF;
  UPDATE app.automation_run_step s SET status = 'done', outlet = 'done', finished_at = moment
   WHERE s.run_id = run AND s.status = 'running' AND its -> 'closed' ? s.step_id;

  UPDATE app.automation_run x
     SET step_count = x.step_count + (NOT is_known)::integer, revision = x.revision + 1, attempts = 0,
         wakes_at = (its ->> 'wakesAt')::timestamptz, next_attempt_at = COALESCE((its ->> 'wakesAt')::timestamptz, moment),
         -- One that is ended as a whole keeps its place, to go on from there when somebody lets it.
         next_step = CASE WHEN its ->> 'wakesAt' IS NOT NULL OR its ->> 'ends' = 'true' THEN x.next_step ELSE its ->> 'next' END,
         pass = CASE WHEN its ->> 'wakesAt' IS NOT NULL OR its ->> 'next' IS NULL THEN x.pass
                     ELSE ARRAY(SELECT p.at::integer FROM jsonb_array_elements_text(its -> 'pass') WITH ORDINALITY p (at, n)
                                 ORDER BY p.n) END
   WHERE x.id = run;
  IF its ->> 'wakesAt' IS NOT NULL OR its ->> 'next' IS NOT NULL THEN
    RETURN;
  END IF;

  IF its ->> 'ends' IS DISTINCT FROM 'true' THEN
    -- What else is to be done again.
    SELECT s.* INTO again FROM app.automation_run_step s
     WHERE s.run_id = run AND s.status = 'failed' AND s.n <= w.repeated_from ORDER BY s.n LIMIT 1;
    IF FOUND THEN
      PERFORM app.repeat_automation_step(again);
      RETURN;
    END IF;
  END IF;

  -- What ended the run as a whole, otherwise where it went wrong first.
  SELECT CASE WHEN its ->> 'ends' = 'true' THEN its ->> 'reason' ELSE s.reason END INTO why
    FROM app.automation_run_step s WHERE s.run_id = run AND s.status = 'failed' ORDER BY s.n LIMIT 1;
  IF FOUND THEN
    UPDATE app.automation_run x SET status = 'failed', reason = why, finished_at = moment WHERE x.id = run;
  ELSE
    UPDATE app.automation_run x
       SET status = 'done', finished_at = moment, reason = (
         SELECT CASE WHEN bool_and(s.reason IS NOT NULL) THEN (array_agg(s.reason ORDER BY s.n DESC))[1] END
           FROM app.automation_run_step s WHERE s.run_id = run AND its -> 'actions' ? s.step_id)
     WHERE x.id = run;
  END IF;
END;
$$;

-- After an error that nobody foresaw: lets the step be tried again later. False when it was tried often enough.
CREATE FUNCTION app.retry_automation_step(run uuid, expected integer) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  delays CONSTANT integer[] := '{10,60,300,1800}';
BEGIN
  IF app.acting_account() IS NOT NULL THEN
    RAISE EXCEPTION 'only the worker carries out workflows' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE app.automation_run w
     SET attempts = w.attempts + 1, next_attempt_at = clock_timestamp() + make_interval(secs => delays[w.attempts + 1])
   WHERE w.id = run AND w.status = 'waiting' AND w.revision = expected AND w.attempts < cardinality(delays);
  -- Another worker may have gone on with it meanwhile.
  RETURN FOUND OR NOT EXISTS (
    SELECT 1 FROM app.automation_run w WHERE w.id = run AND w.status = 'waiting' AND w.revision = expected);
END;
$$;

-- Ends a run that not even the outcome of a step can be written of.
CREATE FUNCTION app.end_automation_run(run uuid, expected integer) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF app.acting_account() IS NOT NULL THEN
    RAISE EXCEPTION 'only the worker carries out workflows' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE app.automation_run w SET status = 'failed', reason = 'error', finished_at = clock_timestamp()
   WHERE w.id = run AND w.status = 'waiting' AND w.revision = expected;
END;
$$;

-- Lets a failed run go on from what failed, with the version, the account and the token that it began with. What was done
-- stays done. Of a repetition only the passes that failed are gone through again. expected: the revision that somebody saw,
-- so that one failure is repeated once. Returns why it cannot, NULL when it goes on.
CREATE FUNCTION app.repeat_automation_run(run uuid, expected integer) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  rule   app.automation;
  w      app.automation_run;
  failed app.automation_run_step;
BEGIN
  -- Until the end nobody switches it off, which would not find a run that goes on only then.
  SELECT r.* INTO rule FROM app.automation r
   WHERE r.id = (SELECT x.automation_id FROM app.automation_run x WHERE x.id = run) AND r.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND OR app.acting_account() IS NULL OR NOT app.has_place_permission(rule.place_id, 'project.manage')
     OR NOT app.acting_token_may_automate() THEN
    RETURN 'not_found';
  END IF;
  SELECT x.* INTO w FROM app.automation_run x WHERE x.id = run FOR UPDATE;
  IF w.revision <> expected THEN
    RETURN 'changed';
  ELSIF w.status <> 'failed' THEN
    RETURN 'not_failed';
  ELSIF app.is_automation_at_rest(rule) THEN
    RETURN 'at_rest';
  ELSIF rule.paused_at IS NOT NULL OR app.automation_fault(rule) IS NOT NULL THEN
    RETURN 'paused';
  ELSIF w.began_at IS NOT NULL AND app.automation_fault(w.account_id, rule.place_id, NULL, '{}') IS NOT NULL THEN
    RETURN 'access_lost';
  END IF;
  -- Where it was ended as a whole, otherwise what failed first.
  SELECT s.* INTO failed FROM app.automation_run_step s
   WHERE s.run_id = run AND s.status = 'failed' AND w.next_step IS NULL ORDER BY s.n LIMIT 1;
  IF w.began_at IS NULL OR (w.next_step IS NULL AND NOT FOUND)
     OR (w.number <> rule.published_number AND NOT EXISTS (
       SELECT 1 FROM app.automation_version v WHERE v.automation_id = rule.id AND v.number = w.number)) THEN
    RETURN 'not_repeatable';
  END IF;
  UPDATE app.automation_run x
     SET status = 'waiting', reason = NULL, finished_at = NULL, attempts = 0, next_attempt_at = clock_timestamp(),
         wakes_at = NULL, revision = x.revision + 1, repeated_at = clock_timestamp(), repeated_by = app.acting_account(),
         repeated_from = x.step_count
   WHERE x.id = run;
  IF w.next_step IS NULL THEN
    PERFORM app.repeat_automation_step(failed);
  ELSE
    DELETE FROM app.automation_run_step s
     WHERE s.run_id = run AND s.step_id = w.next_step AND s.pass = w.pass AND s.status = 'failed';
    UPDATE app.automation_run_step s SET status = 'running', finished_at = NULL
     WHERE s.run_id = run AND s.status = 'canceled';
  END IF;
  RETURN NULL;
END;
$$;

-- ------------------------------------------------------------------------------------- a test

-- Begins a test of a workflow in the transaction of whoever wants it, who has to take all of it back: for the acting
-- account within the rights of its token, whatever it changes sets nothing off. Returns the id of its run.
CREATE FUNCTION app.begin_automation_test(of_automation uuid, first_step text, about_type text, about uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  rule app.automation;
  run  CONSTANT uuid := gen_random_uuid();
BEGIN
  SELECT r.* INTO rule FROM app.automation r WHERE r.id = of_automation AND r.deleted_at IS NULL;
  IF NOT FOUND OR app.acting_account() IS NULL OR NOT app.has_place_permission(rule.place_id, 'project.manage')
     OR NOT app.acting_token_may_automate() THEN
    RAISE EXCEPTION 'no workflow to test' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('buketz.automation', rule.id::text, true), set_config('app.automation_test', run::text, true);
  INSERT INTO app.automation_run (id, automation_id, workspace_id, object_type, object_id, occasion, happened_at,
                                  began_at, account_id, number, next_step)
  VALUES (run, rule.id, rule.workspace_id, about_type, about, 'test:' || run, clock_timestamp(),
          clock_timestamp(), app.acting_account(), COALESCE(rule.published_number, 0), first_step);
  RETURN run;
END;
$$;

-- As app.begin_automation_step for the next step of a test, NULL when it is over.
CREATE FUNCTION app.next_automation_test_step(run uuid) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.automation_step_state(w, r)
    FROM app.begun_automation_run(run) w JOIN app.automation r ON r.id = w.automation_id
   WHERE starts_with(w.occasion, 'test:')
$$;

-- ------------------------------------------------------------------------------------- what a run sends

-- Tells an account of a task or an entry that the run reaches. Returns why it does not, NULL when it does.
CREATE FUNCTION app.notify_of_automation(run uuid, recipient uuid, object_type text, object uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (app.begun_automation_run(run)).id IS NULL OR object_type NOT IN ('task', 'base_entry') THEN
    RAISE EXCEPTION 'no run to tell of' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF object_type = 'task' THEN
    IF NOT app.has_task_permission(object, 'project.view') THEN
      RETURN 'task_unavailable';
    ELSIF NOT EXISTS (SELECT 1 FROM app.task_project tp
                       WHERE tp.task_id = object AND tp.grants
                         AND app.account_has_place_permission(recipient, tp.project_id, 'project.view')) THEN
      RETURN 'recipient_unavailable';
    END IF;
    PERFORM app.queue_notification('automation', jsonb_build_object('taskId', object, 'recipientId', recipient));
  ELSE
    IF NOT app.sees_base_entry(object) THEN
      RETURN 'entry_unavailable';
    ELSIF NOT app.account_has_place_permission(
                recipient, (SELECT e.base_id FROM app.base_entry e WHERE e.id = object), 'project.view') THEN
      RETURN 'recipient_unavailable';
    END IF;
    PERFORM app.queue_notification('automation', jsonb_build_object('baseEntryId', object, 'recipientId', recipient));
  END IF;
  RETURN NULL;
END;
$$;

-- Calls a webhook of the place of the workflow, with the rights of that webhook and whatever events it is for. Returns
-- why it does not, NULL when it does.
CREATE FUNCTION app.call_automation_webhook(run uuid, webhook uuid, object_type text, object uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  w       CONSTANT app.automation_run := app.begun_automation_run(run);
  place   CONSTANT uuid := (SELECT r.place_id FROM app.automation r WHERE r.id = w.automation_id);
  message CONSTANT uuid := gen_random_uuid();
  cause   CONSTANT jsonb := jsonb_build_object('automation', jsonb_build_object('id', w.automation_id));
  hook    app.webhook;
  -- The place through which the webhook sees the object.
  through uuid;
BEGIN
  IF w.id IS NULL OR object_type NOT IN ('task', 'base_entry') THEN
    RAISE EXCEPTION 'no run to tell of' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT h.* INTO hook FROM app.webhook h WHERE h.id = webhook AND COALESCE(h.project_id, h.base_id) = place FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN 'webhook_unavailable';
  END IF;
  IF object_type = 'task' THEN
    IF NOT app.has_task_permission(object, 'project.view') THEN
      RETURN 'task_unavailable';
    END IF;
    through := (
      SELECT tp.project_id FROM app.task_project tp
       WHERE tp.task_id = object AND CASE
         WHEN tp.project_id = hook.project_id THEN tp.grants OR app.unattended_sees_task(hook.account_id, hook.token_id, object)
         ELSE tp.grants AND app.token_spans(hook.token_id, tp.project_id)
              AND app.account_has_place_permission(hook.account_id, tp.project_id, 'project.view') END
       ORDER BY tp.project_id = hook.project_id DESC NULLS LAST, tp.project_id LIMIT 1);
  ELSE
    IF NOT app.sees_base_entry(object) THEN
      RETURN 'entry_unavailable';
    END IF;
    through := (
      SELECT e.base_id FROM app.base_entry e
       WHERE e.id = object AND (e.base_id = hook.base_id OR app.token_spans(hook.token_id, e.base_id)
         AND app.account_has_place_permission(hook.account_id, e.base_id, 'project.view')));
  END IF;
  IF through IS NULL OR hook.paused_at IS NOT NULL OR NOT app.may_run_webhook(hook.account_id, place) THEN
    RETURN 'webhook_paused';
  END IF;
  INSERT INTO app.webhook_delivery (id, webhook_id, workspace_id, event, payload)
  VALUES (message, hook.id, hook.workspace_id, 'automation.triggered',
          CASE object_type
            WHEN 'base_entry' THEN
              app.base_webhook_payload(message, 'automation.triggered', w.happened_at, through,
                                       (SELECT e.table_id FROM app.base_entry e WHERE e.id = object), object, w.account_id,
                                       NULL, cause)
            ELSE
              app.webhook_payload(message, 'automation.triggered', w.happened_at, through, object, w.account_id, NULL,
                                  cause) END);
  PERFORM app.call_webhook(hook.id, now());
  RETURN NULL;
END;
$$;

-- ------------------------------------------------------------------------------------- buttons

CREATE OR REPLACE FUNCTION app.press_base_button(base uuid, t uuid, entry uuid, field uuid)
  RETURNS TABLE (outcome text, run uuid, status text)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  actor CONSTANT uuid := app.acting_account();
  rule  app.automation;
  found_run uuid;
  found_status text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.base_entry e WHERE e.id = entry AND e.table_id = t AND e.base_id = base)
     OR NOT app.sees_base_entry(entry)
     OR NOT EXISTS (SELECT 1 FROM app.base_field f WHERE f.id = field AND f.table_id = t AND f.type = 'button') THEN
    RETURN QUERY SELECT 'not_found', NULL::uuid, NULL::text;
    RETURN;
  END IF;
  IF app.has_place_permission(base, 'project.edit') IS NOT TRUE THEN
    RETURN QUERY SELECT 'forbidden', NULL::uuid, NULL::text;
    RETURN;
  END IF;
  IF app.base_refusal(base) IS NOT NULL THEN
    RETURN QUERY SELECT app.base_refusal(base), NULL::uuid, NULL::text;
    RETURN;
  END IF;
  SELECT r.* INTO rule FROM app.automation r
   WHERE r.table_id = t AND r.trigger_type = 'entry.button_pressed' AND r.trigger_field = field::text;
  -- Waits for a change of the rule, which drops what waits.
  SELECT r.* INTO rule FROM app.automation r WHERE r.id = rule.id FOR SHARE;
  -- One that cannot act is only refused here, app.tend_automations halts it: the answer undoes what this does.
  IF rule.id IS NULL OR rule.paused_at IS NOT NULL OR rule.trigger_type <> 'entry.button_pressed'
     OR rule.trigger_field <> field::text OR app.is_automation_at_rest(rule)
     OR app.automation_fault(rule) IS NOT NULL THEN
    RETURN QUERY SELECT 'unavailable', NULL::uuid, NULL::text;
    RETURN;
  END IF;
  -- One after the other for this rule and entry, also when pressed at the same time.
  PERFORM pg_advisory_xact_lock(hashtextextended('button:' || rule.id || ':' || entry, 0));
  SELECT w.id, w.status INTO found_run, found_status FROM app.automation_run w
   WHERE w.automation_id = rule.id AND w.object_id = entry AND w.pressers IS NOT NULL
     -- One that waits for its time has done what it was pressed for.
     AND (w.status = 'waiting' AND w.wakes_at IS NULL
          OR w.status <> 'canceled' AND w.created_at > clock_timestamp() - interval '5 seconds')
   ORDER BY w.seq DESC LIMIT 1;
  IF found_run IS NOT NULL THEN
    UPDATE app.automation_run w SET pressers = w.pressers || actor
     WHERE w.id = found_run AND actor <> ALL (w.pressers);
  ELSE
    INSERT INTO app.automation_run AS w (automation_id, workspace_id, object_type, object_id, occasion,
      happened_at, created_at, pressed_by, pressed_token_id, pressed_token_name, pressers)
    VALUES (rule.id, rule.workspace_id, 'base_entry', entry, 'event:' || gen_random_uuid(), clock_timestamp(),
      clock_timestamp(), actor, app.acting_token(),
      (SELECT a.name FROM app.api_token a WHERE a.id = app.acting_token()), ARRAY[actor])
    RETURNING w.id, w.status INTO found_run, found_status;
  END IF;
  RETURN QUERY SELECT 'pressed', found_run, found_status;
END;
$$;
CREATE OR REPLACE FUNCTION app.press_rule(of_rule uuid, entry uuid)
  RETURNS TABLE (outcome text, run uuid, status text)
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  actor CONSTANT uuid := app.acting_account();
  rule  app.automation;
  found_run uuid;
  found_status text;
BEGIN
  -- Waits for a change of the rule, which drops what waits.
  SELECT r.* INTO rule FROM app.automation r WHERE r.id = of_rule FOR SHARE;
  -- One that cannot act is only refused here, app.tend_automations halts it: the answer undoes what this does.
  IF rule.id IS NULL OR rule.paused_at IS NOT NULL OR rule.trigger_type <> 'entry.button_pressed'
     OR rule.table_id IS DISTINCT FROM (SELECT e.table_id FROM app.base_entry e WHERE e.id = entry)
     OR app.is_automation_at_rest(rule) OR app.automation_fault(rule) IS NOT NULL THEN
    RETURN QUERY SELECT 'unavailable', NULL::uuid, NULL::text;
    RETURN;
  END IF;
  -- One after the other for this rule and entry, with those of the base, also when pressed at the same time.
  PERFORM pg_advisory_xact_lock(hashtextextended('button:' || rule.id || ':' || entry, 0));
  SELECT w.id, w.status INTO found_run, found_status FROM app.automation_run w
   WHERE w.automation_id = rule.id AND w.object_id = entry AND w.pressers IS NOT NULL
     -- One that waits for its time has done what it was pressed for.
     AND (w.status = 'waiting' AND w.wakes_at IS NULL
          OR w.status <> 'canceled' AND w.created_at > clock_timestamp() - interval '5 seconds')
   ORDER BY w.seq DESC LIMIT 1;
  IF found_run IS NOT NULL THEN
    UPDATE app.automation_run w SET pressers = w.pressers || actor
     WHERE w.id = found_run AND actor <> ALL (w.pressers);
  ELSE
    INSERT INTO app.automation_run AS w (automation_id, workspace_id, object_type, object_id, occasion,
      happened_at, created_at, pressed_by, pressed_token_id, pressed_token_name, pressers)
    VALUES (rule.id, rule.workspace_id, 'base_entry', entry, 'event:' || gen_random_uuid(), clock_timestamp(),
      clock_timestamp(), actor, app.acting_token(),
      (SELECT a.name FROM app.api_token a WHERE a.id = app.acting_token()), ARRAY[actor])
    RETURNING w.id, w.status INTO found_run, found_status;
  END IF;
  RETURN QUERY SELECT 'pressed', found_run, found_status;
END;
$$;

-- ------------------------------------------------------------------------------------- the log and the end

-- As before, and for a workflow that is no rule: it has no action to name, only whether its steps are others.
CREATE OR REPLACE FUNCTION app.audit_unattended_state(its jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE WHEN its ? 'url' OR its ->> 'trigger_type' IS NOT NULL THEN
         jsonb_build_object('paused', its ->> 'paused_at' IS NOT NULL)
      || CASE WHEN its ? 'url' THEN jsonb_build_object('host', app.audit_host(its ->> 'url'), 'events', its -> 'events')
              ELSE jsonb_build_object('trigger', its -> 'trigger_type')
                   || CASE WHEN its #>> '{action,type}' IS NULL THEN '{}'
                           ELSE jsonb_build_object('action', its #> '{action,type}') END END
      || CASE WHEN its ->> 'base_id' IS NOT NULL
              THEN jsonb_build_object('allTables', its ->> 'table_ids' IS NULL) ELSE '{}' END END
$$;
CREATE OR REPLACE FUNCTION app.audit_unattended() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  its     CONSTANT jsonb := to_jsonb(COALESCE(NEW, OLD));
  place   CONSTANT uuid := COALESCE(its ->> 'place_id', its ->> 'project_id', its ->> 'base_id');
  account CONSTANT uuid := app.acting_account();
  token   CONSTANT uuid := app.acting_token();
  halted  boolean := false;
  before  jsonb;
  after   jsonb;
  silent  jsonb := '{}';
BEGIN
  IF TG_OP <> 'INSERT' THEN
    before := app.audit_unattended_state(to_jsonb(OLD));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    after := app.audit_unattended_state(to_jsonb(NEW));
  END IF;
  -- A workflow begins with its first publication and ends in the trash, for the log.
  IF before IS NOT NULL AND after IS NOT NULL THEN
    halted := OLD.paused_at IS NULL AND NEW.pause_reason <> 'manual';
    IF TG_TABLE_NAME = 'webhook' THEN
      silent := jsonb_build_object(
        'address', CASE WHEN before -> 'host' = after -> 'host' THEN app.audit_word(OLD.url, NEW.url) END,
        'secret', app.audit_word(OLD.secret, NEW.secret),
        'tables', CASE WHEN OLD.table_ids IS NOT NULL AND NEW.table_ids IS NOT NULL
                        AND NOT (OLD.table_ids @> NEW.table_ids AND OLD.table_ids <@ NEW.table_ids) THEN 'changed' END);
    ELSE
      silent := jsonb_build_object(
        'triggerDetails', CASE WHEN OLD.trigger_type = NEW.trigger_type THEN app.audit_word(
          jsonb_build_array(OLD.table_id, OLD.trigger_field, OLD.trigger_comparison, OLD.trigger_value)::text,
          jsonb_build_array(NEW.table_id, NEW.trigger_field, NEW.trigger_comparison, NEW.trigger_value)::text) END,
        'actionDetails', CASE WHEN before -> 'action' IS NOT DISTINCT FROM after -> 'action'
                              THEN app.audit_word(COALESCE(OLD.action, OLD.published)::text,
                                                  COALESCE(NEW.action, NEW.published)::text) END);
    END IF;
    silent := jsonb_strip_nulls(silent || jsonb_build_object(
      'account', app.audit_word(OLD.account_id::text, NEW.account_id::text), 'cause', CASE WHEN halted THEN NEW.pause_reason END));
    SELECT app.audit_part(before, after), app.audit_part(after, before) || silent INTO before, after;
  END IF;

  IF halted OR account IS NOT NULL AND before IS DISTINCT FROM after THEN
    IF halted THEN
      -- Also as a consequence of what somebody does it is Buketz.
      PERFORM set_config('buketz.acting_account', '', true), set_config('buketz.acting_token', '', true);
    END IF;
    PERFORM app.write_audit('settings', TG_TABLE_NAME, false, NULL,
      ARRAY[ROW((its ->> 'workspace_id')::uuid, ARRAY[place], (its ->> 'id')::uuid, NULL, app.audit_host(its ->> 'url'),
                NULL, NULL)::app.audit_object], before, after);
    IF halted THEN
      PERFORM set_config('buketz.acting_account', COALESCE(account::text, ''), true),
              set_config('buketz.acting_token', COALESCE(token::text, ''), true);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- As before, with the steps of runs.
CREATE OR REPLACE FUNCTION app.purge_workspace(ws uuid, most integer) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Each of them takes many small rows along.
  most_objects CONSTANT integer := greatest(most / 5, 1);
  target      app.deleted_workspace;
  batch       uuid[];
  inner_place app.place;
BEGIN
  PERFORM app.only_for_worker();
  -- Whoever takes it back holds it too. Every statement below sees what they did.
  PERFORM pg_advisory_xact_lock(hashtextextended('workspace-members:' || ws::text, 0));
  SELECT * INTO target FROM app.deleted_workspace d
   WHERE d.workspace_id = ws
     AND (d.purge_started_at IS NOT NULL OR app.workspace_deletion_until(d.deleted_at) <= now());
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF target.purge_started_at IS NULL THEN
    -- Long over, although the worker looks every hour: none ran, or this is a backup from before somebody took it back.
    -- So the owners hear of it again and have a whole week, see app.purge_area. app.account_event tells when it was.
    IF app.workspace_deletion_until(target.deleted_at) < now() - interval '6 hours' THEN
      UPDATE app.deleted_workspace d
         SET deleted_at = d.deleted_at + (now() + interval '7 days' - app.workspace_deletion_until(d.deleted_at))
       WHERE d.workspace_id = ws;
      DELETE FROM app.notification n WHERE n.workspace_id = ws AND n.event = 'workspace_deleted';
      PERFORM app.tell_workspace_owners(ws, 'workspace_deleted');
      RETURN false;
    END IF;
    UPDATE app.deleted_workspace d SET purge_started_at = now() WHERE d.workspace_id = ws;
    PERFORM app.purge_workspace_jobs(ws);
    -- For app.purge_workspace_tokens, when the places are gone.
    INSERT INTO app.purged (id, workspace_id) SELECT pl.id, ws FROM app.place pl WHERE pl.workspace_id = ws
      ON CONFLICT DO NOTHING;
    WITH gone AS (
      DELETE FROM app.public_base b WHERE b.workspace_id = ws RETURNING b.id, b.table_id
    ), noted AS (
      DELETE FROM app.public_base_change c USING gone WHERE c.table_id = gone.table_id
    )
    DELETE FROM app.public_base_ended e USING gone WHERE e.id = gone.id;
    RETURN true;
  END IF;

  IF target.emptied_at IS NOT NULL THEN
    -- Nothing hangs on these.
    IF app.purge_rows(ARRAY[
         ['audit_item', 'x.workspace_id = ANY ($1)'],
         ['audit_entry', 'x.workspace_id = ANY ($1)'],
         ['change', 'x.workspace_id = ANY ($1)'],
         ['search_word', 'x.workspace_id = ANY ($1)'],
         ['purged', 'x.workspace_id = ANY ($1)']], ARRAY[ws], most * 10) THEN
      RETURN true;
    END IF;
    DELETE FROM app.workspace w WHERE w.id = ws;
    INSERT INTO app.account_event (workspace_id, action) VALUES (ws, 'workspace_purged');
    RETURN false;
  END IF;

  -- Imports, so that none that still runs adds anything.
  batch := ARRAY(
    SELECT i.id FROM app.place pl JOIN app.base_import i ON i.base_id = pl.id WHERE pl.workspace_id = ws
    UNION ALL SELECT i.id FROM app.place pl JOIN app.page_import i ON i.place_id = pl.id WHERE pl.workspace_id = ws
    UNION ALL SELECT i.id FROM app.place pl JOIN app.task_import i ON i.project_id = pl.id WHERE pl.workspace_id = ws);
  IF cardinality(batch) > 0 THEN
    PERFORM app.purge_rows(ARRAY[
      ['base_import_link', 'x.import_id = ANY ($1)'],
      ['base_import_item', 'x.import_id = ANY ($1)'],
      ['page_import_item', 'x.import_id = ANY ($1)'],
      ['task_import_item', 'x.import_id = ANY ($1)'],
      ['base_import', 'x.id = ANY ($1)'],
      ['page_import', 'x.id = ANY ($1)'],
      ['task_import', 'x.id = ANY ($1)']], batch, most);
    RETURN true;
  END IF;

  batch := ARRAY(
    SELECT a.id FROM app.place pl JOIN app.automation a ON a.place_id = pl.id WHERE pl.workspace_id = ws
    UNION ALL SELECT w.id FROM app.place pl JOIN app.webhook w ON pl.id IN (w.project_id, w.base_id) WHERE pl.workspace_id = ws);
  IF cardinality(batch) > 0 THEN
    PERFORM app.purge_rows(ARRAY[
      ['automation_run_step', 'x.run_id IN (SELECT w.id FROM app.automation_run w WHERE w.automation_id = ANY ($1))'],
      ['automation_run', 'x.automation_id = ANY ($1)'],
      ['automation_version', 'x.automation_id = ANY ($1)'],
      ['webhook_delivery', 'x.webhook_id = ANY ($1)'],
      ['automation', 'x.id = ANY ($1)'],
      ['webhook', 'x.id = ANY ($1)']], batch, most);
    RETURN true;
  END IF;

  batch := ARRAY(SELECT l.id FROM app.base_history_line l WHERE l.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    PERFORM app.purge_rows(ARRAY[
      ['base_undo_entry', 'x.undo_id IN (SELECT u.id FROM app.base_undo u WHERE u.line_id = ANY ($1))'],
      ['base_history_part', 'x.line_id = ANY ($1)'],
      ['base_history_change', 'x.line_id = ANY ($1)'],
      ['base_history_line', 'x.id = ANY ($1)']], batch, most);
    RETURN true;
  END IF;

  batch := ARRAY(
    SELECT e.id FROM app.place pl
      JOIN app.base_table_with_trash t ON t.base_id = pl.id
      JOIN app.base_entry_with_trash e ON e.table_id = t.id
     WHERE pl.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    IF NOT app.purge_rows(ARRAY[
         ['base_entry_link_with_trash', 'x.entry_id = ANY ($1)'],
         ['base_entry_link_with_trash', 'x.target_entry_id = ANY ($1)'],
         ['base_comment', 'x.entry_id = ANY ($1)']], batch, most) THEN
      DELETE FROM app.base_entry_with_trash e WHERE e.id = ANY (batch);
      DELETE FROM app.search_waiting_entry s WHERE s.entry_id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  batch := ARRAY(SELECT t.id FROM app.task t WHERE t.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    IF NOT app.purge_rows(ARRAY[
         ['task_history', 'x.task_id = ANY ($1)'],
         ['task_version_actor', 'x.task_id = ANY ($1)'],
         ['task_version', 'x.task_id = ANY ($1)'],
         ['task_description_change', 'x.task_id = ANY ($1)'],
         ['task_comment', 'x.task_id = ANY ($1)']], batch, most) THEN
      DELETE FROM app.task t WHERE t.id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  IF EXISTS (SELECT 1 FROM app.page p WHERE p.workspace_id = ws) THEN
    PERFORM app.lock_page_tree(ws);
    -- Those without a page below, so that every call finds some.
    batch := ARRAY(
      SELECT p.id FROM app.page p
       WHERE p.workspace_id = ws AND NOT EXISTS (SELECT 1 FROM app.page c WHERE c.parent_id = p.id) LIMIT most_objects);
    IF NOT app.purge_rows(ARRAY[
         ['page_change', 'x.page_id = ANY ($1)'],
         ['page_version_actor', 'x.page_id = ANY ($1)'],
         -- The page needs the one that has its title.
         ['page_version', 'x.page_id = ANY ($1) AND x.number <> (SELECT p.title_version FROM app.page p WHERE p.id = x.page_id)']],
         batch, most) THEN
      DELETE FROM app.page p WHERE p.id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  batch := ARRAY(SELECT b.id FROM app.board b WHERE b.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    IF NOT app.purge_rows(ARRAY[
         ['board_change', 'x.board_id = ANY ($1)'],
         ['board_version_actor', 'x.board_id = ANY ($1)'],
         ['board_version', 'x.board_id = ANY ($1)']], batch, most) THEN
      DELETE FROM app.board b WHERE b.id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  batch := ARRAY(SELECT f.id FROM app.file f WHERE f.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    IF NOT app.purge_rows(ARRAY[
         ['file_version', 'x.file_id = ANY ($1) AND x.number <> (SELECT f.version FROM app.file f WHERE f.id = x.file_id)']],
         batch, most) THEN
      DELETE FROM app.file f WHERE f.id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  batch := ARRAY(SELECT t.id FROM app.template t WHERE t.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    IF NOT app.purge_rows(ARRAY[['template_part', 'x.template_id = ANY ($1)']], batch, most) THEN
      DELETE FROM app.template t WHERE t.id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  batch := ARRAY(SELECT c.id FROM app.chat_channel c WHERE c.workspace_id = ws LIMIT most_objects);
  IF cardinality(batch) > 0 THEN
    IF NOT app.purge_rows(ARRAY[
         ['chat_message', 'x.channel_id = ANY ($1)'],
         ['chat_channel_member', 'x.channel_id = ANY ($1)']], batch, most) THEN
      DELETE FROM app.chat_channel c WHERE c.id = ANY (batch);
    END IF;
    RETURN true;
  END IF;

  -- What is in a personal area before the area.
  SELECT pl.* INTO inner_place FROM app.place pl WHERE pl.workspace_id = ws ORDER BY pl.kind = 'personal', pl.id LIMIT 1;
  IF FOUND THEN
    IF NOT app.purge_rows(ARRAY[
         ['base_app_version', 'x.app_id IN (SELECT a.id FROM app.base_app a WHERE a.base_id = ANY ($1))'],
         ['base_import_origin', 'x.base_id = ANY ($1)'],
         ['page_import_origin', 'x.place_id = ANY ($1)']], ARRAY[inner_place.id], most) THEN
      EXECUTE format('DELETE FROM app.%I x WHERE x.id = $1', inner_place.kind) USING inner_place.id;
    END IF;
    RETURN true;
  END IF;

  IF app.purge_rows(ARRAY[
       ['file_upload', 'x.workspace_id = ANY ($1)'],
       ['link_preview', 'x.workspace_id = ANY ($1)'],
       ['search_entry', 'x.workspace_id = ANY ($1)'],
       ['search_trash_entry', 'x.workspace_id = ANY ($1)'],
       ['notification', 'x.workspace_id = ANY ($1)'],
       ['inspection_event', 'x.workspace_id = ANY ($1)'],
       ['inspection', 'x.workspace_id = ANY ($1)'],
       ['invitation', 'x.workspace_id = ANY ($1)'],
       ['file_finding', 'x.workspace_id = ANY ($1)']], ARRAY[ws], most)
     OR app.purge_rows(ARRAY[['workspace_member', 'x.workspace_id = ANY ($1)']], ARRAY[ws], most_objects) THEN
    RETURN true;
  END IF;

  PERFORM app.purge_workspace_tokens(ws);
  -- Again, for what arose meanwhile.
  PERFORM app.purge_workspace_jobs(ws);
  -- Where app.remove_unused_words is. It starts over.
  UPDATE app.search_word_round r SET workspace_id = DEFAULT, word = DEFAULT WHERE r.workspace_id = ws;
  UPDATE app.deleted_workspace d SET emptied_at = now() WHERE d.workspace_id = ws;
  RETURN true;
END;
$$;
