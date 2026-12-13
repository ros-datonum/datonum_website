-- Plan 3: orders, payment, invoices, delivery. Additive only: new tables, new nullable columns, one new foreign key on a
-- column no earlier code fills; the plan-2b API image runs unchanged on this schema (the deploy rollback relies on it).
-- Until this file is first deployed it may change in place; after that, changes go into 0003_... .
-- Ids are random 16-byte base32 text (randomId()) unless bigserial. Money is bigint minor units (cents/pence). Times are
-- bigint epoch milliseconds, except the Madrid calendar dates `orders.due_date` and `quotes.valid_until` (text YYYY-MM-DD).

-- Billing details, one row per account. A business gives its company name (and may give a VAT number); a private person
-- (plan 3b) gives a full name and never a company or VAT fields.
create table billing (
  user_id text primary key references users (id) on delete cascade,
  kind text not null default 'business' check (kind in ('business', 'private')),
  company_name text,
  full_name text,
  vat_id text,
  -- VIES answer for vat_id: true / false, or null when not checked or VIES did not answer.
  vies_valid boolean,
  vies_checked_at bigint,
  -- The VIES consultation number for that answer (proof of the check), when VIES gave one.
  vies_request_id text,
  billing_email text not null,
  country char(2) not null,
  address_line1 text,
  address_line2 text,
  city text,
  postcode text,
  region text,
  currency text check (currency in ('USD', 'EUR', 'GBP')),
  updated_at bigint,
  check ((kind = 'business' and company_name is not null)
    or (kind = 'private' and full_name is not null and company_name is null and vat_id is null and vies_valid is null and vies_checked_at is null
      and vies_request_id is null))
);

create table orders (
  id text primary key,
  -- The number the client sees ("Order 1001").
  number bigint generated always as identity (start with 1001) unique,
  -- Null once the account is deleted: order and billing records are kept 6 years.
  user_id text references users (id) on delete set null,
  status text not null check (status in ('pending_payment', 'paid', 'data_requested', 'in_progress', 'delivered', 'measuring', 'done', 'refunded', 'cancelled')),
  -- Totals frozen at creation from serverQuote(), in the order's currency.
  currency text not null check (currency in ('USD', 'EUR', 'GBP')),
  subtotal_minor bigint not null,
  net_minor bigint not null,
  tax_kind text not null check (tax_kind in ('not-subject', 'reverse-charge', 'spanish-vat')),
  tax_rate_pct integer not null,
  -- Sum of the per-line tax (P7).
  tax_minor bigint not null,
  total_minor bigint not null,
  billing_snapshot jsonb not null,
  quote_id text,
  uses_n8n boolean not null default false,
  stripe_session_id text unique,
  -- Checkout sessions created so far; part of the Stripe idempotency key (P4).
  checkout_attempts integer not null default 0,
  stripe_payment_intent text,
  holded_contact_id text,
  holded_invoice_id text,
  holded_invoice_number text,
  -- Set before the Holded invoice call, so a retry looks the invoice up instead of issuing a second one (PF3).
  holded_invoice_started_at bigint,
  accepted_terms_at bigint,
  -- A private person asked us to start within the 14-day withdrawal period (plan 3b): when, and which wording they saw.
  withdrawal_consent_at bigint,
  withdrawal_consent_version text,
  -- When a private person withdrew from the order.
  withdrawn_at bigint,
  created_at bigint not null,
  paid_at bigint,
  inputs_requested_at bigint,
  inputs_received_at bigint,
  due_date text,
  delivered_at bigint,
  live_at bigint,
  measure_until bigint,
  done_at bigint,
  refunded_at bigint,
  cancelled_at bigint,
  -- Why the payback guarantee no longer applies (e.g. 'never_live'), or null.
  guarantee_void text,
  spend_proof_checked boolean,
  spend_proof_monthly_minor bigint,
  spend_provider text check (spend_provider in ('openai', 'anthropic', 'google', 'other')),
  tested_on integer,
  equal_on integer,
  admin_note text
);
create index orders_user_idx on orders (user_id, created_at);
create index orders_status_idx on orders (status, paid_at);

create table order_lines (
  id bigserial primary key,
  order_id text not null references orders (id) on delete cascade,
  workflow_id text references workflows (id) on delete set null,
  kind text not null check (kind in ('fix', 'custom')),
  name text not null,
  size text not null check (size in ('S', 'M', 'L', 'custom')),
  unit_minor bigint not null,
  amount_minor bigint not null,
  -- Tax on this line (P7).
  tax_minor bigint not null,
  guarantee_min_minor bigint,
  guarantee_offered boolean not null,
  spend_basis text check (spend_basis in ('estimate', 'n8n', 'stated')),
  spend_monthly_minor bigint
);
create index order_lines_order_idx on order_lines (order_id);

-- Every status change: who, when, from, to.
create table order_events (
  id bigserial primary key,
  order_id text not null references orders (id) on delete cascade,
  at bigint not null,
  actor text not null check (actor in ('client', 'admin', 'system', 'stripe')),
  from_status text,
  to_status text not null,
  note text
);
create index order_events_order_idx on order_events (order_id, at);

create table order_files (
  id text primary key,
  order_id text not null references orders (id) on delete cascade,
  kind text not null check (kind in ('input', 'fixed', 'report', 'spend_proof')),
  name text not null,
  file_key text not null,
  size bigint not null,
  -- Inputs (executions or items) in the file, when known.
  items integer,
  created_at bigint not null,
  -- Set when retention removes the file; the row stays.
  deleted_at bigint,
  -- Set when the file was counted in an `inputs_sent` funnel event, so a repeated "done" never counts it twice.
  counted_at bigint,
  -- An input read from an n8n execution (Task 15, QA41): that execution's id, so a retry never stores it twice.
  n8n_execution_id text
);
create index order_files_order_idx on order_files (order_id, kind);
create unique index order_files_execution_idx on order_files (order_id, n8n_execution_id) where n8n_execution_id is not null;

create table measurements (
  order_id text primary key references orders (id) on delete cascade,
  week_before_minor bigint,
  runs_before integer,
  weeks jsonb not null,
  entered_at bigint
);

create table claims (
  id text primary key,
  order_id text not null references orders (id) on delete cascade,
  at bigint not null,
  message text,
  status text not null check (status in ('open', 'refunded', 'rejected')),
  -- Set when the admin closes the claim without a refund (QA34): when, and the admin's reason (never shown to the client).
  closed_at bigint,
  close_note text
);
-- One open claim per order (P29).
create unique index claims_one_open on claims (order_id) where status = 'open';
create index claims_order_idx on claims (order_id);

create table refunds (
  id text primary key,
  order_id text not null references orders (id) on delete cascade,
  amount_minor bigint not null,
  reason text not null,
  note text,
  -- Progress of the refund's steps (Stripe refund, Holded credit note, status), so a retry resumes.
  steps jsonb not null default '{}',
  stripe_refund_id text,
  holded_credit_note_id text,
  created_at bigint not null,
  finished_at bigint
);
create index refunds_order_idx on refunds (order_id);

create table quotes (
  id text primary key,
  -- Null once the account is deleted: an accepted quote stays with the order it became (QA37); the others are deleted
  -- with the account.
  user_id text references users (id) on delete set null,
  title text not null,
  workflows integer,
  ai_nodes integer,
  amount_minor bigint not null,
  currency text not null check (currency in ('USD', 'EUR', 'GBP')),
  delivery_days integer,
  -- Last day the quote can be accepted, as a Europe/Madrid date (P44).
  valid_until text not null,
  created_at bigint not null,
  accepted_order_id text
);
create index quotes_user_idx on quotes (user_id, created_at);

-- Background jobs (Task 2's runner wakes on pg_notify and on one-shot timers; it never polls).
create table jobs (
  id bigserial primary key,
  kind text not null,
  payload jsonb not null default '{}',
  dedupe_key text,
  status text not null default 'queued' check (status in ('queued', 'done', 'failed', 'cancelled')),
  run_at bigint not null,
  attempts integer not null default 0,
  -- Lease: a run that has claimed the job holds it until this time.
  locked_until bigint,
  last_error text,
  created_at bigint not null,
  done_at bigint
);
create index jobs_due_idx on jobs (status, run_at);
-- One queued job per dedupe key; a done, failed or cancelled job does not hold its key (P1).
create unique index jobs_dedupe_live on jobs (dedupe_key) where status = 'queued';

-- Where a daily housekeeping walk stopped (worker/cron.ts), so the next run goes on from there: `after_id` is the last
-- account the walk finished ('' to start from the first). One row per walk; overwritten every run.
create table housekeeping_cursors (
  job text primary key,
  after_id text not null,
  updated_at bigint not null
);

-- Stripe webhook events already handled (by event id).
create table stripe_events (
  id text primary key,
  type text not null,
  received_at bigint not null,
  order_id text
);

-- Checkout sessions already marked paid, whichever of the webhook and the return page got there first.
create table paid_sessions (
  session_id text primary key,
  order_id text not null,
  via text not null check (via in ('webhook', 'return')),
  at bigint not null
);

create table n8n_connections (
  user_id text primary key references users (id) on delete cascade,
  base_url text not null,
  -- The API key, sealed with N8N_KEY_SECRET; null once deleted.
  key_sealed text,
  connected_at bigint not null,
  last_sync_at bigint,
  -- The last sync's result (P18): { at, syncId, total, added, changed, noAi, failed, reason?, runsCapped?, listCapped? }.
  last_sync jsonb,
  disconnect_requested_at bigint
);

-- n8n sync (P18): the n8n workflow id, when n8n last changed it, and runs per month from executions (never written to
-- runs_per_month, which stays the client's own figure).
alter table workflows add column n8n_id text, add column n8n_changed_at bigint, add column n8n_runs_per_month integer;
-- When n8n_runs_per_month was last read from the executions (the report's "Read from n8n executions, 5 Dec", Task 15).
alter table workflows add column n8n_runs_at bigint;
-- The n8n instance (the connection's normalized URL) a synced row came from (QA41): ids match only within one instance.
alter table workflows add column n8n_origin text;
-- One row per n8n workflow per instance per account (QA3, QA41); rows without an n8n id (uploads) are not constrained.
create unique index workflows_n8n_idx on workflows (user_id, n8n_origin, n8n_id) where n8n_id is not null;

-- Data catalogue section F (class B): delivery outcomes. The order link goes to null when the order goes (and on
-- account deletion or objection); the facts stay.
create table order_outcomes (
  id bigserial primary key,
  order_id text references orders (id) on delete set null,
  at bigint,
  size_s integer,
  size_m integer,
  size_l integer,
  currency text,
  net_minor bigint,
  hours_spent numeric(6, 2),
  inputs_tested integer,
  inputs_equal integer,
  week_before_minor bigint,
  runs_before integer,
  weeks_after jsonb,
  saved_minor bigint,
  guarantee_offered boolean,
  claimed boolean,
  refunded boolean,
  spend_band text check (spend_band in ('under_300', '300_999', '1000_2999', '3000_plus')),
  spend_provider text check (spend_provider in ('openai', 'anthropic', 'google', 'other')),
  country char(2),
  -- One row per order, the upsert target (P17). Unlinked rows (order_id null) do not collide.
  unique (order_id)
);

create table fix_outcomes (
  id bigserial primary key,
  order_id text references orders (id) on delete set null,
  at bigint,
  rule_id text,
  fix_code text not null check (fix_code in ('memory-window', 'tool-description-trim', 'model-downgrade', 'prompt-caching', 'batching', 'trigger-debounce', 'dedupe', 'output-cap', 'routing', 'other')),
  applied boolean not null
);
create index fix_outcomes_order_idx on fix_outcomes (order_id);

-- funnel_events.order_id (0001, never filled before plan 3) now references the order and goes to null with it.
alter table funnel_events add constraint funnel_events_order_fk foreign key (order_id) references orders (id) on delete set null;
create index funnel_events_order_idx on funnel_events (order_id);
