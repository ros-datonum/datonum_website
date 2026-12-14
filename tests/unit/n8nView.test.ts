// Plan 3, Task 15: the n8n connection page, the "Pick from n8n" part of the inputs dialog and the runs note on the report
// (src/lib/n8nView.ts). Board strings verbatim; the guard's refusals in the page's words.
import { describe, expect, it } from 'vitest';
import {
  CHANGED_COPY, GUARD_COPY, KEY_REFUSED, N8N_COPY, PICK_COPY, SYNC_TOO_MANY, dayTime, executionLabel, executionWarning, lastSyncLine, n8nErrorText, pickReady, sendOutcomeAll,
  progressLine, readFromN8n, recentExecutions, reportRuns, runsToSave, selectedLine, syncFailedText, pickTooLarge,
} from '../../src/lib/n8nView';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';

const DS = DEFAULT_SETTINGS;
import { rowsFor } from '../../src/lib/portalView';
import { personalDataHints } from '../../src/lib/orderView';
import type { WorkflowRow } from '../../src/lib/api';

describe('n8n connection page copy (board Portal, n8n connection)', () => {
  it('is verbatim, with the read-only advice', () => {
    expect(N8N_COPY.title).toBe('n8n connection');
    expect(N8N_COPY.sub).toBe('Connect once. Your workflows then sync to the Workflows page, and we scan the ones with AI nodes.');
    expect(N8N_COPY.advice).toBe(
      'Create a separate key for Datonum and delete it when we finish. An n8n API key can usually change workflows, not just read them. We only read. If your plan supports key scopes, give read access only.',
    );
    expect([N8N_COPY.connected, N8N_COPY.syncNow, N8N_COPY.openWorkflows, N8N_COPY.url, N8N_COPY.apiKey, N8N_COPY.disconnect, N8N_COPY.connect])
      .toEqual(['Connected', 'Sync now', 'Open workflows', 'n8n URL', 'API key', 'Disconnect', 'Connect n8n']);
  });

  it('last sync line as on the board', () => {
    const at = Date.UTC(2026, 11, 5, 9, 14);
    expect(lastSyncLine({ at, total: 6, added: 6, changed: 0, noAi: 2, failed: false }, 'UTC')).toBe('Last sync 5 Dec, 09:14 · 6 workflows, 4 with AI nodes');
    expect(lastSyncLine({ at, total: 1, added: 0, changed: 0, noAi: 0, failed: false }, 'UTC')).toBe('Last sync 5 Dec, 09:14 · 1 workflow, 1 with AI nodes');
    expect(lastSyncLine(null)).toBe('Not synced yet.');
    expect(dayTime(Date.UTC(2026, 11, 4, 16, 2), 'Europe/Madrid')).toBe('4 Dec, 17:02');
  });

  it('progress counts only', () => {
    expect(progressLine(null, null)).toBe('Syncing your workflows.');
    expect(progressLine(10, 25)).toBe('Syncing: 10 of 25 workflows read.');
  });

  it('maps a wrong key and every guard reason to the page’s words', () => {
    expect(n8nErrorText('n8n_key')).toBe(KEY_REFUSED);
    expect(KEY_REFUSED).toBe('We couldn’t read your workflows with this key.');
    for (const reason of ['bad-url', 'not-https', 'port', 'userinfo', 'ip-literal', 'private-host', 'private-address', 'dns']) {
      expect(n8nErrorText('bad_n8n_url', reason)).toBe(GUARD_COPY[reason]);
    }
    for (const reason of ['redirect', 'timeout', 'too-large', 'bad-response']) expect(n8nErrorText('n8n_unreachable', reason)).toBe(GUARD_COPY[reason]);
    expect(n8nErrorText('bad_n8n_url', 'nonsense')).toBe(GUARD_COPY['bad-url']);
    expect(n8nErrorText('too_many')).toMatch(/last hour/);
    expect(n8nErrorText('unavailable')).toMatch(/isn’t available/);
    expect(syncFailedText('too_many_workflows')).toBe(SYNC_TOO_MANY);
    expect(syncFailedText('n8n_key')).toBe(KEY_REFUSED);
    expect(syncFailedText('timeout')).toMatch(/stopped before the end/);
  });
});

describe('"Pick from n8n" (board Portal-Dialogs #1)', () => {
  it('board strings', () => {
    expect([PICK_COPY.pickTab, PICK_COPY.uploadTab]).toEqual(['Pick from n8n', 'Upload files']);
    expect(recentExecutions('support-inbox')).toBe('Recent executions · support-inbox');
    expect(selectedLine(14, DS)).toBe('14 selected · 10–20 needed');
    expect(pickTooLarge(DS)).toBe('This execution is over 8 MB. Untick it and pick another one.');
    expect(executionLabel('48211')).toBe('#48211');
  });

  it('the personal-data hint, worded for an execution (QA40)', () => {
    expect(executionWarning(['email'])).toBe('This execution looks like it has email addresses in it. Untick it and pick another one.');
    expect(executionWarning(['email', 'phone'])).toBe('This execution looks like it has email addresses and phone numbers in it. Untick it and pick another one.');
    expect(executionWarning([])).toBeNull();
    expect(PICK_COPY.check).toBe('Check for personal data');
    expect(GUARD_COPY['too-large']).toBe('Your n8n sent more data than we can read at once.');
  });

  it('the hint stays linear on inputs as large as an execution file (8 MiB)', () => {
    for (const text of ['a'.repeat(8_000_000), 'a@'.repeat(4_000_000), `${'a'.repeat(4_000_000)}@${'b'.repeat(4_000_000)}`]) {
      const t = Date.now();
      expect(personalDataHints(text)).toEqual([]);
      expect(Date.now() - t).toBeLessThan(3_000);
    }
    expect(personalDataHints(`${'x'.repeat(100_000)} write to ana@example.org`)).toEqual(['email']);
  });

  it('final fix 9 (Task 15): a send that stored nothing because every execution was on the order already is not a success', () => {
    const ALL = 'We already have these executions for this order. To add more, pick other ones.';
    expect(sendOutcomeAll({ uploaded: 0, picks: [{ files: [], skipped: ['1', '2'] }] })).toBe(ALL);
    expect(sendOutcomeAll({ uploaded: 0, picks: [{ files: [{ id: 'f' }], skipped: ['2'] }] })).toBeNull();
    expect(sendOutcomeAll({ uploaded: 0, picks: [{ files: [{ id: 'f' }], skipped: [] }] })).toBeNull();
    // C6: judged over the whole send, not per pick.
    expect(sendOutcomeAll({ uploaded: 1, picks: [{ files: [], skipped: ['9'] }] })).toBeNull();
    expect(sendOutcomeAll({ uploaded: 0, picks: [{ files: [], skipped: ['9'] }, { files: [{}], skipped: [] }] })).toBeNull();
    expect(sendOutcomeAll({ uploaded: 0, picks: [{ files: [], skipped: ['9'] }] })).toBe(ALL);
    expect(sendOutcomeAll({ uploaded: 0, picks: [] })).toBeNull();
    expect(sendOutcomeAll({ uploaded: 0, picks: [{ files: [], skipped: [] }] })).toBeNull();
  });

  it('10–20 per workflow, or none', () => {
    expect([0, 1, 9, 10, 20, 21].map((n) => pickReady(n, DS))).toEqual([true, false, false, true, true, false]);
  });

  it('the pick range and the size words follow the input settings (plan 4, Task 2)', () => {
    const s = { ...structuredClone(DS), inputs: { min: 5, max: 15, maxFileMb: 3 } };
    expect([0, 4, 5, 15, 16].map((n) => pickReady(n, s))).toEqual([true, false, true, true, false]);
    expect(selectedLine(7, s)).toBe('7 selected · 5–15 needed');
    expect(pickTooLarge(s)).toBe('This execution is over 3 MB. Untick it and pick another one.');
  });
});

describe('runs read from n8n executions (board Portal-Report-Dollars)', () => {
  it('the client’s own figure wins; else the n8n figure, with its date', () => {
    const at = Date.UTC(2026, 11, 5, 9, 0);
    expect(reportRuns({ runsPerMonth: 100, n8nRunsPerMonth: 43200, n8nRunsAt: at })).toEqual({ runs: 100, from: 'client', at: null });
    expect(reportRuns({ runsPerMonth: null, n8nRunsPerMonth: 43200, n8nRunsAt: at })).toEqual({ runs: 43200, from: 'n8n', at });
    expect(reportRuns({ runsPerMonth: null, n8nRunsPerMonth: 0, n8nRunsAt: at })).toEqual({ runs: null, from: null, at: null });
    expect(reportRuns({ runsPerMonth: null })).toEqual({ runs: null, from: null, at: null });
    expect(readFromN8n(at, 'UTC')).toBe('Read from n8n executions, 5 Dec');
  });
});

describe('the report saves the runs field only when the client edited it (QA41)', () => {
  it('a figure read from n8n and left alone is never sent as the client’s own runs', () => {
    expect(runsToSave(43200, false, 'n8n')).toEqual({ send: false });
    expect(runsToSave(null, false, 'n8n')).toEqual({ send: false });
    expect(runsToSave(500, true, 'n8n')).toEqual({ send: true, runs: 500 });
    expect(runsToSave(null, true, 'n8n')).toEqual({ invalid: true });
    expect(runsToSave(100, false, 'client')).toEqual({ send: true, runs: 100 });
    expect(runsToSave(null, false, null)).toEqual({ invalid: true });
  });
});

describe('Workflows page: a workflow changed in n8n', () => {
  const row = (o: Partial<WorkflowRow>): WorkflowRow => ({
    id: 'w1', name: 'support-inbox', fileName: 'support-inbox', source: 'n8n', nodes: 5, aiNodes: 3, size: 'M', hotspots: 2,
    price: { USD: 690, EUR: 639, GBP: 529 }, scannedAt: Date.UTC(2026, 11, 1), duplicateOf: null, ...o,
  });

  it('carries the board note and the synced date', () => {
    expect(CHANGED_COPY).toEqual({ text: 'Changed in n8n after the scan.', action: 'Scan again' });
    const [v] = rowsFor([row({ n8nChanged: true, syncedAt: Date.UTC(2026, 11, 5, 9) })], 'USD').shown;
    expect(v!.n8nChanged).toBe(true);
    expect(v!.source).toBe('n8n · synced 5 Dec');
    const [u] = rowsFor([row({ source: 'upload', n8nChanged: true })], 'USD').shown;
    expect(u!.n8nChanged).toBe(false);
    expect(u!.source).toBe('Uploaded 1 Dec');
  });
});
