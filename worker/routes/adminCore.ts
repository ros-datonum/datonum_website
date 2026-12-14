// Admin routes with no feature flag (plan 4): the back office works while FEATURES is empty. Mounted at /api/admin before the
// flagged admin router (worker/routes/admin.ts); a path this router does not match falls through to it. Same guard: anyone
// but an admin address gets 404.
//   GET /settings   -> { settings, savedBy, deploy }   (savedBy: who saved the live version, null before the first Save; deploy: the latest version's rebuild state, null before the first Save)
//   PUT /settings   SettingsInput & { baseVersion } -> 200 { settings, savedBy, deploy } | 400 { error: 'invalid_settings', fields } |
//                   409 settings_changed (baseVersion, the version the form was loaded from, is not the live one: nothing saved; T14) | 413 too_large
//   POST /settings/deploy -> 200 { deploy } (asks for the rebuild again) | 409 no_saved_settings
//   GET /scans?before= -> { rows, next }   the scans and leads list (worker/routes/adminScans.ts)
//   GET /clients?filter=&q=&before=, GET|PATCH /clients/:userId, GET /invoices/:orderId.pdf, GET /credit-notes/:refundId.pdf
//                   -> the clients list and client page (worker/routes/adminClients.ts)
//   GET|POST /leads/:userId/email -> the lead email draft, and its send (worker/lib/leadEmail.ts)
//   GET /counts     -> { orders: { active, needsMe, measuring, done, refunded, all } | null, scans, clients }  (the back office nav and
//                      the orders tabs, from the tab fragments in worker/lib/needsMe.ts;
//                      orders is null while the `orders` feature is off; scans = saved workflows + anonymous scans; clients = paying
//                      clients, the accounts /admin/clients opens on)
import { Hono, type MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { isAdminEmail } from '../lib/admin';
import { orderTabSql, type OrderTab } from '../lib/needsMe';
import { fail, json } from '../lib/http';
import { readJsonBody, TOO_LARGE } from '../lib/jsonBody';
import { currentDeployState, requestSiteDeploy } from '../lib/deploy';
import { currentSavedBy, currentSettings, saveSettings } from '../lib/settings';
import { validateSettings } from '../../src/lib/settings';
import { adminCreditNotePdf, adminInvoicePdf, clientDetail, listClients, PAYING_CLIENT, saveClientNote, recordClientOptOut } from './adminClients';
import { leadEmailDraft, listScans, sendLeadEmailRoute } from './adminScans';

export const adminCore = new Hono<AppEnv>();

/** 404 for everyone but the admin addresses. Only runs for the paths this router defines, so the rest reach the flagged router. */
export const adminOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('user');
  if (!user || !isAdminEmail(c.env, user.email)) return fail(c, 404, 'not_found');
  await next();
};

const MAX_BODY = 32 * 1024;

adminCore.get('/settings', adminOnly, async (c) => json(c, { settings: await currentSettings(c.env), savedBy: await currentSavedBy(c.env), deploy: await currentDeployState(c.env) }));

adminCore.put('/settings', adminOnly, async (c) => {
  const body = await readJsonBody(c.req.raw, MAX_BODY);
  if (body === TOO_LARGE) return fail(c, 413, 'too_large');
  const v = validateSettings(body);
  if (!v.ok) return json(c, { error: 'invalid_settings', fields: v.errors }, 400);
  const settings = await saveSettings(c.env, v.value, c.get('user')!.email, (body as Record<string, unknown>).baseVersion);
  // The save is committed; a rebuild request that fails never undoes it (the answer carries deploy.error).
  const deploy = await requestSiteDeploy(c.env, settings.version);
  return json(c, { settings, savedBy: c.get('user')!.email, deploy });
});

// "Try again": one more dispatch for the latest saved version. Nothing retries on its own.
adminCore.post('/settings/deploy', adminOnly, async (c) => {
  const settings = await currentSettings(c.env);
  if (settings.version === 0) return fail(c, 409, 'no_saved_settings');
  return json(c, { deploy: await requestSiteDeploy(c.env, settings.version) });
});

adminCore.get('/scans', adminOnly, listScans);
adminCore.get('/clients', adminOnly, listClients);
adminCore.get('/clients/:userId', adminOnly, clientDetail);
adminCore.patch('/clients/:userId', adminOnly, saveClientNote);
adminCore.post('/clients/:userId/opt-out', adminOnly, recordClientOptOut);
adminCore.get('/invoices/:file', adminOnly, adminInvoicePdf);
adminCore.get('/credit-notes/:file', adminOnly, adminCreditNotePdf);
adminCore.get('/leads/:userId/email', adminOnly, leadEmailDraft);
adminCore.post('/leads/:userId/email', adminOnly, sendLeadEmailRoute);

type Counts = { active: number; needsMe: number; measuring: number; done: number; refunded: number; all: number };

adminCore.get('/counts', adminOnly, async (c) => {
  const n = async (sql: string) => (await c.env.DB.prepare(sql).first<{ n: number }>())?.n ?? 0;
  let orders: Counts | null = null;
  if (c.env.FEATURES.orders) {
    // The same fragments as the list's tabs (worker/lib/needsMe.ts), so each count equals its tab's length.
    const now = Date.now();
    const keys: [keyof Counts, OrderTab][] = [['active', 'active'], ['needsMe', 'needs_me'], ['measuring', 'measuring'], ['done', 'done'], ['refunded', 'refunded'], ['all', 'all']];
    const row = await c.env.DB.prepare(
      `select ${keys.map(([k, tab]) => `count(*) filter (where ${orderTabSql(tab, 'orders', now)})::int as "${k}"`).join(',\n              ')}
         from orders`,
    ).first<Counts>();
    orders = row ?? { active: 0, needsMe: 0, measuring: 0, done: 0, refunded: 0, all: 0 };
  }
  const scans = (await n('select count(*)::int as n from workflows')) + (await n("select count(*)::int as n from scan_facts where source = 'anonymous'"));
  return json(c, { orders, scans, clients: await n(`select count(*)::int as n from users u where ${PAYING_CLIENT}`) });
});
