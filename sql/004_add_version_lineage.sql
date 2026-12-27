-- 004_add_version_lineage.sql — version lineage columns (sibling-overwrite detection)
-- Run as a database admin/superuser. Replace "your_schema" with your schema.
--
-- Each push records a random version_id and the parent_version_id its edit was
-- based on. A device can then tell a fast-forward (remote edit built on my
-- version) from a sibling overwrite (remote edit REPLACED my version from an
-- older base) and keep the overwritten version as a local conflict copy
-- instead of silently losing it.
--
-- Random UUIDs only — never content hashes (zero-knowledge safe: the server
-- must not learn anything that helps verify guesses about note content).
--
-- ORDER MATTERS: apply this migration BEFORE deploying a plugin build that
-- sends these columns (newer plugin + older schema = upsert errors).

alter table "your_schema".notes add column if not exists version_id text;
alter table "your_schema".notes add column if not exists parent_version_id text;

-- Reload PostgREST's schema cache so the new columns are visible:
-- NOTIFY pgrst, 'reload schema';