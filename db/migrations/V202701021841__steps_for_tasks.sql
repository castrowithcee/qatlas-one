-- What the steps for tasks need: how far a token reaches that somebody published a workflow with, and a pause for one that
-- waits for a section which is gone.

-- While a workflow runs nobody acts with its token, app.begin_automation_step only names it. The places that it covers
-- count then as well, but not what it may do there. Each step that writes asks for that here, as far as the token goes for
-- all projects alike.
CREATE FUNCTION app.may_at_projects(perm text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT x.token IS NULL OR EXISTS (
    SELECT 1 FROM app.api_token t
     WHERE t.id = x.token
       AND (app.token_level(t, 'project') = 'manage' OR app.token_level(t, 'project') IN (SELECT app.levels_allowing(perm))))
    FROM (SELECT COALESCE(app.acting_token(), NULLIF(current_setting('app.acting_scope', true), '')::uuid)) x (token)
$$;

-- As before, and where sharing is left to those who manage the project, the token of a workflow has to manage as well.
CREATE OR REPLACE FUNCTION app.may_share_tasks_of(p uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.has_project_permission(p, 'project.edit')
     AND (app.has_project_permission(p, 'project.manage') AND app.may_at_projects('project.manage')
       OR EXISTS (SELECT 1 FROM app.project x WHERE x.id = p AND x.sharing = 'editors'))
$$;

ALTER TABLE app.automation
  DROP CONSTRAINT automation_pause_reason_check,
  ADD CONSTRAINT automation_pause_reason_check CHECK (pause_reason IN (
    'manual', 'access_lost', 'base_restricted', 'field_unavailable', 'project_unavailable', 'webhook_unavailable',
    'section_unavailable'));

-- As before, and for the section that the trigger names.
CREATE OR REPLACE FUNCTION app.automation_fault(rule app.automation) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  fault text;
BEGIN
  IF rule.table_id IS NULL THEN
    fault := app.automation_fault(rule.account_id, rule.place_id, rule.trigger_field, rule.action);
    IF fault IS NULL AND rule.trigger_type = 'task.section_entered'
       AND rule.published #>> '{steps,0,settings,sectionId}' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.project_section s
                        WHERE s.project_id = rule.place_id
                          AND s.id = (rule.published #>> '{steps,0,settings,sectionId}')::uuid) THEN
      RETURN 'section_unavailable';
    END IF;
    RETURN fault;
  END IF;
  -- The account and what the action leads to.
  fault := app.automation_fault(rule.account_id, rule.place_id, NULL, rule.action);
  IF fault IS NOT NULL THEN
    RETURN fault;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM (VALUES
        (rule.trigger_field, CASE
           WHEN rule.trigger_type = 'entry.button_pressed' THEN ARRAY['button']
           WHEN rule.trigger_type = 'entry.choice_changed' THEN ARRAY['single_select', 'multi_select']
           WHEN rule.trigger_type = 'entry.date_reached' THEN ARRAY['date', 'formula date']
           WHEN rule.trigger_comparison <> 'eq' THEN ARRAY['number', 'date', 'formula number', 'formula date'] END),
        (CASE rule.action ->> 'type' WHEN 'set_field' THEN rule.action ->> 'fieldId' END,
           ARRAY['text', 'long_text', 'url', 'email', 'number', 'date', 'checkbox', 'single_select', 'multi_select',
                 'person']),
        (CASE rule.action ->> 'type' WHEN 'notify' THEN rule.action ->> 'fieldId' END, ARRAY['person'])) n (id, types)
     CROSS JOIN LATERAL (SELECT app.automation_field_type(rule.table_id, n.id::uuid) AS type) f
     WHERE n.id IS NOT NULL AND (f.type IS NULL OR f.type <> ALL (n.types))) THEN
    RETURN 'field_unavailable';
  END IF;
  IF rule.action ->> 'type' = 'set_field' AND app.base_refusal(rule.place_id, rule.account_id) = 'restricted' THEN
    RETURN 'base_restricted';
  END IF;
  RETURN NULL;
END;
$$;

-- As before, and a new task that is given more than a title is no action of a rule, as ruleOfWorkflow in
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
                AND s.its - '{projectId,title}'::text[] = '{}'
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
