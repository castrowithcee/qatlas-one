-- More of what happens to tasks sets off workflows of a project: a task comes into it or into one of its sections,
-- somebody writes a comment, or any field changes. And a step may set the dates of a task.

ALTER TABLE app.automation
  ALTER COLUMN watches SET EXPRESSION AS (
    CASE WHEN deleted_at IS NULL THEN CASE published #>> '{steps,0,type}'
      WHEN 'task.created' THEN 'created'
      WHEN 'task.added' THEN 'projects'
      WHEN 'task.section_entered' THEN 'section'
      WHEN 'task.status_changed' THEN 'status'
      WHEN 'task.field_changed' THEN published #>> '{steps,0,settings,field}'
      -- Any field.
      WHEN 'task.changed' THEN '*'
      -- No entry in the history, see app.raise_comment_automations.
      WHEN 'task.commented' THEN 'comment' END END),
  DROP CONSTRAINT automation_trigger_type_check,
  ADD CONSTRAINT automation_trigger_type_check CHECK (trigger_type IN (
    'task.created', 'task.added', 'task.section_entered', 'task.status_changed', 'task.field_changed', 'task.changed',
    'task.commented', 'task.planned_reached', 'task.deadline_reached',
    'entry.created', 'entry.changed', 'entry.field_changed', 'entry.choice_changed', 'entry.date_reached',
    'entry.button_pressed', 'entry.form_submitted'));

-- ------------------------------------------------------------------------------------- dates that a workflow set

-- Reaching a date that a workflow set sets off no other one. So each of them is noted here for as long as the task has it,
-- with the change of the task itself and not with its history, which something may write only later.
CREATE TABLE app.task_automated_date (
  task_id uuid NOT NULL REFERENCES app.task (id) ON DELETE CASCADE,
  field   text NOT NULL CHECK (field IN ('planned', 'deadline')),
  PRIMARY KEY (task_id, field)
);
REVOKE ALL ON app.task_automated_date FROM buketz_app;
ALTER TABLE app.task_automated_date ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION app.note_automated_dates() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- OLD is empty for a new task.
  changed CONSTANT text[] := array_remove(ARRAY[
    CASE WHEN (OLD.planned_date, OLD.planned_at, OLD.planned_time_zone)
              IS DISTINCT FROM (NEW.planned_date, NEW.planned_at, NEW.planned_time_zone) THEN 'planned' END,
    CASE WHEN (OLD.deadline_date, OLD.deadline_at, OLD.deadline_time_zone)
              IS DISTINCT FROM (NEW.deadline_date, NEW.deadline_at, NEW.deadline_time_zone) THEN 'deadline' END], NULL);
BEGIN
  DELETE FROM app.task_automated_date d WHERE d.task_id = NEW.id AND d.field = ANY (changed);
  IF COALESCE(current_setting('buketz.automation', true), '') <> '' THEN
    INSERT INTO app.task_automated_date (task_id, field)
    SELECT NEW.id, c.field FROM unnest(changed) c (field)
     WHERE CASE c.field WHEN 'planned' THEN num_nonnulls(NEW.planned_date, NEW.planned_at)
                        ELSE num_nonnulls(NEW.deadline_date, NEW.deadline_at) END > 0;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER task_automated_dates_added AFTER INSERT ON app.task
  FOR EACH ROW WHEN (num_nonnulls(NEW.planned_date, NEW.planned_at, NEW.deadline_date, NEW.deadline_at) > 0
                     AND COALESCE(current_setting('buketz.automation', true), '') <> '')
  EXECUTE FUNCTION app.note_automated_dates();
CREATE TRIGGER task_automated_dates_changed AFTER UPDATE ON app.task
  FOR EACH ROW WHEN ((OLD.planned_date, OLD.planned_at, OLD.planned_time_zone,
                      OLD.deadline_date, OLD.deadline_at, OLD.deadline_time_zone)
    IS DISTINCT FROM (NEW.planned_date, NEW.planned_at, NEW.planned_time_zone,
                      NEW.deadline_date, NEW.deadline_at, NEW.deadline_time_zone))
  EXECUTE FUNCTION app.note_automated_dates();

-- Somebody set these dates to what they are already, which changes nothing but whose they are.
CREATE FUNCTION app.confirm_task_dates(of_task uuid, fields text[]) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM app.task_automated_date d
   WHERE d.task_id = of_task AND d.field = ANY (fields) AND COALESCE(current_setting('buketz.automation', true), '') = ''
     AND app.has_task_permission(of_task, 'project.edit')
$$;

-- As before, without the dates that a workflow set.
CREATE OR REPLACE FUNCTION app.due_automations(moment timestamptz, tasks uuid[])
  RETURNS TABLE (automation_id uuid, workspace_id uuid, task_id uuid, occasion text, reached timestamptz)
  LANGUAGE sql STABLE AS $$
  WITH rule AS MATERIALIZED (
    SELECT r.id, r.workspace_id, r.place_id, r.account_id, r.token_id, r.trigger_type,
           GREATEST(r.active_since, moment - interval '3 days') AS since, app.zone_or_default(z.time_zone) AS zone
      FROM app.automation r LEFT JOIN app.account_time_zone z ON z.account_id = r.account_id
     WHERE r.paused_at IS NULL AND r.trigger_type IN ('task.planned_reached', 'task.deadline_reached')
       AND NOT app.is_automation_at_rest(r.place_id)
  ), candidate AS (
    -- The bounds only narrow by the indexes. They are wider than any time zone needs.
    SELECT 'task.planned_reached' AS kind, t.id, t.status_id, t.planned_date AS day, t.planned_at AS at
      FROM app.task t
     WHERE t.planned_date BETWEEN (moment AT TIME ZONE 'UTC')::date - 5 AND (moment AT TIME ZONE 'UTC')::date + 2
       AND t.deleted_at IS NULL AND (tasks IS NULL OR t.id = ANY (tasks))
    UNION ALL
    SELECT 'task.planned_reached', t.id, t.status_id, t.planned_date, t.planned_at
      FROM app.task t
     WHERE t.planned_at BETWEEN moment - interval '3 days' AND moment
       AND t.deleted_at IS NULL AND (tasks IS NULL OR t.id = ANY (tasks))
    UNION ALL
    SELECT 'task.deadline_reached', t.id, t.status_id, t.deadline_date, t.deadline_at
      FROM app.task t
     WHERE t.deadline_date BETWEEN (moment AT TIME ZONE 'UTC')::date - 5 AND (moment AT TIME ZONE 'UTC')::date + 2
       AND t.deleted_at IS NULL AND (tasks IS NULL OR t.id = ANY (tasks))
    UNION ALL
    SELECT 'task.deadline_reached', t.id, t.status_id, t.deadline_date, t.deadline_at
      FROM app.task t
     WHERE t.deadline_at BETWEEN moment - interval '3 days' AND moment
       AND t.deleted_at IS NULL AND (tasks IS NULL OR t.id = ANY (tasks))
  ), due AS (
    SELECT r.*, c.id AS task, tp.grants, COALESCE(c.day, (c.at AT TIME ZONE r.zone)::date) AS due_day,
           COALESCE(c.at, c.day::timestamp AT TIME ZONE r.zone) AS reached
      FROM candidate c
      JOIN app.task_status s ON s.id = c.status_id AND s.category = 'open'
      JOIN app.task_project tp ON tp.task_id = c.id
      JOIN rule r ON r.place_id = tp.project_id AND r.trigger_type = c.kind
  )
  SELECT d.id, d.workspace_id, d.task, 'day:' || to_char(d.due_day, 'YYYY-MM-DD'), d.reached
    FROM due d
   WHERE d.reached > d.since AND d.reached <= moment
     -- A date that is moved back is nothing new, nor is one that is another day in another time zone.
     AND NOT EXISTS (
       SELECT 1 FROM app.automation_run x
        WHERE x.automation_id = d.id AND x.object_id = d.task AND x.occasion LIKE 'day:%'
          AND (x.occasion COLLATE "C" >= 'day:' || to_char(d.due_day, 'YYYY-MM-DD') OR x.happened_at = d.reached))
     AND NOT EXISTS (
       SELECT 1 FROM app.task_automated_date x
        WHERE x.task_id = d.task AND d.trigger_type = 'task.' || x.field || '_reached')
     AND (d.grants OR app.unattended_sees_task(d.account_id, d.token_id, d.task))
$$;

-- ------------------------------------------------------------------------------------- what happens to tasks

-- As before, and for a task that comes into a project or a section, and for a change of any field.
CREATE OR REPLACE FUNCTION app.raise_automations() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  silent CONSTANT text := CASE WHEN current_setting('buketz.webhooks', true) = 'off' THEN 'import'
                               WHEN current_setting('buketz.automation', true) <> '' THEN 'automation' END;
  -- The same for all statements of this transaction. With the time, as a restored database counts from anew.
  together CONSTANT uuid := md5(pg_current_xact_id()::text || now()::text)::uuid;
  dated  uuid[];
BEGIN
  IF silent IS NOT NULL THEN
    -- Dates that are over when an import brings them, or a workflow opens their task again or adds it to a project, count
    -- as done, or they would be due with the next minute.
    dated := ARRAY(
      SELECT DISTINCT a.task_id FROM added a
       WHERE a.field IN ('created', 'planned', 'deadline')
          OR (a.field = 'projects' AND a.new_value IS NOT NULL)
          OR (a.field = 'status' AND EXISTS (
            SELECT 1 FROM app.task_status s WHERE s.id = (a.old_value #>> '{}')::uuid AND s.category <> 'open')));
    IF EXISTS (SELECT 1 FROM app.task_project tp
                 JOIN app.automation r ON r.place_id = tp.project_id AND r.paused_at IS NULL
                  AND r.trigger_type IN ('task.planned_reached', 'task.deadline_reached')
                WHERE tp.task_id = ANY (dated)) THEN
      INSERT INTO app.automation_run
        (automation_id, workspace_id, object_type, object_id, occasion, happened_at, status, reason, finished_at)
      SELECT d.automation_id, d.workspace_id, 'task', d.task_id, d.occasion, d.reached, 'canceled', silent, now()
        FROM app.due_automations(now(), dated) d
      ON CONFLICT (automation_id, object_id, occasion) DO NOTHING;
    END IF;
  ELSE
    INSERT INTO app.automation_run (automation_id, workspace_id, object_type, object_id, occasion, happened_at)
    SELECT r.id, r.workspace_id, 'task', a.task_id, 'event:' || CASE r.watches WHEN '*' THEN together ELSE a.id END,
           a.created_at
      FROM added a
      JOIN app.task_project tp ON tp.task_id = a.task_id
      JOIN app.automation r ON r.place_id = tp.project_id AND r.watches IN (a.field, '*') AND r.paused_at IS NULL
      JOIN app.task t ON t.id = a.task_id AND t.deleted_at IS NULL
     WHERE (a.field = 'created' OR a.old_value IS DISTINCT FROM a.new_value)
       AND (a.project_id IS NULL OR a.project_id = r.place_id)
       AND CASE
         -- TRIGGER_FIELDS of src/lib/automations/rules.ts with the status, and the fields that the project has.
         WHEN r.watches = '*' THEN
           a.field IN ('status', 'title', 'type', 'priority', 'milestone', 'labels', 'assignee', 'agent', 'planned',
                       'deadline')
           OR a.field LIKE 'customFields.%' AND EXISTS (
             SELECT 1 FROM app.project_field b
              WHERE b.project_id = r.place_id AND b.target = 'task' AND NOT b.trashed
                AND b.definition_id = substr(a.field, 14)::uuid)
         -- A project that a personal area hands over to the team is told like this as well, and had the task before.
         WHEN a.field = 'projects' THEN a.new_value #>> '{}' = r.place_id::text AND tp.created_at = a.created_at
         WHEN a.field = 'section' THEN
           a.new_value ->> 'project' = r.place_id::text AND a.new_value ->> 'section' IS NOT NULL
           AND a.new_value ->> 'section' = COALESCE(r.published #>> '{steps,0,settings,sectionId}', a.new_value ->> 'section')
         ELSE app.is_automation_value(r.trigger_value, a.old_value,
                                      app.as_listed_with(a.field, r.trigger_value, a.new_value)) END
       AND NOT app.is_automation_at_rest(r.place_id)
       -- A project in a personal area shows tasks to which it gives no right.
       AND (tp.grants OR app.unattended_sees_task(r.account_id, r.token_id, a.task_id))
     ORDER BY a.seq, r.id
    ON CONFLICT (automation_id, object_id, occasion) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

-- The same for comments, which have no entry in the history. The occasion names the comment, never what it says.
CREATE FUNCTION app.raise_comment_automations() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('buketz.webhooks', true) = 'off' OR current_setting('buketz.automation', true) <> '' THEN
    RETURN NULL;
  END IF;
  INSERT INTO app.automation_run (automation_id, workspace_id, object_type, object_id, occasion, happened_at)
  SELECT r.id, r.workspace_id, 'task', a.task_id, 'event:' || a.id, a.created_at
    FROM added a
    JOIN app.task_project tp ON tp.task_id = a.task_id
    JOIN app.automation r ON r.place_id = tp.project_id AND r.watches = 'comment' AND r.paused_at IS NULL
    JOIN app.task t ON t.id = a.task_id AND t.deleted_at IS NULL
   WHERE NOT app.is_automation_at_rest(r.place_id)
     AND (tp.grants OR app.unattended_sees_task(r.account_id, r.token_id, a.task_id))
   ORDER BY a.created_at, a.id, r.id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER task_comment_automations AFTER INSERT ON app.task_comment
  REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION app.raise_comment_automations();

REVOKE EXECUTE ON FUNCTION app.note_automated_dates(), app.raise_comment_automations() FROM PUBLIC;

-- ------------------------------------------------------------------------------------- what is a rule

-- As before, and NULL for a trigger that no rule has and for a field that none sets, as ruleOfWorkflow in
-- src/lib/automations/as-workflow.ts.
CREATE OR REPLACE FUNCTION app.rule_action(workflow jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
           WHEN s.type = s.kind || '.set_field' AND s.its ->> s.kind = s.about
                AND jsonb_typeof(s.its -> 'value') <> 'object'
                AND NOT (s.kind = 'task' AND s.its ->> 'field' IN ('planned', 'deadline')) THEN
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
     AND workflow #>> '{steps,0,type}' IN (
       'task.created', 'task.status_changed', 'task.field_changed', 'task.planned_reached', 'task.deadline_reached',
       'entry.created', 'entry.field_changed', 'entry.choice_changed', 'entry.date_reached', 'entry.button_pressed')
$$;
