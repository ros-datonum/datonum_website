import { index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core';

// Documentation only: this file describes the tables for readers and for typed queries. It does NOT generate migrations.
// Migrations are hand-written SQL in worker/db/migrations (applied by wrangler); change the SQL first, then update this file.
// Mirrors worker/db/migrations/0001_init.sql. Ids are random 16-byte base32 text; times are epoch ms.
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name'),
  company: text('company'),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at'),
  productUpdates: integer('product_updates', { mode: 'boolean' }).notNull().default(false),
  measurementEmails: integer('measurement_emails', { mode: 'boolean' }).notNull().default(true),
});

export const sessions = sqliteTable(
  'sessions',
  {
    idHash: text('id_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    device: text('device'),
    place: text('place'),
    // Mirrors worker/db/migrations/0004_session_last_seen.sql.
    lastSeen: integer('last_seen'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const identities = sqliteTable(
  'identities',
  {
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    email: text('email'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] }), index('identities_user_idx').on(t.userId)],
);

// Mirrors worker/db/migrations/0002_pending_identities.sql.
export const pendingIdentities = sqliteTable(
  'pending_identities',
  {
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject, t.email] }), index('pending_identities_token_idx').on(t.tokenHash)],
);

export const emailCodes = sqliteTable(
  'email_codes',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    purpose: text('purpose').notNull(),
    codeHash: text('code_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
    attempts: integer('attempts').notNull().default(0),
    usedAt: integer('used_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('email_codes_email_idx').on(t.email, t.createdAt)],
);

export const rateEvents = sqliteTable(
  'rate_events',
  {
    key: text('key').notNull(),
    at: integer('at').notNull(),
  },
  (t) => [index('rate_events_key_idx').on(t.key, t.at)],
);

export const workflows = sqliteTable(
  'workflows',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    source: text('source'),
    fileName: text('file_name'),
    nodes: integer('nodes'),
    aiNodes: integer('ai_nodes'),
    size: text('size'),
    hotspots: integer('hotspots'),
    resultJson: text('result_json'),
    runsPerMonth: integer('runs_per_month'),
    agentModel: text('agent_model'),
    r2Key: text('r2_key'),
    scannedAt: integer('scanned_at'),
    // Mirrors worker/db/migrations/0003_report_emailed.sql.
    reportEmailedAt: integer('report_emailed_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [unique().on(t.userId, t.key)],
);

export const anonScans = sqliteTable('anon_scans', {
  id: text('id').primaryKey(),
  at: integer('at').notNull(),
  workflows: integer('workflows'),
  hotspots: integer('hotspots'),
  sizes: text('sizes'),
  aiNodes: integer('ai_nodes'),
});

export type User = typeof users.$inferSelect;
