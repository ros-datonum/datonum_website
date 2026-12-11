-- Datonum account API: the whole Postgres schema (plan 2b). Replaces the SQLite migrations 0001-0004 of plan 2.
-- Until the first production deploy this file may be edited in place (fresh databases only); after that, changes go
-- into new files (0002_..., applied in name order by worker/platform/migrate.ts).
-- Ids are random 16-byte base32 text unless they are bigserial. Times are epoch milliseconds (bigint).

create table users (
  id text primary key,
  email text not null unique,
  name text,
  company text,
  created_at bigint not null,
  -- Last sign-in or session use (sessions move it at most once an hour); the dormant-account job reads it.
  last_seen_at bigint,
  product_updates boolean not null default false,
  measurement_emails boolean not null default true,
  -- Set by hand when the person objects to analytics (docs/data-catalogue.md, V9): no new scan_facts or funnel_events carry this id.
  analytics_objected boolean not null default false
);
-- Dormant-account job: where/order by coalesce(last_seen_at, created_at).
create index users_seen_idx on users ((coalesce(last_seen_at, created_at)));

create table sessions (
  -- sha256 of the cookie token; the token itself is never stored.
  id_hash text primary key,
  user_id text not null references users (id) on delete cascade,
  created_at bigint not null,
  expires_at bigint not null,
  device text,
  place text,
  -- When the session was last used, for "Where you're signed in". Updated at most once an hour.
  last_seen bigint
);
-- A user's sessions, live ones (dormant job, session list, sign out everywhere).
create index sessions_user_idx on sessions (user_id, expires_at);
-- Retention: expired sessions.
create index sessions_expires_idx on sessions (expires_at);

create table identities (
  provider text not null,
  subject text not null,
  user_id text not null references users (id) on delete cascade,
  email text,
  primary key (provider, subject)
);
-- A user's linked providers (profile, one-per-provider check, unlink).
create index identities_user_idx on identities (user_id, provider);

-- A provider identity whose email the provider did not vouch for. It links only after the same browser (token_hash)
-- confirms that email with a code.
create table pending_identities (
  provider text not null,
  subject text not null,
  email text not null,
  token_hash text not null,
  expires_at bigint not null,
  primary key (provider, subject, email)
);
create index pending_identities_token_idx on pending_identities (token_hash, email);
create index pending_identities_email_idx on pending_identities (email);
create index pending_identities_expires_idx on pending_identities (expires_at);

create table email_codes (
  id text primary key,
  email text not null,
  -- 'sign-in' or 'change-email:{userId}'.
  purpose text not null,
  -- HMAC-SHA256(CODE_PEPPER, email:code); the code itself is never stored.
  code_hash text not null,
  expires_at bigint not null,
  attempts integer not null default 0,
  used_at bigint,
  created_at bigint not null
);
-- The latest unused code for (email, purpose).
create index email_codes_lookup_idx on email_codes (email, purpose, created_at);
-- Retention: expired or older than a day.
create index email_codes_expires_idx on email_codes (expires_at);
create index email_codes_created_idx on email_codes (created_at);

-- Rate-limit events. `key` is a peppered hash of an address or a network, never the address or IP itself.
create table rate_events (
  id bigserial primary key,
  key text not null,
  at bigint not null
);
create index rate_events_key_idx on rate_events (key, at);
create index rate_events_at_idx on rate_events (at);

create table workflows (
  id text primary key,
  user_id text not null references users (id) on delete cascade,
  -- Content key of the sanitized workflow; one row per key per account.
  key text not null,
  name text not null,
  source text,
  file_name text,
  nodes integer,
  ai_nodes integer,
  size text,
  hotspots integer,
  result_json text,
  runs_per_month integer,
  agent_model text,
  -- Key of the sanitized copy in the file store (the column name is from plan 2, when it lived in R2).
  r2_key text,
  scanned_at bigint,
  -- When the full report email for this row went out (once per row).
  report_emailed_at bigint,
  -- "What does this workflow do?" (data catalogue D, class B): one optional choice from a closed list, set on the report page.
  use_case text check (use_case in ('support_inbox', 'lead_qualification', 'sales_outreach', 'content_generation', 'research_summaries', 'data_enrichment', 'internal_assistant', 'document_processing', 'monitoring_alerts', 'other')),
  created_at bigint not null,
  unique (user_id, key)
);

-- Class-A scan facts (docs/data-catalogue.md sections A-C): derived numbers and enums, no text. user_id and workflow_id
-- are the class-B link; they go to null when the account or the workflow is deleted, and the facts stay.
create table scan_facts (
  id bigserial primary key,
  created_at bigint not null,
  source text not null check (source in ('anonymous', 'upload', 'n8n')),
  features_v integer not null,
  scanner_v text not null,
  prices_v text not null,
  -- Peppered hashes: of the sanitized structure (dedupe) and of the n8n instanceId when present.
  content_hash text,
  instance_hash text,
  user_id text references users (id) on delete set null,
  workflow_id text references workflows (id) on delete set null,
  country text,
  facts jsonb not null
);
create index scan_facts_created_idx on scan_facts (created_at);
create index scan_facts_user_idx on scan_facts (user_id);
create index scan_facts_workflow_idx on scan_facts (workflow_id);
create index scan_facts_content_idx on scan_facts (content_hash);

-- Funnel events (data catalogue section E): ids, size, price, currency and counts only, in props.
create table funnel_events (
  id bigserial primary key,
  at bigint not null,
  user_id text references users (id) on delete set null,
  workflow_id text references workflows (id) on delete set null,
  order_id text,
  kind text not null,
  props jsonb not null default '{}'
);
create index funnel_events_kind_idx on funnel_events (kind, at);
create index funnel_events_user_idx on funnel_events (user_id);
create index funnel_events_workflow_idx on funnel_events (workflow_id);
