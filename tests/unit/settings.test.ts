import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, fillTemplate, deliveryText, publicSettings, sizeFor, termsChanged, validateSettings, TEMPLATE_VARS, type SettingsInput } from '../../src/lib/settings';

const input = (): SettingsInput => {
  const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...rest } = structuredClone(DEFAULT_SETTINGS);
  return rest;
};
const errorsFor = (mut: (i: any) => void) => {
  const i: any = input();
  mut(i);
  const r = validateSettings(i);
  return r.ok ? null : r.errors;
};

describe('DEFAULT_SETTINGS', () => {
  it('equals today\'s values', () => {
    const d = DEFAULT_SETTINGS;
    expect(d.version).toBe(0);
    expect(d.prices.L.GBP).toBe(1299);
    expect(d.prices.S).toEqual({ USD: 199, EUR: 179, GBP: 149 });
    expect(d.delivery.L).toEqual({ min: 14, max: 21 });
    expect(d.delivery.S).toEqual({ min: 5, max: 5 });
    expect(d.guarantee.days).toBe(90);
    expect(d.guarantee.minSpend).toEqual({ S: 300, M: 1000, L: null });
    expect(d.inputs).toEqual({ min: 10, max: 20, maxFileMb: 8 });
    expect(d.sizeLimits).toEqual({ S: 2, M: 6, L: 15, workflows: 10 });
    expect(d.marketing.senderEmail).toBe('hello@datonum.com');
  });
  it('validates itself', () => {
    expect(validateSettings(input()).ok).toBe(true);
  });
  it('uses only known template variables', () => {
    expect(TEMPLATE_VARS).toHaveLength(6);
  });
});

describe('validateSettings', () => {
  it('rejects a non-object', () => {
    expect(validateSettings(null).ok).toBe(false);
    expect(validateSettings('x').ok).toBe(false);
  });
  it.each([
    ['prices.S.USD', (i: any) => (i.prices.S.USD = 0)],
    ['prices.S.USD', (i: any) => (i.prices.S.USD = 100_001)],
    ['prices.M.EUR', (i: any) => (i.prices.M.EUR = 1.5)],
    ['prices.L.GBP', (i: any) => (i.prices.L.GBP = 0)],
    ['sizeLimits', (i: any) => (i.sizeLimits.M = 2)],
    ['sizeLimits', (i: any) => (i.sizeLimits.S = 0)],
    ['sizeLimits', (i: any) => (i.sizeLimits.L = 101)],
    ['sizeLimits.workflows', (i: any) => (i.sizeLimits.workflows = 1)],
    ['sizeLimits.workflows', (i: any) => (i.sizeLimits.workflows = 51)],
    ['delivery.M', (i: any) => (i.delivery.M = { min: 11, max: 10 })],
    ['delivery.M', (i: any) => (i.delivery.M = { min: 0, max: 10 })],
    ['delivery.L', (i: any) => (i.delivery.L = { min: 1, max: 91 })],
    ['guarantee.days', (i: any) => (i.guarantee.days = 29)],
    ['guarantee.days', (i: any) => (i.guarantee.days = 366)],
    ['guarantee.minSpend.S', (i: any) => (i.guarantee.minSpend.S = -1)],
    ['guarantee.minSpend.M', (i: any) => (i.guarantee.minSpend.M = 1_000_001)],
    ['inputs.min', (i: any) => (i.inputs.min = 0)],
    ['inputs.max', (i: any) => (i.inputs.max = 5)],
    ['inputs.max', (i: any) => (i.inputs.max = 201)],
    ['inputs.maxFileMb', (i: any) => (i.inputs.maxFileMb = 9)],
    ['inputs.maxFileMb', (i: any) => (i.inputs.maxFileMb = 0)],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = '')],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = 'x'.repeat(61))],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = 'Datonum <ops@evil.example>')],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = 'Ros > Datonum')],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = 'Ros "Datonum"')],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = 'Ros\nBcc: x@evil.example')],
    ['marketing.senderName', (i: any) => (i.marketing.senderName = 'Ros\rDatonum')],
    ['marketing.senderEmail', (i: any) => (i.marketing.senderEmail = 'ros@example.com')],
    ['marketing.subject', (i: any) => (i.marketing.subject = 'x'.repeat(151))],
    ['marketing.subject', (i: any) => (i.marketing.subject = 'Hi {name}')],
    ['marketing.text', (i: any) => (i.marketing.text = '')],
    ['marketing.text', (i: any) => (i.marketing.text = 'Hello {unknown}')],
    ['marketing.text', (i: any) => (i.marketing.text = 'x'.repeat(5001))],
  ])('rejects %s', (key, mut) => {
    expect(errorsFor(mut)).toHaveProperty([key as string]);
  });
  it('the sender name: the message for a header character, and ordinary names (apostrophe, accent, ampersand) pass', () => {
    expect(errorsFor((i: any) => (i.marketing.senderName = 'A <b>'))?.['marketing.senderName']).toBe('No <, > or " and no line breaks.');
    for (const name of ["Ros O'Neill", 'Datonum · Ros', 'Ros & Co', 'José at Datonum']) {
      const i: any = input();
      i.marketing.senderName = name;
      expect(validateSettings(i).ok, name).toBe(true);
    }
  });
  it('accepts null EUR, GBP and minimum spend, and the edges', () => {
    const i: any = input();
    i.prices.S.EUR = null;
    i.prices.S.GBP = null;
    i.guarantee.minSpend.S = null;
    i.guarantee.minSpend.M = 0;
    i.prices.L.USD = 100_000;
    i.inputs.maxFileMb = 1;
    i.guarantee.days = 365;
    expect(validateSettings(i).ok).toBe(true);
  });
  it('drops unknown keys', () => {
    const i: any = input();
    i.version = 99;
    i.extra = 1;
    const r = validateSettings(i);
    expect(r.ok && Object.keys(r.value).sort()).toEqual(['delivery', 'guarantee', 'inputs', 'marketing', 'prices', 'sizeLimits']);
  });
});

describe('termsChanged', () => {
  it.each([
    (i: any) => (i.guarantee.days = 60),
    (i: any) => (i.guarantee.minSpend.S = 500),
    (i: any) => (i.guarantee.minSpend.L = 100),
    (i: any) => (i.delivery.L.max = 25),
    (i: any) => (i.inputs.min = 5),
  ])('true when terms content changes', (mut) => {
    const b: any = input();
    mut(b);
    expect(termsChanged(input(), b)).toBe(true);
  });
  it('false for a price, a size limit or marketing', () => {
    const b = input();
    b.prices.S.USD = 250;
    b.sizeLimits.S = 3;
    b.marketing.subject = 'Other {workflow}';
    expect(termsChanged(input(), b)).toBe(false);
  });
});

describe('publicSettings, sizeFor, deliveryText', () => {
  it('publicSettings drops marketing', () => {
    expect(publicSettings(DEFAULT_SETTINGS)).not.toHaveProperty('marketing');
    expect(publicSettings(DEFAULT_SETTINGS).prices).toEqual(DEFAULT_SETTINGS.prices);
  });
  it('sizeFor', () => {
    const l = DEFAULT_SETTINGS.sizeLimits;
    expect(sizeFor(0, l)).toBeNull();
    expect(sizeFor(1, l)).toBe('S');
    expect(sizeFor(2, l)).toBe('S');
    expect(sizeFor(3, l)).toBe('M');
    expect(sizeFor(6, l)).toBe('M');
    expect(sizeFor(7, l)).toBe('L');
    expect(sizeFor(15, l)).toBe('L');
    expect(sizeFor(16, l)).toBe('custom');
  });
  it('deliveryText', () => {
    expect(deliveryText({ min: 14, max: 21 })).toBe('14–21');
    expect(deliveryText({ min: 5, max: 5 })).toBe('5');
  });
});

describe('fillTemplate', () => {
  const vars = { firstName: 'Ana', workflow: 'flow.json', hotspots: '3', savingPerMonth: '$120', size: 'M', price: '$690' };
  it('fills every variable', () => {
    expect(fillTemplate('Hi {firstName}, {workflow}: {hotspots}, {savingPerMonth}, {size}, {price}', vars)).toBe('Hi Ana, flow.json: 3, $120, M, $690');
  });
  it('an empty firstName drops the greeting line and the blank line after it: the email starts with the next paragraph (batch 4, item 4)', () => {
    expect(fillTemplate('Hi {firstName},\n\nText', { ...vars, firstName: '' })).toBe('Text');
    expect(fillTemplate('\nHello {firstName}!\n\n\nText {workflow}.\n\nRos', { ...vars, firstName: '' })).toBe('\nText flow.json.\n\nRos');
    // A later {firstName} is not a greeting: only the variable and its space go.
    expect(fillTemplate('Hi there.\n\nThanks {firstName}, for the scan.', { ...vars, firstName: '' })).toBe('Hi there.\n\nThanks, for the scan.');
    // With a name nothing changes; with missing variables too, the greeting rule still applies.
    expect(fillTemplate('Hi {firstName},\n\nText', vars)).toBe('Hi Ana,\n\nText');
    expect(fillTemplate('Hi {firstName},\n\nIt saves {savingPerMonth}. Rest.', { ...vars, firstName: '', savingPerMonth: '' }, ['savingPerMonth'])).toBe('Rest.');
  });

  it('review M1: only a first line that is just the greeting goes; a subject or a longer line keeps its text without the name', () => {
    const none = { ...vars, firstName: '' };
    expect(fillTemplate('Your scan, {firstName}', none)).toBe('Your scan');
    expect(fillTemplate('{firstName}, 3 places to cut your AI bill', none)).toBe('3 places to cut your AI bill');
    expect(fillTemplate('Hi {firstName},', none)).toBe('Hi,');
    expect(fillTemplate('Thanks, {firstName}!', none)).toBe('Thanks!');
    expect(fillTemplate('Hi {firstName}, thanks for scanning {workflow}.\n\nRos', none)).toBe('Hi, thanks for scanning flow.json.\n\nRos');
    expect(fillTemplate('Hello {firstName}!\n\nText', none)).toBe('Text');
    expect(fillTemplate('Your scan, {firstName}', vars)).toBe('Your scan, Ana');
    expect(fillTemplate('{firstName}, 3 places', vars)).toBe('Ana, 3 places');
  });
  it('removes every sentence that holds a missing variable, keeps the rest tidy', () => {
    const t = 'Hi {firstName},\n\nYou scanned {workflow}. By our estimate that is about {savingPerMonth} a month. Reply to us!\n\nSize {size}, {price} ex. VAT.\n\nRos';
    expect(fillTemplate(t, { ...vars, savingPerMonth: '' }, ['savingPerMonth'])).toBe('Hi Ana,\n\nYou scanned flow.json. Reply to us!\n\nSize M, $690 ex. VAT.\n\nRos');
    expect(fillTemplate(t, { ...vars, size: '', price: '' }, ['size', 'price'])).toBe('Hi Ana,\n\nYou scanned flow.json. By our estimate that is about $120 a month. Reply to us!\n\nRos');
  });
  it('a decimal point does not end a sentence', () => {
    expect(fillTemplate('It saves {savingPerMonth}. About 1.5x.', vars, ['hotspots'])).toBe('It saves $120. About 1.5x.');
  });
  it('leaves unknown braces as typed', () => {
    expect(fillTemplate('a {nope} b', vars)).toBe('a {nope} b');
  });
});
