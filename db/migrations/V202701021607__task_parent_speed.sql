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
