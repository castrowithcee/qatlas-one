-- As before, but whoever has no parent is not asked for rights first. A list asks this of every task, and few have one.
CREATE OR REPLACE FUNCTION app.has_task_parent(t uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM app.task_parent h WHERE h.task_id = t)
     AND app.has_task_permission(t, 'project.view') AND EXISTS (
    SELECT 1 FROM app.task_parent h JOIN app.task p ON p.id = h.parent_id
     WHERE h.task_id = t AND (p.deleted_at IS NULL AND NOT app.is_task_away(p.id) OR app.is_concealed_task(p.id))
  )
$$;

-- As before, but the rights are asked only for tasks whose projects require something. Without OFFSET 0 the planner asks
-- them of every task before it looks for requirements.
CREATE OR REPLACE FUNCTION app.required_task_fields(tasks uuid[])
  RETURNS TABLE(task_id uuid, field_id uuid, project_id uuid, missing boolean)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT r.task_id, r.field_id,
         CASE WHEN r.project_id IN (SELECT app.places_with_permission('project.view'))
              THEN r.project_id END,
         NOT EXISTS (SELECT 1 FROM app.field_value v
                      WHERE v.task_id = r.task_id AND v.definition_id = r.field_id
                         AND (v.private_in IS NULL OR r.project_id = ANY (v.private_in)))
    FROM (SELECT * FROM app.task_requirements() a WHERE a.task_id = ANY (tasks) OFFSET 0) r
   WHERE app.has_task_permission(r.task_id, 'project.view')
     AND r.project_id <> ALL (ARRAY(SELECT app.concealed_projects()))
$$;
