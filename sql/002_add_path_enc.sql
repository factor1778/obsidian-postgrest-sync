-- 002_add_path_enc.sql — encrypted path column (restore-with-names support)
-- Run as a database admin/superuser. Replace "your_schema" with your schema.
-- Adds an opaque, client-side-encrypted column holding each note's vault path.
-- The server never sees plaintext paths.

alter table "your_schema".notes add column if not exists path_enc text;

-- Reload PostgREST's schema cache so the new column is visible:
-- NOTIFY pgrst, 'reload schema';