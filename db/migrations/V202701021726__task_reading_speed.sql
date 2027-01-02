-- As before, but the visible projects are asked for once as a set, and only for tasks whose projects require something.
-- It is the same rule, see app.has_task_permission. Without OFFSET 0 the planner asks for the rights to every task before
-- it looks for requirements, and IS TRUE keeps it from asking for the set again with every task.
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
   WHERE r.task_id IN (SELECT tp.task_id FROM app.task_project tp
                        WHERE tp.task_id = ANY (tasks) AND tp.grants
                          AND (tp.project_id IN (SELECT app.places_with_permission('project.view'))) IS TRUE)
     AND NOT EXISTS (SELECT 1 FROM app.task x WHERE x.id = r.task_id AND x.deleted_at IS NOT NULL)
     AND r.project_id <> ALL (ARRAY(SELECT app.concealed_projects()))
$$;

-- One row for each of a few tasks. With the usual guess of 1,000 PostgreSQL reads all tasks of the instance to join them.
ALTER FUNCTION app.task_homes(uuid[]) ROWS 10;
