// Reads the visitor's cookie choice from the consent cookie that vanilla-cookieconsent writes
// (src/scripts/consent.ts). Pure functions over a `document.cookie` string, so the HubSpot form
// code can check consent without loading the banner library, and unit tests can pass a string.

export const CONSENT_COOKIE = 'cc_cookie';
export type ConsentCategory = 'necessary' | 'analytics' | 'marketing';

export function readCookie(cookies: string, name: string): string | undefined {
  for (const part of cookies.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** The categories the visitor accepted; empty when there is no valid choice yet. */
export function acceptedCategories(cookies: string): ConsentCategory[] {
  const raw = readCookie(cookies, CONSENT_COOKIE);
  if (!raw) return [];
  for (const text of [raw, safeDecode(raw)]) {
    try {
      const value = JSON.parse(text);
      if (Array.isArray(value?.categories)) return value.categories.filter((c: unknown) => typeof c === 'string');
    } catch {
      // try the next spelling
    }
  }
  return [];
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * HubSpot's visitor token (the hubspotutk cookie), only when marketing cookies are accepted.
 * Sent as `context.hutk` with a form submission so HubSpot links earlier visits to the contact.
 */
export function hubspotUtk(cookies: string): string | undefined {
  if (!acceptedCategories(cookies).includes('marketing')) return undefined;
  const utk = readCookie(cookies, 'hubspotutk');
  return utk && /^[A-Za-z0-9]+$/.test(utk) ? utk : undefined;
}
