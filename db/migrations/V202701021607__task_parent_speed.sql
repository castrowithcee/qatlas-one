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

-- As before, but from the one task to the few around it. Without subtasks or dependencies their tables stay without
-- statistics, and the planner began with all open tasks of the instance and asked for each whether it is hidden.
CREATE OR REPLACE FUNCTION app.count_open_subtasks(t uuid) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN o.n > 0 AND app.has_task_permission(t, 'project.view') THEN o.n ELSE 0 END
    FROM (SELECT count(*)::integer AS n
            FROM (SELECT c.id FROM app.task_parent h
                   CROSS JOIN LATERAL (SELECT x.id, x.status_id, x.deleted_at FROM app.task x
                                        WHERE x.id = h.task_id OFFSET 0) c
                   CROSS JOIN LATERAL (SELECT x.category FROM app.task_status x WHERE x.id = c.status_id OFFSET 0) s
                   WHERE h.parent_id = t AND c.deleted_at IS NULL AND s.category = 'open' OFFSET 0) c
           WHERE NOT app.is_concealed_task(c.id) AND NOT app.is_task_away(c.id)) o
$$;

CREATE OR REPLACE FUNCTION app.is_task_blocked(t uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN EXISTS (
    SELECT 1
      FROM (SELECT b.id, b.deleted_at FROM app.task_dependency d
             CROSS JOIN LATERAL (SELECT x.id, x.status_id, x.deleted_at FROM app.task x
                                  WHERE x.id = d.blocker_id OFFSET 0) b
             CROSS JOIN LATERAL (SELECT x.category FROM app.task_status x WHERE x.id = b.status_id OFFSET 0) s
             WHERE d.task_id = t AND s.category = 'open' OFFSET 0) b
     WHERE b.deleted_at IS NULL AND NOT app.is_task_away(b.id) OR app.is_concealed_task(b.id)
  ) THEN app.has_task_permission(t, 'project.view') ELSE false END
$$;
