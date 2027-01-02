-- The same homes as before, without a join: while the statistics expected only few tasks, the planner compared every one
-- with every other one for it.
CREATE OR REPLACE FUNCTION app.task_homes(tasks uuid[]) RETURNS TABLE (task_id uuid, project_id uuid)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT ON (g.task_id) g.task_id, g.project_id
    FROM (SELECT u.task_id, u.project_id, bool_or(u.is_origin) AS is_origin, min(u.created_at) AS created_at
            FROM (SELECT tp.task_id, tp.project_id, false AS is_origin, tp.created_at
                    FROM app.task_project tp WHERE tp.task_id = ANY (tasks)
                  UNION ALL
                  SELECT n.task_id, n.project_id, true, NULL
                    FROM app.task_number n WHERE n.task_id = ANY (tasks) AND n.is_origin) u
           GROUP BY u.task_id, u.project_id
          -- The number stays when the task has left the project.
          HAVING count(u.created_at) > 0) g
   ORDER BY g.task_id, NOT g.is_origin, g.created_at, g.project_id
$$;

-- As before, but the places are looked up once, and not for every task.
CREATE OR REPLACE FUNCTION app.task_lists(tasks uuid[]) RETURNS TABLE (task_id uuid, status_list_id uuid, type_list_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT h.task_id, p.status_list_id, p.type_list_id
    FROM app.task_homes(tasks) h
    JOIN app.project p ON p.id = h.project_id
    LEFT JOIN app.task t ON t.id = h.task_id
   WHERE CASE WHEN t.deleted_at IS NULL
              THEN h.task_id IN (
                SELECT tp.task_id FROM app.task_project tp
                 WHERE tp.task_id = ANY (tasks) AND tp.grants
                   AND tp.project_id = ANY (ARRAY(SELECT app.places_with_permission('project.view'))))
              ELSE app.has_task_trash_permission(h.task_id) END
$$;

-- As before, and without a join for the same reason as in app.task_homes.
CREATE OR REPLACE FUNCTION app.sees_lists_of(project uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT app.has_place_permission(project, 'project.view') OR EXISTS (
    SELECT 1 FROM app.task_homes(ARRAY(
      SELECT seen.task_id FROM app.task_project seen
       WHERE seen.task_id = ANY (ARRAY(SELECT home.task_id FROM app.task_project home WHERE home.project_id = project))
         AND seen.grants
         AND seen.project_id = ANY (ARRAY(SELECT app.places_with_permission('project.view'))))) h
     WHERE h.project_id = project)
$$;
