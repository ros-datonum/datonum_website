-- Batch 4, item 5 (owner decision A1): the Email activity choice. Additive: the previous API image runs on this schema (the
-- boolean has a default, the other two are nullable). Written only by the profile toggle and the revoke link; deleted with the
-- account (the users row). docs/data-catalogue.md, section K.
alter table users add column if not exists email_activity boolean not null default false;
alter table users add column if not exists email_activity_at bigint;
alter table users add column if not exists email_activity_version text;
