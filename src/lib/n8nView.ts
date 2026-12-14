// The n8n connection (plan 3, Task 15): the words of the n8n connection page (board Portal, "n8n connection"), the "Pick
// from n8n" part of the inputs dialog (board Portal-Dialogs #1) and the runs note on the report (board
// Portal-Report-Dollars). Pure: no DOM, no import.meta.env, so the unit tests and the API can import it.
// Strings marked "Not on the board" are new copy (listed in the task report). The past-inputs range and the upload cap come
// from the settings passed in (plan 4).
import { rangeText, type PublicSettings } from './settings';

/** Board Portal, n8n connection, verbatim. */
export const N8N_COPY = {
  title: 'n8n connection',
  sub: 'Connect once. Your workflows then sync to the Workflows page, and we scan the ones with AI nodes.',
  connected: 'Connected',
  syncNow: 'Sync now',
  openWorkflows: 'Open workflows',
  url: 'n8n URL',
  apiKey: 'API key',
  advice:
    'Create a separate key for Datonum and delete it when we finish. An n8n API key can usually change workflows, not just read them. We only read. If your plan supports key scopes, give read access only.',
  disconnect: 'Disconnect',
  /** The board's link label (Portal-Empty, Report): the connect button of the empty form. */
  connect: 'Connect n8n',
  /** The masked key shown once connected (the key itself never comes back from the API). */
  keyMask: '••••••••••••••••••••',
  /** Not on the board. */
  urlPlaceholder: 'https://n8n.acme.io',
  /** Not on the board. */
  notConnected: 'Not connected',
  /** Not on the board. */
  neverSynced: 'Not synced yet.',
  /** Not on the board. */
  connecting: 'Checking your key.',
  /** Not on the board. */
  syncStarted: 'Syncing your workflows.',
  /** Not on the board. */
  disconnected: 'Disconnected. We deleted your API key.',
  /** Not on the board. */
  disconnectPending: 'Disconnected. We keep the key until the order that uses your n8n data ends, then delete it.',
  /** Not on the board. */
  loadFailed: 'We couldn’t load your n8n connection. Try again in a minute.',
  /** Not on the board. */
  failed: 'We couldn’t do that just now. Try again in a minute.',
  /** Not on the board: read by screen readers on the masked key field. */
  keySaved: 'Saved. We never show the key again.',
  /** Not on the board: the empty URL or key field. */
  required: 'Enter your n8n URL and an API key.',
} as const;

/** Why a URL or a request to n8n was refused (worker/lib/n8nGuard.ts reasons), in the page's words. Not on the board. */
export const GUARD_COPY: Record<string, string> = {
  'bad-url': 'Enter the address of your n8n, like https://n8n.acme.io.',
  'not-https': 'Use the https:// address of your n8n.',
  port: 'Use the address without a port. We connect on port 443 only.',
  userinfo: 'Remove the user name and password from the address.',
  'ip-literal': 'Use your n8n’s domain name, not an IP address.',
  'private-host': 'We can only reach an n8n on the public internet.',
  'private-address': 'We can only reach an n8n on the public internet.',
  dns: 'We couldn’t find this address. Check the spelling.',
  redirect: 'This address redirects. Enter the address your n8n answers on.',
  timeout: 'Your n8n didn’t answer in time. Try again in a minute.',
  'too-large': 'Your n8n sent more data than we can read at once.',
  'bad-response': 'Your n8n didn’t answer as we expected. Check the address.',
};

/** A 401 or 403 from n8n (the plan's wording). */
export const KEY_REFUSED = 'We couldn’t read your workflows with this key.';
/** Not on the board. */
export const N8N_UNAVAILABLE = 'The n8n connection isn’t available right now. Try again later.';
/** Not on the board: the shared 10-per-hour limit on connect and sync. */
export const N8N_TOO_MANY = 'You’ve connected or synced a lot in the last hour. Try again later.';
/** Not on the board: the sync stopped at MAX_WORKFLOWS (the Workflows page says the same for uploads). */
export const SYNC_TOO_MANY = 'You can keep 200 workflows. Remove some, then sync again.';
/** Not on the board. */
export const SYNC_STOPPED = 'The last sync stopped before the end. Try again in a minute.';
/** Not on the board. */
export const NOT_CONNECTED = 'Your n8n isn’t connected. Connect it on the n8n connection page.';

/** The words for an API error from the n8n routes: `code` and, for a refused URL or request, the guard `reason`. */
export function n8nErrorText(code: string, reason?: string | null): string {
  if (code === 'n8n_key') return KEY_REFUSED;
  if ((code === 'bad_n8n_url' || code === 'n8n_unreachable') && reason && GUARD_COPY[reason]) return GUARD_COPY[reason]!;
  if (code === 'bad_n8n_url') return GUARD_COPY['bad-url']!;
  if (code === 'unavailable') return N8N_UNAVAILABLE;
  if (code === 'too_many') return N8N_TOO_MANY;
  if (code === 'not_connected') return NOT_CONNECTED;
  return N8N_COPY.failed;
}

/** A finished sync's failure reason (n8n_connections.last_sync.reason, the `failed` event) in the page's words. */
export function syncFailedText(reason: string | null | undefined): string {
  if (reason === 'too_many_workflows') return SYNC_TOO_MANY;
  if (reason === 'n8n_key') return KEY_REFUSED;
  if (reason === 'unavailable') return N8N_UNAVAILABLE;
  if (reason && GUARD_COPY[reason] && reason !== 'timeout') return GUARD_COPY[reason]!;
  return SYNC_STOPPED;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Epoch ms → "5 Dec, 09:14" (the board's form) in `timeZone` (the browser's own when not given). */
export function dayTime(ms: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${Number(get('day'))} ${MONTHS[Number(get('month')) - 1]}, ${get('hour')}:${get('minute')}`;
}

/** Epoch ms → "5 Dec" in `timeZone`. */
export function dayOnly(ms: number, timeZone?: string): string {
  return dayTime(ms, timeZone).split(',')[0]!;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The stored result of the last sync, as GET /api/n8n returns it. */
export type LastSync = {
  at: number; total: number; added: number; changed: number; noAi: number; failed: boolean; reason?: string | null;
  runsCapped?: number; listCapped?: boolean;
};

/** "Last sync 5 Dec, 09:14 · 6 workflows, 4 with AI nodes" (board); "Not synced yet." before the first one. */
export function lastSyncLine(s: LastSync | null, timeZone?: string): string {
  if (!s) return N8N_COPY.neverSynced;
  return `Last sync ${dayTime(s.at, timeZone)} · ${plural(s.total, 'workflow', 'workflows')}, ${(s.total - s.noAi).toLocaleString('en-US')} with AI nodes`;
}

/** The line while a sync runs. Not on the board. */
export function progressLine(done: number | null, total: number | null): string {
  if (done === null || total === null || total === 0) return N8N_COPY.syncStarted;
  return `Syncing: ${done.toLocaleString('en-US')} of ${plural(total, 'workflow', 'workflows')} read.`;
}

/** The connection as GET /api/n8n returns it (the API key never comes back). */
export type N8nState = {
  connected: boolean; url: string | null; connectedAt: number | null; lastSync: LastSync | null; syncing: boolean; pendingDisconnect: boolean;
};

/* ---------- the inputs dialog: "Pick from n8n" (board Portal-Dialogs #1) ---------- */

export const PICK_COPY = {
  pickTab: 'Pick from n8n',
  uploadTab: 'Upload files',
  /** Not on the board. */
  workflow: 'Workflow',
  /** Not on the board. */
  loading: 'Loading recent executions.',
  /** Not on the board. */
  none: 'No recent executions for this workflow.',
  /** Not on the board. */
  loadFailed: 'We couldn’t load the executions. Try again in a minute.',
  /** Not on the board: reads the picked executions and shows the personal-data hints before anything is stored (QA40). */
  check: 'Check for personal data',
  /** Not on the board. */
  checking: 'Checking the executions.',
  /** Not on the board. */
  checkedClean: 'None of these look like they have email addresses or phone numbers in them.',
} as const;

/** Not on the board: a picked execution over the upload cap (the settings' `inputs.maxFileMb`). */
export const pickTooLarge = (s: Pick<PublicSettings, 'inputs'>): string => `This execution is over ${s.inputs.maxFileMb} MB. Untick it and pick another one.`;

/** Not on the board: a send that stored nothing, because every picked execution was on the order already (a retry). */
export const ALL_SENT = 'We already have these executions for this order. To add more, pick other ones.';

/**
 * What a whole send means for the dialog (plan 3b, C6): the all-sent words only when nothing at all was stored: no file
 * uploaded, no pick stored a file, and at least one pick skipped an execution (QA41). Otherwise null (done).
 */
export function sendOutcomeAll(r: { uploaded: number; picks: { files: readonly unknown[]; skipped: readonly string[] }[] }): string | null {
  if (r.uploaded > 0 || r.picks.some((p) => p.files.length > 0)) return null;
  return r.picks.some((p) => p.skipped.length > 0) ? ALL_SENT : null;
}

/** The hint under a picked execution (the upload hint's logic, worded for an execution). Not on the board. */
export function executionWarning(hints: readonly ('email' | 'phone')[]): string | null {
  const what = hints.includes('email') && hints.includes('phone') ? 'email addresses and phone numbers' : hints.includes('email') ? 'email addresses' : hints.includes('phone') ? 'phone numbers' : null;
  return what ? `This execution looks like it has ${what} in it. Untick it and pick another one.` : null;
}

/** "Recent executions · support-inbox" (board). */
export const recentExecutions = (name: string): string => `Recent executions · ${name}`;

/** "14 selected · 10–20 needed" (board); the range is the order's past inputs, as sold (or the settings'). */
export const selectedLine = (n: number, s: { inputs: { min: number; max: number } }): string => `${n} selected · ${rangeText(s.inputs)} needed`;

/** "#48211" (board): an execution id as the dialog shows it. */
export const executionLabel = (id: string): string => `#${id}`;

/** Executions one "Pick from n8n" send takes per workflow: the order's past inputs, as sold (board: "10–20 needed"; the API refuses other counts). */
export const pickLimits = (s: { inputs: { min: number; max: number } }): { min: number; max: number } => ({ min: s.inputs.min, max: s.inputs.max });

/** The selection of one workflow can be sent: none picked, or 10 to 20 (the order's range). */
export const pickReady = (n: number, s: { inputs: { min: number; max: number } }): boolean => n === 0 || (n >= s.inputs.min && n <= s.inputs.max);


/* ---------- the report: runs read from n8n executions (board Portal-Report-Dollars) ---------- */

/**
 * The runs the report estimates with: the client's own figure when there is one, else the count read from n8n executions
 * (`n8n`, with the date it was read). Null runs: no dollar view.
 */
export function reportRuns(d: { runsPerMonth: number | null; n8nRunsPerMonth?: number | null; n8nRunsAt?: number | null }):
  { runs: number | null; from: 'client' | 'n8n' | null; at: number | null } {
  if (d.runsPerMonth !== null) return { runs: d.runsPerMonth, from: 'client', at: null };
  if (d.n8nRunsPerMonth !== null && d.n8nRunsPerMonth !== undefined && d.n8nRunsPerMonth > 0) return { runs: d.n8nRunsPerMonth, from: 'n8n', at: d.n8nRunsAt ?? null };
  return { runs: null, from: null, at: null };
}

/**
 * Whether the report's save sends the runs field (QA41): a figure read from n8n that the client did not edit is never sent,
 * so it never becomes the client's own runs_per_month. `parsed` is the field as parseRuns reads it (null: not a valid count).
 */
export function runsToSave(parsed: number | null, edited: boolean, from: 'client' | 'n8n' | null): { send: false } | { send: true; runs: number } | { invalid: true } {
  if (from === 'n8n' && !edited) return { send: false };
  return parsed === null ? { invalid: true } : { send: true, runs: parsed };
}

/** "Read from n8n executions, 5 Dec" (board). */
export const readFromN8n = (at: number | null, timeZone?: string): string =>
  at === null ? 'Read from n8n executions' : `Read from n8n executions, ${dayOnly(at, timeZone)}`;

/* ---------- the Workflows page (board Portal) ---------- */

/** Board Portal, Workflows: a synced workflow that n8n changed after its scan. */
export const CHANGED_COPY = { text: 'Changed in n8n after the scan.', action: 'Scan again' } as const;
