import type { leadSummary } from './scanner/summary';
import { hubspotUtk } from './consentState';

type Summary = ReturnType<typeof leadSummary>;
type Page = { uri: string; name: string };
/** 'invalid': the email was rejected before sending; 'error': not sent (missing config, network, HubSpot). */
type Result = 'ok' | 'invalid' | 'error';

const ALLOWED = new Set([
  'email', 'firstname', 'company', 'message',
  'scan_workflows', 'scan_ai_nodes', 'scan_sizes', 'scan_rules',
  'scan_request', 'scan_workflows_declared', 'scan_largest_ai_nodes',
]);
const TIMEOUT_MS = 10_000;

/**
 * HubSpot hosts for a portal's data centre (PUBLIC_HUBSPOT_REGION): `na1` (the default) or `eu1`.
 * An EU portal (app-eu1.hubspot.com) takes form submissions on api-eu1.hsforms.com and serves its
 * tracking code from js-eu1.hs-scripts.com.
 */
export function hubspotHosts(region: string | undefined) {
  const eu = (region ?? '').trim().toLowerCase() === 'eu1';
  return {
    forms: eu ? 'https://api-eu1.hsforms.com' : 'https://api.hsforms.com',
    scripts: eu ? 'js-eu1.hs-scripts.com' : 'js.hs-scripts.com',
  };
}

function config() {
  const env = import.meta.env;
  return {
    portal: env.PUBLIC_HUBSPOT_PORTAL_ID as string | undefined,
    scanForm: env.PUBLIC_HUBSPOT_SCAN_FORM as string | undefined,
    customForm: env.PUBLIC_HUBSPOT_CUSTOM_FORM as string | undefined,
    region: env.PUBLIC_HUBSPOT_REGION as string | undefined,
  };
}

/** `hutk` is HubSpot's visitor token; pass it only when marketing cookies are accepted. */
export function buildPayload(fields: Record<string, string>, page: Page, hutk?: string) {
  return {
    fields: Object.entries(fields)
      .filter(([name, value]) => ALLOWED.has(name) && typeof value === 'string' && value.trim() !== '')
      .map(([name, value]) => ({ objectTypeId: '0-1', name, value })),
    context: { pageUri: page.uri, pageName: page.name, ...(hutk ? { hutk } : {}) },
  };
}

const validEmail = (e: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e) && e.split('@').length === 2;

function summaryFields(s: Summary): Record<string, string> {
  return {
    scan_workflows: String(s.workflows),
    scan_ai_nodes: String(s.aiNodes),
    scan_sizes: s.sizes,
    scan_rules: s.rules,
  };
}

async function post(formKind: 'scanForm' | 'customForm', fields: Record<string, string>, page: Page): Promise<Result> {
  const cfg = config();
  const form = cfg[formKind];
  if (!cfg.portal || !form) return 'error';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS); // timer-ok: request timeout, one shot, aborts the form post
  // hubspotUtk() returns nothing unless the visitor accepted marketing cookies.
  const hutk = typeof document !== 'undefined' ? hubspotUtk(document.cookie) : undefined;
  try {
    const res = await fetch(
      `${hubspotHosts(cfg.region).forms}/submissions/v3/integration/submit/${encodeURIComponent(cfg.portal)}/${encodeURIComponent(form)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload(fields, page, hutk)),
        signal: ctrl.signal,
        credentials: 'omit',
      },
    );
    return res.ok ? 'ok' : 'error';
  } catch {
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}

export async function submitScanLead(email: string, summary: Summary | null, page: Page): Promise<Result> {
  if (!validEmail(email)) return 'invalid';
  const fields: Record<string, string> = summary ? { email, ...summaryFields(summary) } : { email, scan_request: 'link' };
  return post('scanForm', fields, page);
}

export async function submitCustomRequest(
  f: { name: string; email: string; company: string; workflows: string; largestAiNodes: string; message: string },
  summary: Summary | null,
): Promise<Result> {
  if (!validEmail(f.email)) return 'invalid';
  const page: Page = {
    uri: typeof location !== 'undefined' ? location.href : '',
    name: 'Custom size request',
  };
  return post('customForm', {
    firstname: f.name,
    email: f.email,
    company: f.company,
    scan_workflows_declared: f.workflows,
    scan_largest_ai_nodes: f.largestAiNodes,
    message: f.message,
    ...(summary ? summaryFields(summary) : {}),
  }, page);
}
