import { adminChip, adminDateTime, adminDay, adminNavItems, badgeCount, ADMIN_NAV, type AdminCounts } from '../../src/lib/adminView';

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

  test('badges: all orders, scans, clients; none before the counts load, with the feature off or at zero', () => {
    const by = (id: string) => ADMIN_NAV.find((n) => n.id === id)!;
    expect(badgeCount(by('orders'), counts())).toBe(6);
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
