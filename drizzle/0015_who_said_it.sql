-- An agent's report has carried a sign of its own only since this version. For the
-- older ones the activity of the last weeks still says that an agent sent them.
-- What the user wrote in the same session stays his.
WITH `saved` AS MATERIALIZED (
  SELECT `memory`.`value` AS `memory_id`, `event`.`session_id`,
    max(`event`.`source` NOT LIKE 'mcp%') AS `by_user`
  FROM `activity_events` AS `event`, json_each(`event`.`memory_ids`) AS `memory`
  WHERE `event`.`event_type` = 'correction' AND `event`.`session_id` IS NOT NULL
  GROUP BY 1, 2
), `reports` AS MATERIALIZED (
  SELECT `memory_id`, `session_id` FROM `saved` WHERE `by_user` = 0
)
UPDATE `memories` SET `evidence` = (
  SELECT json_group_array(json(
    CASE WHEN json_extract(`entry`.`value`, '$.type') = 'session_correction' AND EXISTS (
      SELECT 1 FROM `reports` WHERE `reports`.`memory_id` = `memories`.`id`
        AND `reports`.`session_id` = json_extract(`entry`.`value`, '$.session')
    ) THEN json_set(`entry`.`value`, '$.reported_by_agent', json('true'))
    ELSE `entry`.`value` END))
  FROM json_each(`memories`.`evidence`) AS `entry`
)
WHERE `id` IN (SELECT `memory_id` FROM `reports`);
--> statement-breakpoint
-- What the user typed into the Mac App Store edition was saved without an entry.
UPDATE `memories` SET `evidence` = json_array(json_object(
  'type', 'session_correction', 'session', 'app', 'timestamp', `created_at`, 'context', `text`))
WHERE `source` = 'user_correction' AND `confidence` = 1 AND `capture_context` IS NULL
  AND `team_id` IS NULL AND json_array_length(`evidence`) = 0;
--> statement-breakpoint
-- What came from a team does not say who wrote it.
UPDATE `memories` SET `evidence` = (
  SELECT json_group_array(json(
    CASE WHEN json_extract(`entry`.`value`, '$.type') = 'session_correction'
    THEN json_set(`entry`.`value`, '$.reported_by_agent', json('true'))
    ELSE `entry`.`value` END))
  FROM json_each(`memories`.`evidence`) AS `entry`
)
WHERE `team_id` IS NOT NULL;
