-- Plan 4 (back office). Additive: the previous API image runs on this schema (every new column is nullable or has a default).
-- Times are bigint epoch milliseconds.

-- Every save of the settings is a row; the highest version is the live one. Rows are kept.
create table if not exists settings_versions (
  version serial primary key,
  data jsonb not null,
  saved_at bigint not null,
  saved_by text not null,
  terms_changed boolean not null,
  deploy_requested_at bigint,
  deploy_error text
);

alter table users add column if not exists marketing_consent_at bigint;
alter table users add column if not exists marketing_consent_version text;
alter table users add column if not exists marketing_opted_out_at bigint;
alter table users add column if not exists marketing_last_sent_at bigint;
alter table users add column if not exists admin_note text;

alter table pending_identities add column if not exists marketing boolean not null default false;

alter table orders add column if not exists guarantee_days integer not null default 90;
alter table orders add column if not exists terms_version integer not null default 0;

alter table workflows add column if not exists settings_v integer;
alter table scan_facts add column if not exists settings_v integer;
