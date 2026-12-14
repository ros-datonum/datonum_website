// The settings the static site is built from (plan 4): src/generated/settings.json, written by scripts/fetch-settings.mjs
// before `astro build`; the built-in defaults when the file is absent (a plain checkout, tests).
// Vite-only (import.meta.glob): nothing the API bundle imports may import this file (tests/worker/api-imports.test.ts).
import { DEFAULT_SETTINGS, publicSettings, type PublicSettings } from '../lib/settings';

const generated = import.meta.glob<PublicSettings>('../generated/settings.json', { eager: true, import: 'default' });

export const SITE_SETTINGS: PublicSettings = Object.values(generated)[0] ?? publicSettings(DEFAULT_SETTINGS);
