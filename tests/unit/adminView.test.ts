import {
  adminChip, adminDateTime, adminDay, adminErrorText, adminNavItems, badgeCount, majorText, moveLabel, moveNeedsNote, orderRowView, parseMajor, parseWhole,
  failedJobText, refundState, rowBefore, statusRail, statusTone, withdrawalReceivedAt, ADMIN_MOVES, ADMIN_NAV, ADMIN_STATUS_LABEL, FIX_RULES, NEEDS_ME_LABEL, ORDER_TABS,
  type AdminCounts, type AdminOrderRow,
} from '../../src/lib/adminView';
import { ALLOWED } from '../../worker/lib/orders';
import { ORDER_STATUSES } from '../../worker/lib/orderStatus';
import { ADMIN_TARGETS } from '../../worker/routes/admin';
import { NEEDS_ME_CODES } from '../../worker/lib/needsMe';
import { RULES } from '../../src/lib/scanner/features';

const counts = (over: Partial<AdminCounts> = {}): AdminCounts => ({
  orders: { active: 4, needsMe: 2, measuring: 1, done: 1, refunded: 1, all: 6 }, scans: 38, clients: 24, ...over,
});

describe('admin nav', () => {
  test('four items in board order; Orders is hidden while the orders feature is off', () => {
    expect(adminNavItems({ orders: true }).map((n) => n.id)).toEqual(['orders', 'scans', 'clients', 'settings']);
    expect(adminNavItems({ orders: false }).map((n) => n.id)).toEqual(['scans', 'clients', 'settings']);
    expect(adminNavItems({ orders: true }).map((n) => n.label)).toEqual(['Orders', 'Scans and leads', 'Clients', 'Settings']);
  });

  test('every item has its own href and Settings has no count', () => {
    expect(new Set(ADMIN_NAV.map((n) => n.href)).size).toBe(ADMIN_NAV.length);
    expect(ADMIN_NAV.find((n) => n.id === 'settings')!.count).toBeUndefined();
  });

  test('badges: active orders (ruling T7-r1), scans, clients; none before the counts load, with the feature off or at zero', () => {
    const by = (id: string) => ADMIN_NAV.find((n) => n.id === id)!;
    expect(badgeCount(by('orders'), counts())).toBe(4);
    expect(badgeCount(by('scans'), counts())).toBe(38);
    expect(badgeCount(by('clients'), counts())).toBe(24);
    expect(badgeCount(by('settings'), counts())).toBeNull();
    expect(badgeCount(by('orders'), null)).toBeNull();
    expect(badgeCount(by('orders'), counts({ orders: null }))).toBeNull();
    expect(badgeCount(by('scans'), counts({ scans: 0 }))).toBeNull();
  });
});

describe('admin chip and dates', () => {
  test('the chip shows the name, else the email, and the back-office line', () => {
    expect(adminChip({ name: ' Ros ', email: 'hello@datonum.com' })).toEqual({ initial: 'R', who: 'Ros', sub: 'Datonum back-office' });
    expect(adminChip({ name: null, email: 'hello@datonum.com' }).who).toBe('hello@datonum.com');
  });

  test('dates are Madrid time', () => {
    const ms = Date.UTC(2026, 11, 4, 23, 5); // 00:05 on 5 Dec in Madrid (UTC+1)
    expect(adminDay(ms)).toBe('5 Dec 2026');
    expect(adminDateTime(ms)).toBe('5 Dec 2026, 00:05');
  });
});

describe('orders (Task 8)', () => {
  test('the allowed moves mirror the server: ALLOWED ∩ ADMIN_TARGETS for every status', () => {
    for (const s of ORDER_STATUSES) {
      expect([...ADMIN_MOVES[s]], s).toEqual(ALLOWED[s].filter((t) => ADMIN_TARGETS.includes(t)));
    }
  });

  test('only delivered → done needs a note, and its button says so', () => {
    expect(moveNeedsNote('delivered', 'done')).toBe(true);
    expect(moveNeedsNote('measuring', 'done')).toBe(false);
    expect(moveLabel('delivered', 'done')).toBe('Close as never live');
    expect(moveLabel('data_requested', 'in_progress')).toBe('Move to In progress');
  });

  test('the fix rules mirror the scanner, every status has a label and a tone', () => {
    expect([...FIX_RULES]).toEqual([...RULES]);
    for (const s of ORDER_STATUSES) {
      expect(ADMIN_STATUS_LABEL[s]).toBeTruthy();
      expect(['ac', 'wn', 'muted', 'err']).toContain(statusTone(s));
    }
    expect(statusTone('refunded')).toBe('err');
    expect(statusTone('measuring')).toBe('wn');
  });

  test('tabs in board order with their count keys; every "needs me" code has words', () => {
    expect(ORDER_TABS.map((t) => t.label)).toEqual(['Active', 'Needs me', 'Measuring', 'Done', 'Refunded', 'All']);
    expect(Object.keys(NEEDS_ME_LABEL).sort()).toEqual([...NEEDS_ME_CODES].sort());
  });

  test('money and whole-number fields', () => {
    expect(parseMajor('84.10')).toBe(8410);
    expect(parseMajor('1,690')).toBe(169000);
    expect(parseMajor('0.5')).toBe(50);
    expect(parseMajor('')).toBeNull();
    expect(parseMajor('-1')).toBeNull();
    expect(parseMajor('1.234')).toBeNull();
    expect(majorText(8410)).toBe('84.10');
    expect(parseWhole('16', 1, 100)).toBe(16);
    expect(parseWhole('0', 1, 100)).toBeNull();
    expect(parseWhole('1.5', 0, 100)).toBeNull();
  });

  test('API errors read as sentences, unknown codes as the generic one', () => {
    expect(adminErrorText('missing_deliverables')).toBe('Upload the fixed workflow and the report first.');
    expect(adminErrorText('something_new')).toBe('That did not work. Try again in a minute.');
  });

  test('a withdrawal received by email is recorded at the end of that Madrid day, or now for today', () => {
    const now = Date.UTC(2026, 11, 14, 10, 0);
    expect(withdrawalReceivedAt('2026-12-14', now)).toBe(now);
    expect(withdrawalReceivedAt('2026-12-10', now)).toBe(Date.UTC(2026, 11, 10, 23, 0) - 1);
  });

  test('a list row: client, workflow or count, sizes, total, due only while work is ahead', () => {
    const row: AdminOrderRow = {
      id: 'o1', number: 1042, status: 'data_requested', currency: 'USD', netMinor: 69000, totalMinor: 69000, createdAt: 1, paidAt: Date.UTC(2026, 11, 2, 9),
      dueDate: '2026-12-09', deliveredAt: null, inputsReceivedAt: null, email: 'ros@acme.io', companyName: 'Acme Automation', lines: 1,
      sizes: ['M'], names: ['support-inbox.json'], needsMe: true, needsMeWhy: ['inputs_in'], claimOpen: false, failedRefund: false, failedJob: false, withdrawalToSettle: false,
    };
    expect(orderRowView(row)).toMatchObject({ number: '#1042', client: 'Acme Automation', sub: 'support-inbox.json', sizes: 'M', amount: '$690', paid: '2 Dec', due: '9 Dec', needs: ['Inputs in, work not started'] });
    expect(orderRowView({ ...row, names: ['a', 'b', 'c'], sizes: ['M', 'custom', 'S'], status: 'done' })).toMatchObject({ sub: '3 workflows', sizes: 'M, Custom, S', due: '—', status: { label: 'Done', tone: 'muted' } });
    expect(rowBefore({ createdAt: 2, number: 1 }, { createdAt: 1, number: 9 })).toBe(true);
    expect(rowBefore({ createdAt: 1, number: 2 }, { createdAt: 1, number: 1 })).toBe(true);
  });

  test('the status rail marks the current status and dates the ones reached', () => {
    const at = Date.UTC(2026, 11, 2, 9);
    const rail = statusRail({ status: 'in_progress', events: [{ at, actor: 'stripe', from: 'pending_payment', to: 'paid', note: null }, { at, actor: 'system', from: 'paid', to: 'data_requested', note: null }, { at, actor: 'admin', from: 'data_requested', to: 'in_progress', note: null }] });
    expect(rail.map((r) => r.label)).toEqual(['Paid', 'Data requested', 'In progress', 'Delivered', 'Measuring', 'Done', 'Refunded']);
    expect(rail.filter((r) => r.current).map((r) => r.status)).toEqual(['in_progress']);
    expect(rail[0]!.date).toBe('2 Dec');
    expect(rail[3]!.date).toBeNull();
    expect(statusRail({ status: 'cancelled', events: [] }).at(-1)!.label).toBe('Cancelled');
  });

  test('a failed job reads kind, what, error class and Madrid time', () => {
    expect(failedJobText({ kind: 'email', what: 'order-delivered', lastError: 'Error', at: Date.UTC(2026, 11, 4, 13, 5) })).toBe('email · order-delivered · Error · 4 Dec 2026, 14:05');
    expect(failedJobText({ kind: 'refund', what: null, lastError: null, at: Date.UTC(2026, 11, 4, 13, 5) })).toBe('refund · Error · 4 Dec 2026, 14:05');
  });

  test('refund states', () => {
    expect(refundState({ steps: {}, finishedAt: null })).toBe('Under way');
    expect(refundState({ steps: { failed: { why: 'stripe-refused' } }, finishedAt: null })).toBe('Failed (stripe-refused)');
    expect(refundState({ steps: {}, finishedAt: Date.UTC(2026, 11, 4, 12) })).toBe('Refunded 4 Dec 2026');
  });
});

import { clientFacts, clientRowView, emailActivityText, totalsText, scanReportText } from '../../src/lib/adminView';
describe('clients view', () => {
  test('totalsText lists currencies, dash for none', () => {
    expect(totalsText({})).toBe('—');
    expect(totalsText({ EUR: 5000, USD: 19900 })).toBe('$199 · €50');
  });
  test('row title falls back company, name, email; marketing label', () => {
    const base = { userId: 'u', email: 'a@b.io', name: null, company: null, createdAt: 0, lastSeenAt: null, paidOrders: 0, paidTotals: {}, marketing: 'none' as const };
    expect(clientRowView(base)).toMatchObject({ title: 'a@b.io', sub: '', lastSeen: '—', marketing: 'No consent' });
    expect(clientRowView({ ...base, company: 'Acme' })).toMatchObject({ title: 'Acme', sub: 'a@b.io' });
  });
  test('report text: ordered wins, null is unknown', () => {
    expect(scanReportText({ reportOpened: true, orderNumber: 3 })).toBe('Ordered #3');
    expect(scanReportText({ reportOpened: null, orderNumber: null })).toBe('Unknown');
  });
  test('facts: private billing and no n8n', () => {
    const d = { user: { id: 'u', email: 'a@b.io', name: 'Ann', company: null, createdAt: 0, lastSeenAt: null, adminNote: '' }, signIn: { providers: ['google'], emailCode: false },
      billing: { kind: 'private', companyName: null, fullName: 'Ann Lee', vatId: null, viesValid: null, city: 'Madrid', country: 'ES' }, n8n: null, spend: null,
      marketing: { state: 'opted_out', canEmail: false, consentAt: null, consentVersion: null, optedOutAt: 1, lastSentAt: null } } as never;
    const f = Object.fromEntries(clientFacts(d).map((x) => [x.key, x.text]));
    expect(f.billing).toBe('Ann Lee · Individual · Madrid, ES');
    expect(f.n8n).toBe('Not connected');
    expect(f.signin).toBe('Google · never seen');
    expect(f.marketing).toBe('Unsubscribed');
    expect(f.activity).toBe('off');
    const labels = clientFacts(d).map((x) => x.label);
    expect(labels.at(-1)).toBe('Email activity');
  });
  test('Email activity: "on since <day>" or "off" (batch 4, item 5)', () => {
    expect(emailActivityText({ on: true, since: Date.UTC(2026, 11, 18, 12) })).toBe('on since 18 Dec 2026');
    expect(emailActivityText({ on: false, since: null })).toBe('off');
    expect(emailActivityText(undefined)).toBe('off');
  });
});
