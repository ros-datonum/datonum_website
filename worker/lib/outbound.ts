// Outbound HTTP for Stripe, Holded, VIES and GitHub (P43): routes and jobs call `env.OUTBOUND.fetch` with these base URLs and
// nothing else. The test-only `*_API_URL` overrides (the portal e2e stub server) apply only when TEST_HOOKS is exactly '1'.
import type { Env } from '../env';

export const OUTBOUND_DEFAULTS = {
  stripe: 'https://api.stripe.com',
  holded: 'https://api.holded.com',
  vies: 'https://ec.europa.eu/taxation_customs/vies/rest-api',
  github: 'https://api.github.com',
} as const;

export function outboundConfig(source: Record<string, string | undefined>): Env['OUTBOUND'] {
  const test = source.TEST_HOOKS === '1';
  const pick = (name: string, fallback: string) => {
    const v = test ? source[name]?.trim() : '';
    return v ? v.replace(/\/+$/, '') : fallback;
  };
  return {
    stripe: pick('STRIPE_API_URL', OUTBOUND_DEFAULTS.stripe),
    holded: pick('HOLDED_API_URL', OUTBOUND_DEFAULTS.holded),
    vies: pick('VIES_API_URL', OUTBOUND_DEFAULTS.vies),
    github: pick('GITHUB_API_URL', OUTBOUND_DEFAULTS.github),
    // Looked up at call time, so a test can replace globalThis.fetch.
    fetch: (input, init) => globalThis.fetch(input, init),
  };
}
