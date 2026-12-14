// Plan 4, Task 6: Save asks GitHub Actions for a site rebuild; a failed request never fails the Save.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, NO_NETWORK } from './env';
import { call } from './helpers';
import { admin as adminSession } from './orderSetup';
import { currentSettings, resetSettingsCache } from '../../worker/lib/settings';
import { DEFAULT_SETTINGS, type SettingsInput } from '../../src/lib/settings';

type Body = Record<string, any>;
const TOKEN = 'ghp_secret_token_value_123';
const base = (): SettingsInput => {
  const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...rest } = structuredClone(DEFAULT_SETTINGS);
  return rest;
};

/** A Save body: the defaults and the live version they were loaded from (T14). */
const saveBody = async () => ({ ...base(), baseVersion: (await currentSettings(env)).version });

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
let seen: Seen[] = [];
let answer: () => Response | Promise<Response> = () => new Response(null, { status: 204 });
const original = { ...env.OUTBOUND };
const logs: string[] = [];

beforeEach(async () => {
  env.FEATURES = { orders: false, billing: false, n8n: false };
  await env.DB.exec('truncate settings_versions restart identity');
  resetSettingsCache();
  seen = [];
  answer = () => new Response(null, { status: 204 });
  env.GITHUB_DEPLOY_TOKEN = TOKEN;
  env.GITHUB_REPO = 'ros-datonum/datonum_website';
  env.OUTBOUND = {
    ...NO_NETWORK,
    github: 'http://github.stub',
    fetch: async (input, init) => {
      seen.push({ url: String(input), method: String(init?.method), headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body) });
      return answer();
    },
  };
  logs.length = 0;
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.map(String).join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
  env.OUTBOUND = original;
  env.GITHUB_DEPLOY_TOKEN = '';
});

const put = async () => {
  const a = await adminSession();
  const res = await call('PUT', '/api/admin/settings', await saveBody(), a.cookie);
  return { a, res, body: (await res.json()) as Body };
};

describe('Save requests a site rebuild', () => {
  it('PUT dispatches website.yml once on main with the bearer token and records the request time', async () => {
    const { res, body } = await put();
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://github.stub/repos/ros-datonum/datonum_website/actions/workflows/website.yml/dispatches');
    expect(seen[0].method).toBe('POST');
    expect(JSON.parse(seen[0].body)).toEqual({ ref: 'main' });
    expect(seen[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0].headers.Accept).toBe('application/vnd.github+json');
    expect(seen[0].headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(body.deploy).toMatchObject({ version: 1, error: null, runsUrl: 'https://github.com/ros-datonum/datonum_website/actions/workflows/website.yml' });
    expect(body.deploy.requestedAt).toBeGreaterThan(0);
    const row = await env.DB.prepare('select deploy_requested_at, deploy_error from settings_versions where version = 1').first<Body>();
    expect(Number(row!.deploy_requested_at)).toBe(body.deploy.requestedAt);
    expect(row!.deploy_error).toBeNull();
  });

  it('GET returns the latest version\'s deploy state', async () => {
    const { a, body } = await put();
    const got = (await (await call('GET', '/api/admin/settings', undefined, a.cookie)).json()) as Body;
    expect(got.deploy).toEqual(body.deploy);
  });

  it('a 401 from GitHub: the Save still answers 200 with deploy.error http_401, and the new settings are already served', async () => {
    answer = () => new Response(JSON.stringify({ message: 'Bad credentials secret-body' }), { status: 401 });
    const { res, body } = await put();
    expect(res.status).toBe(200);
    expect(body.deploy).toMatchObject({ error: 'http_401', requestedAt: null });
    expect(body.settings.version).toBe(1);
    expect(((await (await call('GET', '/api/settings')).json()) as Body).version).toBe(1);
  });

  it('a network failure becomes the code network', async () => {
    answer = () => { throw new Error(`connect failed ${TOKEN}`); };
    const { res, body } = await put();
    expect(res.status).toBe(200);
    expect(body.deploy.error).toBe('network');
  });

  it('no token: no_token, and GitHub is not called', async () => {
    env.GITHUB_DEPLOY_TOKEN = '';
    const { res, body } = await put();
    expect(res.status).toBe(200);
    expect(body.deploy.error).toBe('no_token');
    expect(seen).toHaveLength(0);
  });

  it('"Try again" dispatches once more and clears the error; nothing retries on its own', async () => {
    answer = () => new Response('nope', { status: 403 });
    const { a, body } = await put();
    expect(body.deploy.error).toBe('http_403');
    expect(seen).toHaveLength(1);
    answer = () => new Response(null, { status: 204 });
    const res = await call('POST', '/api/admin/settings/deploy', undefined, a.cookie);
    expect(res.status).toBe(200);
    const again = ((await res.json()) as Body).deploy;
    expect(again).toMatchObject({ version: 1, error: null });
    expect(again.requestedAt).toBeGreaterThan(0);
    expect(seen).toHaveLength(2);
    const row = await env.DB.prepare('select deploy_error from settings_versions where version = 1').first<Body>();
    expect(row!.deploy_error).toBeNull();
  });

  it('retry before any Save answers 409; non-admins get 404', async () => {
    const a = await adminSession();
    expect((await call('POST', '/api/admin/settings/deploy', undefined, a.cookie)).status).toBe(409);
    expect((await call('POST', '/api/admin/settings/deploy')).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('the token, the header and GitHub\'s body never appear in a response or a log line', async () => {
    const texts: string[] = [];
    answer = () => new Response(JSON.stringify({ message: 'secret-body', echo: `Bearer ${TOKEN}` }), { status: 500 });
    const a = await adminSession();
    for (const [m, p, b] of [['PUT', '/api/admin/settings', await saveBody()], ['GET', '/api/admin/settings', undefined], ['POST', '/api/admin/settings/deploy', undefined]] as const) {
      texts.push(await (await call(m, p, b, a.cookie)).text());
    }
    answer = () => { throw new Error(`boom ${TOKEN}`); };
    texts.push(await (await call('POST', '/api/admin/settings/deploy', undefined, a.cookie)).text());
    const all = [...texts, ...logs, JSON.stringify(await env.DB.prepare('select deploy_error from settings_versions').all())].join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('secret-body');
    expect(all).not.toContain('Bearer');
  });

  it.each(['x/../../foo', 'a/b?x=1', 'a/b#c', 'a/b/c', '../b', 'a/..', '', 'a b/c'])('a bad GITHUB_REPO (%j): bad_repo, no request, no runs link', async (repo) => {
    env.GITHUB_REPO = repo;
    const { res, body } = await put();
    expect(res.status).toBe(200);
    expect(body.deploy).toMatchObject({ error: 'bad_repo', requestedAt: null, runsUrl: '' });
    expect(seen).toHaveLength(0);
  });

  it('a failed database write after the dispatch: error internal, no detail, on PUT and on retry', async () => {
    const a = await adminSession();
    const real = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('update settings_versions set deploy_requested_at')) throw new Error(`db down ${TOKEN}`);
      return real(sql);
    }) as never);
    const put1 = await call('PUT', '/api/admin/settings', await saveBody(), a.cookie);
    expect(put1.status).toBe(200);
    expect(((await put1.json()) as Body).deploy).toMatchObject({ error: 'internal', requestedAt: null });
    const retry = await call('POST', '/api/admin/settings/deploy', undefined, a.cookie);
    expect(retry.status).toBe(200);
    const text = await retry.text();
    expect(JSON.parse(text).deploy.error).toBe('internal');
    expect(text + logs.join('\n')).not.toContain(TOKEN);
  });
});
