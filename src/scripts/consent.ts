// Cookie consent (vanilla-cookieconsent 3.1.0, bundled from npm), started from Base.astro.
// - necessary: always on. Theme and currency in browser storage, and the consent cookie itself.
//   Umami's basic page counts (script.js) are cookieless and run outside this banner.
// - analytics: the Umami session recorder (PUBLIC_UMAMI_RECORDER_SRC).
// - marketing: the HubSpot tracking code (PUBLIC_HUBSPOT_PORTAL_ID) and the LinkedIn Insight Tag
//   (PUBLIC_LINKEDIN_PARTNER_ID).
// Gated scripts render in Base.astro as type="text/plain" data-category="…"; the library runs each
// one only after its category is accepted. The HubSpot form code reads the same cookie
// (src/lib/consentState.ts) and sends the hubspotutk token only with marketing consent.
// The library hides itself from bots and automated browsers (hideFromBots, navigator.webdriver):
// for them nothing runs and no banner shows. The e2e tests clear navigator.webdriver to see it.
import * as CookieConsent from 'vanilla-cookieconsent';
import consentStylesheetUrl from '../styles/consent.css?url';
import { CONSENT_COOKIE } from '../lib/consentState';

// Bump when the category list or what a category covers changes: everyone is asked again.
const CONSENT_REVISION = 0;
const CONSENT_LIFETIME_DAYS = 365;
// Empty element at the start of <body> (Base.astro): mounting the banner there makes it the
// first Tab stop instead of the last.
const CONSENT_ROOT_SELECTOR = '#consent-root';
// The library traps Tab inside the consent bar as if it were a modal, with a keydown listener on
// its own container. The bar is non-modal, so Tab must be able to leave it (WCAG 2.1.2): a capture
// listener on <body> runs first and keeps Tab events from inside the bar away from that listener,
// and the browser moves focus as usual. The preferences dialog is modal and keeps its focus trap.
// Re-test after a vanilla-cookieconsent upgrade (pinned in package.json).
const CONSENT_BAR_SELECTOR = '#cc-main .cm';

// First-party cookies the gated scripts set, removed when their category is withdrawn.
// Third-party LinkedIn cookies (linkedin.com) cannot be removed from this domain.
const MARKETING_COOKIES = ['__hstc', 'hubspotutk', '__hssrc', '__hssc', 'li_fat_id', 'li_sugr'];
// Local storage the Insight Tag can write on this domain. autoClear removes cookies only.
const MARKETING_LOCAL_STORAGE = ['li_adsId'];

function clearMarketingStorageWithoutConsent(): void {
  if (CookieConsent.acceptedCategory('marketing')) return;
  try {
    for (const key of MARKETING_LOCAL_STORAGE) localStorage.removeItem(key);
  } catch {
    // Storage is blocked in this browser, so there is nothing stored to remove.
  }
}

// The banner styles load asynchronously so they never delay the first paint. A failed load still
// resolves: an unstyled banner is better than no way to give or refuse consent.
function loadConsentStylesheet(): Promise<void> {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = consentStylesheetUrl;
  const settled = new Promise<void>((resolve) => {
    link.onload = () => resolve();
    link.onerror = () => resolve();
  });
  document.head.append(link);
  return settled;
}

function releaseFocusFromConsentBar(event: KeyboardEvent): void {
  const inBar = event.target instanceof Element && event.target.closest(CONSENT_BAR_SELECTOR) !== null;
  if (event.key === 'Tab' && inBar) event.stopPropagation();
}

export async function startConsentBanner(): Promise<void> {
  document.body.addEventListener('keydown', releaseFocusFromConsentBar, { capture: true });
  await loadConsentStylesheet();
  await CookieConsent.run({
    root: CONSENT_ROOT_SELECTOR,
    revision: CONSENT_REVISION,
    cookie: { name: CONSENT_COOKIE, expiresAfterDays: CONSENT_LIFETIME_DAYS },
    guiOptions: {
      consentModal: { layout: 'bar inline', position: 'bottom', equalWeightButtons: true, flipButtons: false },
      preferencesModal: { layout: 'box', equalWeightButtons: true, flipButtons: false },
    },
    categories: {
      necessary: { enabled: true, readOnly: true },
      analytics: { autoClear: { cookies: [], reloadPage: true } },
      marketing: { autoClear: { cookies: MARKETING_COOKIES.map((name) => ({ name })), reloadPage: true } },
    },
    onFirstConsent: clearMarketingStorageWithoutConsent,
    onChange: clearMarketingStorageWithoutConsent,
    language: {
      default: 'en',
      translations: {
        en: {
          consentModal: {
            title: 'Cookies',
            description:
              'We count visits without cookies. If you allow it, we also record how pages are used, with form fields hidden, and use HubSpot and LinkedIn cookies to link visits to people who leave an email and to measure our LinkedIn ads. You can change this at any time under “Cookie settings” in the footer.',
            acceptAllBtn: 'Accept all',
            acceptNecessaryBtn: 'Reject all',
            showPreferencesBtn: 'Choose cookies',
            footer: '<a href="/cookies">Cookies</a><a href="/privacy">Privacy</a>',
          },
          preferencesModal: {
            title: 'Cookie settings',
            acceptAllBtn: 'Accept all',
            acceptNecessaryBtn: 'Reject all',
            savePreferencesBtn: 'Save choices',
            closeIconLabel: 'Close',
            sections: [
              {
                description:
                  'Visit counts from our own Umami analytics set no cookies and always run. Everything below runs only if you switch it on. The <a href="/cookies">Cookies page</a> lists each cookie.',
              },
              {
                title: 'Necessary',
                description: 'Remembers your theme, your currency and this choice. Always on.',
                linkedCategory: 'necessary',
              },
              {
                title: 'Analytics',
                description: 'Umami session recording, on our own server, shows how pages are used. Form fields are hidden.',
                linkedCategory: 'analytics',
              },
              {
                title: 'Marketing',
                description:
                  'HubSpot links visits to a contact who left an email. The LinkedIn Insight Tag measures our LinkedIn ads.',
                linkedCategory: 'marketing',
              },
            ],
          },
        },
      },
    },
  });
  // Also on every page load: covers a withdrawal made before the reload autoClear triggers.
  clearMarketingStorageWithoutConsent();
}
