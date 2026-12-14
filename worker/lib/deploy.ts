// Asks GitHub Actions to rebuild the site after a settings Save (plan 4, Task 6). Fire once per Save or per "Try again":
// nothing here polls. The token, the Authorization header and GitHub's answer body never leave this module: the only
// things stored or returned are the codes `no_token`, `http_<status>` and `network`.
import type { Env } from '../env';
import { publishAdmin } from './bus';

export type DeployState = { version: number; requestedAt: number | null; error: string | null; runsUrl: string };

const WORKFLOW = 'website.yml';
const TIMEOUT_MS = 10_000;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const validRepo = (repo: string) => REPO_RE.test(repo) && !repo.split('/').some((p) => p === '.' || p === '..');

/** Built only from a valid owner/name; '' otherwise. */
const runsUrl = (env: Env) => (validRepo(env.GITHUB_REPO) ? `https://github.com/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}` : '');

type DeployRow = { version: number; deploy_requested_at: number | string | null; deploy_error: string | null };

/** The rebuild state of the latest settings version; null when no version has been saved yet. */
export async function currentDeployState(env: Env): Promise<DeployState | null> {
  const row = await env.DB.prepare('select version, deploy_requested_at, deploy_error from settings_versions order by version desc limit 1').first<DeployRow>();
  if (!row) return null;
  return {
    version: row.version,
    requestedAt: row.deploy_requested_at == null ? null : Number(row.deploy_requested_at),
    error: row.deploy_error,
    runsUrl: runsUrl(env),
  };
}

/** One dispatch attempt: null on success, otherwise the short error code. */
async function dispatch(env: Env): Promise<string | null> {
  if (!env.GITHUB_DEPLOY_TOKEN) return 'no_token';
  if (!validRepo(env.GITHUB_REPO)) return 'bad_repo';
  try {
    const res = await env.OUTBOUND.fetch(`${env.OUTBOUND.github}/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GITHUB_DEPLOY_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'datonum-api',
      },
      body: JSON.stringify({ ref: 'main' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined); // the body is never read, let alone kept
    return res.status === 204 ? null : `http_${res.status}`;
  } catch {
    return 'network';
  }
}

/** Dispatches the website workflow for settings `version` and records the outcome on that version's row. Never throws for a GitHub failure. */
export async function requestSiteDeploy(env: Env, version: number): Promise<DeployState> {
  const error = await dispatch(env);
  const requestedAt = error ? null : Date.now();
  try {
    await env.DB.prepare('update settings_versions set deploy_requested_at = ?, deploy_error = ? where version = ?').bind(requestedAt, error, version).run();
    publishAdmin({ type: 'admin', change: 'settings' });
  } catch {
    // The outcome could not be stored; the caller still gets an answer, with no detail.
    return { version, requestedAt: null, error: 'internal', runsUrl: runsUrl(env) };
  }
  return { version, requestedAt, error, runsUrl: runsUrl(env) };
}
