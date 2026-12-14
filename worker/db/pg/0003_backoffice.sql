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

-- The terms an order was sold under, frozen at creation (Task 3, ruling T2-r2). Rows from before take the defaults (90 days,
-- Terms version 0); a null inputs range or line delivery means "from before": the API reads the live settings for it.
alter table orders add column if not exists guarantee_days integer not null default 90;
alter table orders add column if not exists terms_version integer not null default 0;
alter table orders add column if not exists inputs_min integer;
alter table orders add column if not exists inputs_max integer;
alter table order_lines add column if not exists delivery_min integer;
alter table order_lines add column if not exists delivery_max integer;

alter table workflows add column if not exists settings_v integer;
alter table scan_facts add column if not exists settings_v integer;

-- A failed job the admin dealt with by hand (Task 8, ruling T8-r1): when and why. A handled job no longer puts its order under
-- "Needs me". A retry from the back office queues a new job and marks the failed one handled.
alter table jobs add column if not exists handled_at bigint;
alter table jobs add column if not exists handled_note text;
-- The "needs me" counts look up an order's unhandled failed jobs by the order or refund id in the payload.
create index if not exists jobs_failed_order_idx on jobs ((payload->>'orderId')) where status = 'failed' and handled_at is null;
create index if not exists jobs_failed_refund_idx on jobs ((payload->>'refundId')) where status = 'failed' and handled_at is null;
