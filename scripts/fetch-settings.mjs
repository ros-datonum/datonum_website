// Runs before `astro build` (package.json "build"): writes src/generated/settings.json, the public settings the static site
// is built from (prices, sizes, delivery, guarantee, input limits, Terms version). With no SETTINGS_URL (env or ./.env) it
// writes the built-in defaults. With one, it fetches it; a failed fetch or settings that do not validate exit non-zero and
// leave no generated file, so a broken settings server never ships a site built from the wrong numbers.
// A plain Node script does not get `.env` loaded (Astro does that only for import.meta.env), so it reads ./.env itself.
import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cwd = process.cwd();
const out = join(cwd, 'src', 'generated', 'settings.json');

async function envValue(name) {
  if (process.env[name]) return process.env[name];
  let text;
  try {
    text = await readFile(join(cwd, '.env'), 'utf8');
  } catch {
    return '';
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[1] === name) return m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return '';
}

/** src/lib/settings.ts is TypeScript: bundle it to a temp module (the script has no TS loader). */
async function loadSettingsModule() {
  const dir = await mkdtemp(join(tmpdir(), 'datonum-settings-'));
  try {
    const file = join(dir, 'settings.mjs');
    await build({ entryPoints: [join(here, '..', 'src', 'lib', 'settings.ts')], outfile: file, bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' });
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function fail(message) {
  await rm(out, { force: true });
  console.error(`fetch-settings: ${message}`);
  process.exit(1);
}

const { DEFAULT_SETTINGS, publicSettings, validateSettings } = await loadSettingsModule();
const url = (await envValue('SETTINGS_URL')).trim();
let settings;

if (!url) {
  settings = publicSettings(DEFAULT_SETTINGS);
  console.log('fetch-settings: no SETTINGS_URL, using the built-in defaults');
} else {
  const timeoutMs = Number(process.env.SETTINGS_TIMEOUT_MS) || 10_000;
  let body;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!res.ok) await fail(`${url} answered ${res.status}`);
    body = await res.json();
  } catch (e) {
    await fail(`could not fetch ${url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const ints = (k) => Number.isInteger(body?.[k]) && body[k] >= 0;
  // The public copy has no marketing block: validate it with the default one, then keep the served values.
  const check = validateSettings({ ...body, marketing: DEFAULT_SETTINGS.marketing });
  if (!check.ok) await fail(`${url} served settings that do not validate: ${JSON.stringify(check.errors)}`);
  if (!ints('version') || !ints('termsVersion')) await fail(`${url} served no version`);
  settings = {
    version: body.version,
    savedAt: body.savedAt ?? null,
    termsVersion: body.termsVersion,
    termsUpdatedAt: body.termsUpdatedAt ?? null,
    prices: check.value.prices,
    sizeLimits: check.value.sizeLimits,
    delivery: check.value.delivery,
    guarantee: check.value.guarantee,
    inputs: check.value.inputs,
  };
  console.log(`fetch-settings: settings version ${settings.version} from ${url}`);
}

await mkdir(dirname(out), { recursive: true });
await writeFile(`${out}.tmp`, `${JSON.stringify(settings, null, 2)}\n`);
await rename(`${out}.tmp`, out);
