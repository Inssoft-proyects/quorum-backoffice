-- 0029_students_canvas_user_nullable.sql
-- Students may exist from the SIS alone (D7, S3/S6).
--
-- WHY THIS IS ITS OWN REVIEW SLICE
-- `students_cache.canvas_user_id` is the Canvas pairing key: the Canvas
-- hydration, the MFA lookup and the matricula sync all join on it.
-- 0001_init.sql declared it `NOT NULL UNIQUE`, which is exactly why a student
-- identified only by a marbete SIS could not be stored. This migration drops
-- the NOT NULL and keeps uniqueness, so the two realities coexist:
--
--   * student known to Canvas  -> canvas_user_id present, still globally unique
--   * student known only by the marbete SIS -> canvas_user_id NULL, sis_id set,
--     and the Canvas creation is an explicit audited sub-step (S6/D7)
--
-- DEVIATION FROM THE LETTER OF T4 (recorded, with the evidence that forced it)
-- T4 asked for a PARTIAL unique index `WHERE canvas_user_id IS NOT NULL`,
-- following the 0020_students_sis_id.sql pattern. That is not applicable here
-- and PostgreSQL refuses it:
--
--   error: cannot drop constraint students_cache_canvas_user_id_key
--          on table students_cache because other objects depend on it
--
-- The dependent object is the foreign key sessions_canvas_user_id_fkey
-- (sessions.canvas_user_id -> students_cache.canvas_user_id), and PostgreSQL
-- does NOT accept a partial unique index as a foreign-key target. Dropping the
-- whole-column UNIQUE constraint would therefore require dropping or rewriting
-- the sessions table, which is out of scope and would touch the access plane.
--
-- The good news is that the partial index adds nothing: PostgreSQL treats
-- NULLs as distinct in a UNIQUE constraint, so the existing
-- `students_cache_canvas_user_id_key` ALREADY allows any number of NULL rows
-- while keeping every non-null value unique. Keeping it satisfies D7's intent
-- exactly ("unique when present"), preserves the sessions FK untouched, and is
-- strictly less invasive than the planned rewrite. The SIS layer keeps its own
-- partial unique index from 0020.
--
-- Nothing here backfills, migrates or re-keys existing rows. A NULL
-- canvas_user_id can never equal a canvas_user_id, so every existing
-- `WHERE canvas_user_id = $1` keeps returning exactly the same rows.
--
-- Idempotent: `ALTER COLUMN ... DROP NOT NULL` is a no-op when the column is
-- already nullable.

BEGIN;

ALTER TABLE students_cache
  ALTER COLUMN canvas_user_id DROP NOT NULL;

COMMENT ON COLUMN students_cache.canvas_user_id IS
  'Canvas pairing key. NULL when the student was created from the marbete SIS alone and the Canvas creation sub-step is still owed. Unique when present (whole-column UNIQUE constraint kept because sessions.canvas_user_id references it).';

COMMIT;
