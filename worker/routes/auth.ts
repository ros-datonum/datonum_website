import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { isAdminEmail } from '../lib/admin';
import { issueCode, normalizeEmail, timingSafeEqual, verifyCode } from '../lib/codes';
import { publishAdmin } from '../lib/bus';
import { recordEvent } from '../lib/facts';
import { fail, json } from '../lib/http';
import {
  beginAuthorization,
  clearOauthCookie,
  clearPendingCookie,
  completePending,
  createPending,
  errorPage,
  exchangeCode,
  isConfigured,
  oauthErrorCode,
  isProvider,
  linkIdentity,
  openState,
  OAUTH_COOKIE,
  pendingCookie,
  PENDING_COOKIE,
  readCookie,
  safeReturn,
} from '../lib/oauth';
import { clearCookie, destroySession, replaceSession, requireUser } from '../lib/session';
import { findOrCreateUser, findUserById } from '../lib/users';
import { CONSENT_VERSION, setConsent } from '../lib/marketing';

/**
 * A new account's marketing consent (plan 4, Task 11): recorded when the visitor ticked the box; otherwise the plain
 * `client` event. One admin event either way (setConsent publishes it). An existing account is never changed here.
 */
async function announceNewAccount(env: AppEnv['Bindings'], userId: string, marketing: boolean): Promise<void> {
  if (marketing) await setConsent(env.DB, userId, CONSENT_VERSION, Date.now());
  else publishAdmin({ type: 'admin', change: 'client', userId });
}

export const auth = new Hono<AppEnv>();

async function body(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
}

auth.post('/code', async (c) => {
  const b = await body(c);
  const email = normalizeEmail(b.email);
  if (!email) return fail(c, 400, 'bad_email');
  // Only sign-in is public; change-email codes are issued by the signed-in account route (Task 9).
  if (b.purpose !== 'sign-in') return fail(c, 400, 'bad_purpose');
  const ip = c.req.header('cf-connecting-ip') ?? '';
  const res = await issueCode(c.env, email, 'sign-in', ip);
  if (res.ok) {
    await recordEvent(c.env, { kind: 'code_requested', userId: null, props: { purpose: 'sign-in' } });
    return json(c, { resendAfter: res.resendAfter }, 202);
  }
  if (res.reason === 'too_many') {
    c.header('Retry-After', String(res.retryAfter));
    return json(c, { error: 'too_many', retryAfter: res.retryAfter }, 429);
  }
  return fail(c, 502, 'mail_failed');
});

auth.post('/verify', async (c) => {
  const b = await body(c);
  const email = normalizeEmail(b.email);
  if (!email || typeof b.code !== 'string') return fail(c, 400, 'wrong_code');
  const result = await verifyCode(c.env, email, 'sign-in', b.code);
  if (result !== 'ok') return fail(c, 400, result);

  const found = await findOrCreateUser(c.env, email);
  if (!found) return fail(c, 500, 'server_error');
  const { user, created } = found;
  // A provider sign-in this browser started with an unconfirmed email links now that the email is confirmed.
  let pendingMarketing = false;
  if (readCookie(c.req.raw, PENDING_COOKIE)) {
    pendingMarketing = (await completePending(c.env, c.req.raw, email, user.id)).marketing;
    c.header('Set-Cookie', clearPendingCookie(), { append: true });
  }

  c.header('Set-Cookie', await replaceSession(c.env, user.id, c.req.raw), { append: true });
  await recordEvent(c.env, { kind: 'code_confirmed', userId: user.id, props: { created } });
  // The box on the scan step or the sign-in page (`marketing: true`), or the one ticked before an unverified provider sign-in.
  if (created) await announceNewAccount(c.env, user.id, b.marketing === true || pendingMarketing);
  return json(c, { user: { id: user.id, email: user.email, name: user.name, company: user.company }, created });
});

auth.post('/sign-out', async (c) => {
  // destroySession also ends this session's open streams (endSessions(userId, hash)); the account's other sessions stay.
  await destroySession(c.env, c.req.raw);
  c.header('Set-Cookie', clearCookie());
  return c.body(null, 204);
});

// `isAdmin` lets the back office tell "Page not found" from the shell without a request to /api/admin (plan 4).
auth.get('/me', requireUser(), (c) => {
  const user = c.get('user')!;
  return json(c, { user, isAdmin: isAdminEmail(c.env, user.email) });
});

// ---- Google and Microsoft ------------------------------------------------------------------

auth.get('/:provider/start', async (c) => {
  const provider = c.req.param('provider');
  if (!isProvider(provider)) return fail(c, 404, 'not_found');
  if (!isConfigured(c.env, provider)) return errorPage(c, 503);
  const link = c.req.query('link') === '1';
  const user = c.get('user');
  if (link && !user) return c.redirect(`/sign-in?return=${encodeURIComponent('/account')}`, 302);
  const returnPath = safeReturn(c.req.query('return'));
  // `mc=1`: the marketing box next to the provider buttons was ticked; sealed in the state, applied if the account is new.
  const marketing = c.req.query('mc') === '1';
  const { url, cookie } = await beginAuthorization(c.env, provider, { returnPath, link, userId: user?.id ?? null, marketing });
  c.header('Set-Cookie', cookie, { append: true });
  return c.redirect(url, 302);
});

auth.get('/:provider/callback', async (c) => {
  const provider = c.req.param('provider');
  if (!isProvider(provider)) return fail(c, 404, 'not_found');
  // The cookie is single use whatever happens next.
  c.header('Set-Cookie', clearOauthCookie(), { append: true });

  // Every failure logs one line with the provider and a fixed reason; never a code, state, token, email, secret or body.
  const failed = (reason: string) => {
    console.error('oauth callback failed', provider, reason);
    return errorPage(c);
  };
  const st = await openState(c.env, readCookie(c.req.raw, OAUTH_COOKIE), provider);
  const code = c.req.query('code');
  const state = c.req.query('state');
  const providerError = c.req.query('error');
  if (providerError !== undefined) return failed(`provider_error:${oauthErrorCode(providerError)}`);
  if (!st || !state || !timingSafeEqual(state, st.s)) return failed('state_invalid');
  // No code and no error: the provider sent nothing usable.
  if (!code) return failed('provider_error');

  const session = c.get('user');
  if (st.l && (!session || session.id !== st.u)) return failed('link_mismatch');

  const exchanged = await exchangeCode(c.env, provider, code, st.v);
  if ('reason' in exchanged) return failed(exchanged.reason);
  const { claims } = exchanged;

  // Linking: the signed-in user proves they control this provider account.
  if (st.l) {
    const r = await linkIdentity(c.env, provider, claims.subject, session!.id, claims.email);
    if (r !== 'ok') return c.redirect(`/account/profile?error=${r === 'in_use' ? 'identity_in_use' : 'identity_exists'}`, 302);
    return c.redirect(st.r, 302);
  }

  // Signing in: a known identity wins whatever its email says now.
  const known = await c.env.DB.prepare('select user_id from identities where provider = ? and subject = ?')
    .bind(provider, claims.subject)
    .first<{ user_id: string }>();
  let userId = known?.user_id ?? null;
  let user = userId ? await findUserById(c.env, userId) : null;
  let created = false;

  if (!user) {
    if (!claims.email) return failed('no_email');
    if (!claims.emailVerified) {
      // Never sign in or create an account from an address the provider did not vouch for: confirm it by email code first.
      const token = await createPending(c.env, provider, claims.subject, claims.email, st.m === true);
      c.header('Set-Cookie', pendingCookie(token), { append: true });
      const ret = st.r === '/account' ? '' : `&return=${encodeURIComponent(st.r)}`;
      return c.redirect(`/sign-in?email=${encodeURIComponent(claims.email)}&verify=1${ret}`, 302);
    }
    const found = await findOrCreateUser(c.env, claims.email);
    if (!found) return failed('user_create_failed');
    user = found.user;
    created = found.created;
    // 'exists' (this user already has another account of this provider) still signs in: the email is verified.
    if ((await linkIdentity(c.env, provider, claims.subject, user.id, claims.email)) === 'in_use') return failed('identity_in_use');
  }

  c.header('Set-Cookie', await replaceSession(c.env, user.id, c.req.raw), { append: true });
  await recordEvent(c.env, { kind: 'provider_signed_in', userId: user.id, props: { provider, created } });
  if (created) await announceNewAccount(c.env, user.id, st.m === true);
  return c.redirect(st.r, 302);
});
