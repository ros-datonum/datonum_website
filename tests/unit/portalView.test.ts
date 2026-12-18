import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { quote as quoteWith } from '../../src/lib/scanner/summary';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import type { ScanResult } from '../../src/lib/scanner/scan';
import type { WorkflowRow } from '../../src/lib/api';
import {
  EMPTY, emptyText, NAV, REPORT, billingDetailsLink, billingPageView, canSelect, dollarsText, n8nEmptyLink, orderBarLink, reportConnectN8n, reportOrderLink, syncN8nLink,
  workflowsSub, navItems, orderLabel, quoteFor, rowsFor, selectionLine, shortDate, toggleLabel,
} from '../../src/lib/portalView';
import { deleteText, dialogText } from '../../src/lib/profileView';
import { FEATURES } from '../../src/config/features';

const T = Date.UTC(2026, 11, 4, 10, 0);
const row = (o: Partial<WorkflowRow> & { id: string }): WorkflowRow => ({
  name: o.id, source: 'upload', fileName: `${o.id}.json`, nodes: 6, aiNodes: 3, size: 'M', hotspots: 4,
  price: { USD: 690, EUR: 639, GBP: 529 }, scannedAt: T, duplicateOf: null, ...o,
});
const m = (id: string) => row({ id });
const s = (id: string) => row({ id, size: 'S', hotspots: 1, price: { USD: 199, EUR: 179, GBP: 149 } });
const quote = (e: Parameters<typeof quoteWith>[0], c: Parameters<typeof quoteWith>[1]) => quoteWith(e, c, DEFAULT_SETTINGS.prices);
const entries = (rows: WorkflowRow[]) => rows.map((r) => ({ name: r.name, result: { size: r.size, hotspots: Array(r.hotspots).fill({}) } as unknown as ScanResult }));

describe('rowsFor', () => {
  test('formats a row: file name, node count, source date, found, size, price in the chosen currency', () => {
    const { shown } = rowsFor([row({ id: 'a', fileName: 'weekly-report.json', nodes: 9, hotspots: 2 })], 'USD');
    expect(shown[0]).toMatchObject({
      id: 'a', name: 'weekly-report.json', nodes: '9 nodes', source: 'Uploaded 4 Dec', found: '2 cost hotspots', size: 'M', price: '$690',
      selectable: true, reportHref: '/account/report?id=a',
    });
    expect(rowsFor([row({ id: 'a' })], 'EUR').shown[0]!.price).toBe('€639');
    expect(rowsFor([row({ id: 'a', nodes: 1, hotspots: 1 })], 'GBP').shown[0]).toMatchObject({ nodes: '1 node', found: '1 cost hotspot', price: '£529' });
  });

  test('a duplicate names the original, cannot be selected and offers its removal', () => {
    const { shown } = rowsFor([row({ id: 'a', fileName: 'support-inbox' }), row({ id: 'b', fileName: 'support-inbox.json', duplicateOf: 'a' })], 'USD');
    expect(shown[1]).toMatchObject({ duplicate: { of: 'support-inbox' }, selectable: false });
    expect(shown[0]!.duplicate).toBeNull();
  });

  test('a duplicate whose original is gone from the list is an ordinary row', () => {
    expect(rowsFor([row({ id: 'b', duplicateOf: 'gone' })], 'USD').shown[0]).toMatchObject({ duplicate: null, selectable: true });
  });

  test('no hotspots: nothing to fix, no price, no checkbox; custom size: custom price', () => {
    const { shown } = rowsFor([row({ id: 'a', hotspots: 0 }), row({ id: 'b', size: 'custom', price: { USD: null, EUR: null, GBP: null } })], 'USD');
    expect(shown[0]).toMatchObject({ found: 'No cost hotspots', price: '—', selectable: false });
    expect(shown[1]).toMatchObject({ size: 'Custom', price: 'Custom', selectable: true });
  });

  test('workflows with no AI nodes go to their own group', () => {
    const { shown, noAi } = rowsFor([m('a'), row({ id: 'b', size: null, aiNodes: 0, hotspots: 0, price: { USD: null, EUR: null, GBP: null } })], 'USD');
    expect(shown.map((r) => r.id)).toEqual(['a']);
    expect(noAi.map((r) => r.id)).toEqual(['b']);
    expect(noAi[0]).toMatchObject({ found: 'No AI nodes', selectable: false });
  });

  test('a currency without a price falls back to USD', () => {
    expect(rowsFor([row({ id: 'a', price: { USD: 199, EUR: null, GBP: null } })], 'EUR').shown[0]!.price).toBe('$199');
  });
});

describe('selectionLine', () => {
  test('2 workflows: the board line', () => {
    expect(selectionLine(2, quote(entries([m('a'), m('b')]), 'USD'), 'USD')).toBe('2 selected · $1,380');
  });
  test('3 workflows: list prices, nothing taken off', () => {
    const q = quote(entries([m('a'), m('b'), m('c')]), 'USD');
    expect(q.total).toBe(2070);
    expect(selectionLine(3, q, 'USD')).toBe('3 selected · $2,070');
  });
  test('5 workflows: still list prices', () => {
    const q = quote(entries([m('a'), m('b'), m('c'), s('d'), s('e')]), 'USD');
    expect(selectionLine(5, q, 'USD')).toBe('5 selected · $2,468');
  });
  test('1 workflow and a custom-size workflow', () => {
    expect(selectionLine(1, quote(entries([s('a')]), 'USD'), 'USD')).toBe('1 selected · $199');
    const custom = row({ id: 'c', size: 'custom', price: { USD: null, EUR: null, GBP: null } });
    expect(selectionLine(2, quote(entries([m('a'), custom]), 'USD'), 'USD')).toBe('2 selected · $690 + custom quote');
    expect(selectionLine(1, quote(entries([custom]), 'USD'), 'USD')).toBe('1 selected · custom quote');
  });
  test('in euros', () => {
    expect(selectionLine(2, quote(entries([m('a'), m('b')]), 'EUR'), 'EUR')).toBe('2 selected · €1,278');
  });
});

describe('orderLabel and quoteFor', () => {
  test('button label', () => {
    expect(orderLabel(2, quote(entries([m('a'), m('b')]), 'USD'), 'USD')).toBe('Order 2 fixes · $1,380');
    expect(orderLabel(1, quote(entries([m('a')]), 'USD'), 'USD')).toBe('Order 1 fix · $690');
  });
  test('quoteFor prices the selected rows', () => {
    expect(quoteFor([m('a'), s('b')], 'USD').total).toBe(889);
    // The rows' own prices (the API's live settings), not the build's.
    expect(quoteFor([row({ id: 'x', size: 'S', hotspots: 1, price: { USD: 249, EUR: null, GBP: null } })], 'USD').total).toBe(249);
    expect(quoteFor([row({ id: 'y', hotspots: 0 })], 'USD').lines[0]!.price).toBeNull();
  });
});

describe('copy and navigation', () => {
  test('empty states: Portal-Empty copy, verbatim', () => {
    expect(EMPTY.workflows).toMatchObject({ title: 'No workflows yet', text: 'Upload a workflow export, or connect n8n and we pull them in. Each one gets a free scan.' });
    expect(EMPTY.orders).toMatchObject({ title: 'No orders yet', text: 'When you order a fix, you follow it here: from payment to the saving on your invoice.', action: 'Go to workflows' });
    expect(EMPTY.billing).toMatchObject({ title: 'No invoices yet', text: 'Invoices appear here after your first payment. Add your company details now so they come out right.', action: 'Add billing details' });
  });
  test('no-AI toggle', () => {
    expect(toggleLabel(2, false)).toBe('Show 2 workflows with no AI nodes');
    expect(toggleLabel(1, false)).toBe('Show 1 workflow with no AI nodes');
    expect(toggleLabel(2, true)).toBe('Hide 2 workflows with no AI nodes');
  });
  test('short dates', () => {
    expect(shortDate(T)).toBe('4 Dec');
    expect(shortDate(Date.UTC(2026, 0, 31))).toBe('31 Jan');
  });
  test('nav hides n8n while its flag is off and keeps the board order', () => {
    expect(FEATURES).toEqual({ orders: false, billing: false, n8n: false });
    expect(NAV.map((n) => n.label)).toEqual(['Workflows', 'Orders', 'Invoices and billing', 'n8n connection', 'Profile']);
    expect(navItems({ ...FEATURES }).map((n) => n.label)).toEqual(['Workflows', 'Orders', 'Invoices and billing', 'Profile']);
    expect(navItems({ ...FEATURES, n8n: true }).map((n) => n.label)).toContain('n8n connection');
  });
  test('selection is off until ordering is on (Ruling W)', () => {
    expect(canSelect()).toBe(false);
    expect(canSelect({ orders: false })).toBe(false);
    expect(canSelect({ orders: true })).toBe(true);
    expect(workflowsSub({ orders: false, n8n: false })).toBe('The workflows you uploaded.');
    expect(workflowsSub({ orders: false, n8n: true })).toBe('From your n8n and from uploads.');
    expect(workflowsSub({ orders: true, n8n: false })).toBe('The workflows you uploaded. Select several to order the fixes together.');
    expect(workflowsSub({ orders: true, n8n: true })).toBe('From your n8n and from uploads. Select several to order the fixes together.');
    expect(workflowsSub({ ...FEATURES, n8n: false })).not.toMatch(/n8n/);
    expect(workflowsSub()).toBe(workflowsSub({ ...FEATURES }));
  });
});

describe('empty-state copy follows FEATURES (Ruling AK)', () => {
  it('no n8n on the Workflows empty state while n8n is off, the board text once it is on', () => {
    const off = emptyText('workflows', { orders: false, billing: false, n8n: false });
    expect(off).toBe('Upload a workflow export. Each one gets a free scan.');
    expect(off).not.toMatch(/n8n/i);
    expect(emptyText('workflows', { orders: false, billing: false, n8n: true })).toBe(EMPTY.workflows.text);
  });
  it('no "add your company details" on the invoices empty state while billing is off, the board text once it is on', () => {
    const off = emptyText('billing', { orders: false, billing: false, n8n: false });
    expect(off).toBe('Invoices appear here after your first payment.');
    expect(off).not.toMatch(/company details/i);
    expect(emptyText('billing', { orders: false, billing: true, n8n: false })).toBe(EMPTY.billing.text);
  });
  it('the orders text does not depend on a feature, and the default is today\'s FEATURES', () => {
    expect(emptyText('orders', { orders: false, billing: false, n8n: false })).toBe(EMPTY.orders.text);
    expect(emptyText('workflows')).toBe(emptyText('workflows', { ...FEATURES }));
    expect(emptyText('billing')).toBe(emptyText('billing', { ...FEATURES }));
  });
});

// The portal e2e build has every flag on (P12), so what the pages show with a flag off is checked here, with FEATURES injected.
describe('feature-off states with FEATURES injected (P12)', () => {
  const OFF = { orders: false, billing: false, n8n: false } as const;
  const ON = { orders: true, billing: true, n8n: true } as const;
  const q = quote(entries([m('a'), s('b')]), 'USD');
  test('Workflows page: no Connect n8n, no Sync n8n, no n8n nav item, no order button while their flags are off', () => {
    expect(n8nEmptyLink(OFF)).toBeNull();
    expect(syncN8nLink(OFF)).toBeNull();
    expect(navItems(OFF).map((n) => n.label)).not.toContain('n8n connection');
    expect(orderBarLink(2, q, 'USD', OFF)).toBeNull();
    expect(canSelect(OFF)).toBe(false);
    expect(workflowsSub(OFF)).toBe('The workflows you uploaded.');
    expect(emptyText('workflows', OFF)).not.toMatch(/n8n/i);
  });
  test('Workflows page with the flags on: the board links', () => {
    expect(n8nEmptyLink(ON)).toEqual({ href: '/account/n8n', label: EMPTY.workflows.second });
    expect(syncN8nLink(ON)).toEqual({ href: '/account/n8n', label: 'Sync n8n' });
    expect(orderBarLink(2, q, 'USD', ON)).toEqual({ href: '/account/orders', label: orderLabel(2, q, 'USD') });
    expect(orderBarLink(2, q, 'USD', ON)!.label).toMatch(/^Order 2 fix/);
  });
  test('Invoices page view (P37): with billing off it is the plan-2 empty state and has no form; with it on, the form and the board text', () => {
    const off = billingPageView(OFF);
    expect(off.form).toBe(false);
    expect(off.empty).toEqual({ title: 'No invoices yet', text: 'Invoices appear here after your first payment.', link: null });
    const on = billingPageView(ON);
    expect(on.form).toBe(true);
    expect(on.empty).toEqual({ title: 'No invoices yet', text: EMPTY.billing.text, link: { href: '#billing-details', label: 'Add billing details' } });
    // The build's own flags are off in shipped config.
    expect(billingPageView().form).toBe(false);
  });
  test('Invoices page: no "Add billing details" while billing is off', () => {
    expect(billingDetailsLink(OFF)).toBeNull();
    expect(billingDetailsLink(ON)).toEqual({ href: '#billing-details', label: 'Add billing details' });
    expect(emptyText('billing', OFF)).toBe('Invoices appear here after your first payment.');
  });
  test('Report page: no Order fix and no Connect n8n while their flags are off; the dollars text without n8n', () => {
    expect(reportOrderLink('$690', OFF)).toBeNull();
    expect(reportConnectN8n(OFF)).toBeNull();
    expect(dollarsText(OFF)).toBe(REPORT.dollarsTextNoN8n);
    expect(reportOrderLink('$690', ON)).toEqual({ href: '/account/orders', label: 'Order fix · $690' });
    expect(reportConnectN8n(ON)).toEqual({ href: '/account/n8n', label: 'Connect n8n' });
    expect(dollarsText(ON)).toBe(REPORT.dollarsText);
  });
  test('Profile page: the delete copy names the n8n connection only while n8n is on', () => {
    expect(deleteText(OFF)).toBe('Removes your scans and reports. Invoices stay on file, as tax law requires.');
    expect(dialogText(OFF)).not.toMatch(/n8n/);
    expect(deleteText(ON)).toMatch(/n8n connection/);
    expect(dialogText(ON)).toMatch(/n8n connection/);
  });
  test('the defaults follow today\'s FEATURES (all off)', () => {
    expect(n8nEmptyLink()).toBe(n8nEmptyLink({ ...FEATURES }));
    expect(reportOrderLink('$1')).toBe(reportOrderLink('$1', { ...FEATURES }));
    expect(billingDetailsLink()).toBeNull();
    expect(deleteText()).toBe(deleteText({ ...FEATURES }));
  });
});

describe('one primary button per view (Workflows page)', () => {
  test('the header\'s Upload files is secondary, like Sync n8n; the selection bar\'s order button stays the primary', () => {
    const page = readFileSync('src/pages/account/index.astro', 'utf8');
    const head = page.slice(page.indexOf('data-head-acts'), page.indexOf('</div>', page.indexOf('data-head-acts')));
    expect(head).toMatch(/<button type="button" class="btn btnq" data-upload>/);
    expect(head).not.toMatch(/class="[^"]*\bbp\b/);
    const island = readFileSync('src/islands/Portal.ts', 'utf8');
    expect(island).toMatch(/class="btn bp" data-order/);
  });
});
