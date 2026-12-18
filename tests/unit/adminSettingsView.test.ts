import { describe, expect, test } from 'vitest';
import {
  checkForm, deployErrorText, deployView, fieldsOfSlot, formDirty, formFromSettings, previewEmail, slotOf, versionLine, VARIABLE_HELP,
} from '../../src/lib/adminSettingsView';
import { DEFAULT_SETTINGS, TEMPLATE_VARS, type SettingsInput } from '../../src/lib/settings';

const base = (): SettingsInput => {
  const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...rest } = structuredClone(DEFAULT_SETTINGS);
  return rest;
};

describe('settings form', () => {
  test('the defaults survive a round trip through the boxes', () => {
    const r = checkForm(formFromSettings(base()));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(base());
  });

  test('empty EUR, GBP and minimum spend mean not set; a thousands comma is accepted', () => {
    const f = formFromSettings(base());
    f['prices.L.USD'] = '1,690';
    f['prices.S.EUR'] = '';
    f['guarantee.minSpend.S'] = '';
    const r = checkForm(f);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.prices.L.USD).toBe(1690);
      expect(r.value.prices.S.EUR).toBeNull();
      expect(r.value.guarantee.minSpend.S).toBeNull();
    }
  });

  test('bad boxes give the validator messages under the validator keys', () => {
    const f = formFromSettings(base());
    f['prices.S.USD'] = '';
    f['prices.M.EUR'] = 'abc';
    f['guarantee.days'] = '10';
    f['inputs.maxFileMb'] = '9';
    f['sizeLimits.M'] = '1';
    const r = checkForm(f);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(Object.keys(r.errors).sort()).toEqual(['guarantee.days', 'inputs.maxFileMb', 'prices.M.EUR', 'prices.S.USD', 'sizeLimits']);
      expect(r.errors['inputs.maxFileMb']).toBe('Whole number of MB from 1 to 8.');
    }
  });

  test('a decimal or a negative number is not a whole number', () => {
    const f = formFromSettings(base());
    f['prices.S.USD'] = '19.5';
    f['guarantee.days'] = '-30';
    const r = checkForm(f);
    expect(r.ok).toBe(false);
  });

  test('slots: the three size limits and a size delivery range share one message; the others are their own', () => {
    expect(slotOf('sizeLimits.M')).toBe('sizeLimits');
    expect(slotOf('sizeLimits.workflows')).toBe('sizeLimits.workflows');
    expect(slotOf('delivery.L.min')).toBe('delivery.L');
    expect(slotOf('prices.S.USD')).toBe('prices.S.USD');
    const f = formFromSettings(base());
    expect(fieldsOfSlot(f, 'delivery.M').sort()).toEqual(['delivery.M.max', 'delivery.M.min']);
    expect(fieldsOfSlot(f, 'sizeLimits').sort()).toEqual(['sizeLimits.L', 'sizeLimits.M', 'sizeLimits.S']);
    // Every error key the validator can give has a box.
    const bad = formFromSettings(base());
    for (const k of Object.keys(bad)) if (!k.startsWith('marketing.')) bad[k] = 'x';
    const r = checkForm(bad);
    if (r.ok) throw new Error('expected errors');
    for (const slot of Object.keys(r.errors)) expect(fieldsOfSlot(bad, slot).length).toBeGreaterThan(0);
  });

  test('dirty compares the text of every box', () => {
    const a = formFromSettings(base());
    const b = { ...a };
    expect(formDirty(a, b)).toBe(false);
    b['guarantee.days'] = '91';
    expect(formDirty(a, b)).toBe(true);
  });
});

describe('status lines', () => {
  test('version line', () => {
    expect(versionLine(0, null, null)).toBe('Built-in defaults · nothing saved yet');
    expect(versionLine(3, Date.UTC(2026, 11, 4, 13, 5), 'ros@datonum.com')).toBe('Version 3 · saved 4 Dec 2026, 14:05 by ros@datonum.com');
  });

  test('site update: started, error, none', () => {
    expect(deployView(null).kind).toBe('none');
    const ok = deployView({ version: 2, requestedAt: Date.UTC(2026, 11, 4, 13, 5), error: null, runsUrl: 'https://github.com/o/r/actions/workflows/website.yml' });
    expect(ok).toEqual({ kind: 'started', text: 'Site update started 4 Dec 2026, 14:05', runsUrl: 'https://github.com/o/r/actions/workflows/website.yml' });
    const bad = deployView({ version: 2, requestedAt: null, error: 'http_403', runsUrl: '' });
    expect(bad.kind).toBe('error');
    expect(bad.text).toContain('GitHub answered 403');
  });

  test('every deploy error code has its own short message', () => {
    const msgs = ['no_token', 'bad_repo', 'http_404', 'network', 'internal'].map(deployErrorText);
    expect(new Set(msgs).size).toBe(5);
    expect(deployErrorText('whatever')).toBe('something went wrong');
  });
});

describe('lead email preview', () => {
  test('fills the template with the example values and the form M price', () => {
    const f = formFromSettings(base());
    f['prices.M.USD'] = '1,250';
    const p = previewEmail(f);
    expect(p.subject).toBe('Your Support triage scan: 3 places to cut the AI bill');
    expect(p.text).toContain('Hi Alex,');
    expect(p.text).toContain('size M, $1,250 ex. VAT');
    expect(p.text).not.toMatch(/\{\w+\}/);
    // One currency, as in the real email (batch 4, item 3): the example saving and price are both in dollars.
    expect(p.text).toContain('about $420 a month');
    expect(p.text).not.toMatch(/US\$|€|£/);
  });

  test('the variable list is the template variable list', () => {
    expect(VARIABLE_HELP.map((v) => v.name)).toEqual([...TEMPLATE_VARS]);
  });
});
