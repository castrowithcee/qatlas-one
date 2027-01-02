-- Two more triggers for workflows of a base: an entry is changed, whatever its field, and a form is filled in. Neither is
-- one of a rule. And a field with links or files can be waited for as well: until it gets one of them or has none left.

ALTER TABLE app.automation
  DROP CONSTRAINT automation_trigger_type_check,
  ADD CONSTRAINT automation_trigger_type_check CHECK (trigger_type IN (
    'task.created', 'task.status_changed', 'task.field_changed', 'task.planned_reached', 'task.deadline_reached',
    'entry.created', 'entry.changed', 'entry.field_changed', 'entry.choice_changed', 'entry.date_reached',
    'entry.button_pressed', 'entry.form_submitted'));

-- As ruleOfWorkflow in src/lib/automations/as-workflow.ts.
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
     -- Whatever else sets a workflow off is none of a rule.
     AND workflow #>> '{steps,0,type}' IN (
       'task.created', 'task.status_changed', 'task.field_changed', 'task.planned_reached', 'task.deadline_reached',
       'entry.created', 'entry.field_changed', 'entry.choice_changed', 'entry.date_reached', 'entry.button_pressed')
$$;

-- Whoever writes the entry of a form says so for its transaction: app.add_form_entry, and sendBasePageForm in
-- src/lib/apps/page-forms.ts.
CREATE FUNCTION app.is_form_sent() RETURNS boolean
  LANGUAGE sql STABLE
AS $$ SELECT COALESCE(current_setting('app.is_form_sent', true), '') = 'on' $$;

-- As before, and the entry counts as that of a form.
CREATE OR REPLACE FUNCTION app.add_form_entry(f app.app_form, account uuid, new_entry uuid, new_values jsonb, new_links jsonb)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  wrong     text;
  converted uuid[];
  made      jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM jsonb_each(new_values) v
      LEFT JOIN app.base_field b ON b.table_id = f.table_id AND b.id::text = v.key
     WHERE (f.asked ? v.key AND (b.type <> 'person' OR v.value IN ('null', to_jsonb(account)))
            OR v.value = b.default_value
            OR jsonb_path_exists(f.presets, '$[*] ? (@.fieldId == $id)', jsonb_build_object('id', v.key))) IS NOT TRUE) THEN
    RAISE EXCEPTION 'not a value that the form writes' USING ERRCODE = 'insufficient_privilege';
  END IF;
  wrong := (
    SELECT l.key FROM jsonb_each(new_links) l
     CROSS JOIN LATERAL (SELECT ARRAY(SELECT w.id::uuid FROM jsonb_array_elements_text(l.value) w (id)) AS ids) g
     WHERE cardinality(g.ids) > (SELECT count(*) FROM app.form_choices(f, l.key, NULL, g.ids, NULL)) LIMIT 1);
  IF wrong IS NOT NULL THEN
    RETURN jsonb_build_object('refused', 'link', 'field', wrong);
  END IF;
  PERFORM set_config('app.is_form_sent', 'on', true);
  made := (SELECT jsonb_agg(jsonb_build_object('id', c.entry_id, 'version', c.current_version))
             FROM app.create_entries(f.table_id, jsonb_build_array(jsonb_build_object(
                    'id', new_entry, 'values', new_values, 'links', new_links)), f.reach) c);
  PERFORM set_config('app.is_form_sent', '', true);
  converted := ARRAY(SELECT b.id FROM app.base_field b
                      WHERE b.table_id = f.table_id AND new_values ? b.id::text AND b.conversion_id IS NOT NULL);
  IF cardinality(converted) > 0 THEN
    PERFORM app.mark_entries_converted(f.table_id, jsonb_build_array(
      jsonb_build_object('id', new_entry, 'fields', converted)));
  END IF;
  RETURN (
    SELECT jsonb_build_object('workspaceId', b.workspace_id, 'baseId', b.id, 'changes', made, 'sources', (
             SELECT jsonb_agg(x.sources) FROM app.formula_sources_of_entries(
               ARRAY(SELECT (m.one ->> 'id')::uuid FROM jsonb_array_elements(made) m (one)), true, f.reach) x (sources)))
      FROM app.base b WHERE b.id = (f.reach).base_id);
END;
$$;

-- Whether the entry has something in this field with links or files, as far as its base tells. False for other fields.
CREATE FUNCTION app.is_listed_at(entry uuid, field uuid) RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM app.base_entry_file r JOIN app.file f ON f.id = r.file_id AND f.deleted_at IS NULL
                  WHERE r.entry_id = entry AND r.field_id = field)
      OR EXISTS (SELECT 1 FROM app.base_entry_link l
                  WHERE l.entry_id = entry AND l.field_id = field
                    AND NOT app.is_private_elsewhere(l.target_base_id, l.base_id))
      OR EXISTS (SELECT 1 FROM app.base_link_with_trash k
                   JOIN app.base_entry_link l ON l.field_id = k.field_id AND l.target_entry_id = entry
                  WHERE k.target_field_id = field AND NOT app.is_private_elsewhere(l.base_id, l.target_base_id))
$$;
REVOKE EXECUTE ON FUNCTION app.is_listed_at(uuid, uuid) FROM PUBLIC;

-- As before, and a workflow that waits for a form hears only of those.
CREATE OR REPLACE FUNCTION app.is_base_watched(t uuid, quiet text) RETURNS boolean
  LANGUAGE sql VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM app.automation r
                  WHERE r.table_id IS NOT NULL AND (t IS NULL OR r.table_id = t) AND r.paused_at IS NULL
                    AND (r.trigger_type = 'entry.date_reached'
                      OR quiet IS NULL AND CASE r.trigger_type WHEN 'entry.button_pressed' THEN false
                                                         WHEN 'entry.form_submitted' THEN app.is_form_sent()
                                                         ELSE true END))
      OR quiet IS DISTINCT FROM 'import' AND app.somebody_acts() AND app.has_entry_webhook(t)
$$;

-- As before, with the new triggers, and at most one run for a workflow, an entry and a transaction.
CREATE OR REPLACE FUNCTION app.follow_base_changes(changes app.base_change[]) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  told uuid[];
  -- One occasion for the whole transaction: values, links, files and results change in statements of their own.
  event CONSTANT text := 'event:' || md5(pg_current_xact_id() || ' ' || now())::uuid;
BEGIN
  IF app.is_base_history_kept() THEN
    PERFORM app.keep_base_history(changes);
  END IF;
  changes := ARRAY(SELECT c::app.base_change FROM unnest(changes) c WHERE c.quiet IS DISTINCT FROM 'history');
  IF NOT EXISTS (SELECT 1 FROM (SELECT DISTINCT c.table_id FROM unnest(changes) c OFFSET 0) d
                  WHERE app.is_base_watched(d.table_id, app.quiet_change())) THEN
    RETURN;
  END IF;

  WITH rule AS MATERIALIZED (
    SELECT r.* FROM app.automation r
     WHERE r.table_id IN (SELECT c.table_id FROM unnest(changes) c) AND r.paused_at IS NULL
       AND NOT app.is_automation_at_rest(r)
  )
  INSERT INTO app.automation_run (automation_id, workspace_id, object_type, object_id, occasion, happened_at)
  SELECT r.id, r.workspace_id, 'base_entry', c.entry_id, event, c.happened_at
    FROM unnest(changes) WITH ORDINALITY c JOIN rule r ON r.table_id = c.table_id
   WHERE c.quiet IS NULL
     AND CASE WHEN r.trigger_type = 'entry.created' THEN c.kind = 'created'
              WHEN r.trigger_type = 'entry.form_submitted' THEN c.kind = 'created' AND app.is_form_sent()
              -- A formula follows from a field that is there as well, or its result comes later than the change.
              WHEN r.trigger_type = 'entry.changed' THEN
                c.kind = 'changed' AND NOT c.is_new AND (c.before || c.after) - (
                  SELECT COALESCE(array_agg(f.id::text), '{}') FROM app.base_field_with_trash f
                   WHERE f.table_id IN (SELECT x.table_id FROM unnest(changes) x) AND f.type = 'formula') <> '{}'
              WHEN r.trigger_type IN ('entry.field_changed', 'entry.choice_changed') THEN
                c.kind = 'changed' AND NOT c.is_new AND (c.before ? r.trigger_field OR c.after ? r.trigger_field)
                AND app.is_base_automation_value(r.trigger_comparison, r.trigger_value,
                                                 c.before -> r.trigger_field, c.after -> r.trigger_field)
                -- Of links and files the change only tells which ones came or went.
                AND (r.trigger_value IS DISTINCT FROM 'null' OR NOT app.is_listed_at(c.entry_id, r.trigger_field::uuid))
              ELSE false END
   ORDER BY c.ordinality, r.id
  ON CONFLICT (automation_id, object_id, occasion) DO NOTHING;

  -- Emptied only on the way to something else.
  DELETE FROM app.automation_run w
   USING unnest(changes) c JOIN app.automation r ON r.table_id = c.table_id AND r.trigger_value = 'null'
   WHERE c.kind = 'changed' AND c.quiet IS NULL AND COALESCE(c.after -> r.trigger_field, 'null') NOT IN ('null', '[]')
     AND w.automation_id = r.id AND w.object_id = c.entry_id AND w.occasion = event;

  -- Days that are over when an import brings them count as done, or they would be due with the next minute. One
  -- that a rule sets counts as done even before it comes: rules set off no rules.
  INSERT INTO app.automation_run
    (automation_id, workspace_id, object_type, object_id, occasion, happened_at, status, reason, finished_at)
  SELECT r.id, r.workspace_id, 'base_entry', c.entry_id, 'day:' || d.day, d.reached, 'canceled', c.quiet, now()
    FROM unnest(changes) c
    JOIN app.automation r ON r.table_id = c.table_id AND r.paused_at IS NULL AND r.trigger_type = 'entry.date_reached'
    JOIN app.base b ON b.id = r.place_id
   CROSS JOIN LATERAL (
     SELECT v.day, v.day::date::timestamp AT TIME ZONE app.zone_or_default(b.time_zone) AS reached
       FROM (SELECT c.after ->> r.trigger_field AS day) v WHERE v.day ~ '^\d{4}-\d{2}-\d{2}$') d
   WHERE c.quiet IS NOT NULL AND d.reached > now() - interval '3 days'
     AND (c.quiet = 'automation' OR d.reached > r.active_since AND d.reached <= now())
  ON CONFLICT (automation_id, object_id, occasion) DO NOTHING;

  DELETE FROM app.automation_run w
   USING unnest(changes) c JOIN app.automation r ON r.table_id = c.table_id
   WHERE c.kind = 'withdrawn' AND w.automation_id = r.id AND w.object_id = c.entry_id;

  IF NOT app.somebody_acts() OR current_setting('buketz.webhooks', true) = 'off' THEN
    RETURN;
  END IF;
  told := ARRAY(SELECT d.table_id FROM (SELECT DISTINCT c.table_id FROM unnest(changes) c OFFSET 0) d
                 WHERE app.has_entry_webhook(d.table_id));
  IF cardinality(told) > 0 THEN
    INSERT INTO app.base_webhook_change (change, is_first)
    SELECT c.one, c.n = 1 AND COALESCE(current_setting('buketz.entry_events', true), '') = ''
      FROM (SELECT x::app.base_change AS one, row_number() OVER () AS n
              FROM unnest(changes) x WHERE x.table_id = ANY (told)) c
     ORDER BY c.n;
    PERFORM set_config('buketz.entry_events', 'collected', true);
  END IF;
END;
$$;
