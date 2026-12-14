import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatLegalDate, legalDate, legalValues, withLegalValues } from '../../src/config/legal';
import { DEFAULT_SETTINGS, publicSettings, type PublicSettings } from '../../src/lib/settings';

test('formats the publication day like "9 December 2026"', () => {
  expect(formatLegalDate('2026-12-09')).toBe('9 December 2026');
  expect(formatLegalDate('2027-01-15')).toBe('15 January 2027');
});
test('rejects a date that is not ISO or does not exist', () => {
  expect(() => formatLegalDate('09/12/2026')).toThrow();
  expect(() => formatLegalDate('2026-02-30')).toThrow();
});
const LEGAL = join(__dirname, '..', '..', 'src', 'content', 'legal');
const legal = (name: string) => readFileSync(join(LEGAL, name), 'utf8');

test('terms sell to individuals, offer the withdraw control and close an unconfirmed order automatically', () => {
  const t = legal('terms.md');
  expect(t).toContain('We sell to businesses and to individuals');
  expect(t).toContain('Withdraw from contract');
  expect(t).toContain('we close the order');
});
test('no legal file says businesses only or that we may close the order', () => {
  for (const f of readdirSync(LEGAL)) {
    const t = legal(f);
    expect(t, f).not.toContain('businesses only');
    expect(t, f).not.toContain('we may close the order');
  }
});
test('the DPA applies only to business clients', () => {
  expect(legal('dpa.md')).toContain('only to business clients');
});
test('no legal file counts the go-live deadline as "within 14 days of delivery"', () => {
  for (const f of readdirSync(LEGAL)) expect(legal(f), f).not.toMatch(/live\s+within 14 days/);
});
test('the model withdrawal form is a "form" fence that Shiki leaves unhighlighted, and §12 limits the DPA to businesses', () => {
  expect(legal('terms.md')).toContain('```form\nTo Datonum');
  expect(readFileSync(join(__dirname, '..', '..', 'astro.config.mjs'), 'utf8')).toMatch(/excludeLangs: \[[^\]]*'form'/);
  expect(legal('terms.md')).toContain('Data Processing Agreement, which is part of these terms if you buy as a business. If you buy as an individual, the Privacy Policy covers it.');
});

describe('withLegalValues', () => {
  const settings = (over: (s: PublicSettings) => void = () => {}): PublicSettings => {
    const s = structuredClone(publicSettings(DEFAULT_SETTINGS)) as PublicSettings;
    over(s);
    return s;
  };
  const terms = () => readFileSync(join(LEGAL, 'terms.md'), 'utf8');
  // The Terms as the site renders them: the Markdown with its tokens (a faithful stand-in for the HTML, which keeps the text).
  const render = (s: PublicSettings, published: string | null = null) => withLegalValues(terms(), s, published);

  it('with the default settings the Terms say what they said before the tokens', () => {
    const t = render(settings());
    expect(t).toContain('Test the copy on 10–20 past inputs');
    expect(t).toContain('Delivery takes 5 working days for S, 10 for M and 14–21 for L from that day.');
    expect(t).toContain('## 9. 90-day payback guarantee');
    expect(t).toContain('If an S or M fix does not save its price within 90 days of going live');
    expect(t).toContain('was $300 or more a month for an S fix, or $1,000 or more a month for an M fix (or the same in EUR or GBP).');
    expect(t).toContain('You ask for the refund within 30 days after day 90.');
    expect(t).toContain('added up over the 90 days.');
    expect(t).toContain('If you delete your account during the 120 days after go-live');
    expect(t).not.toMatch(/\{\{/);
  });
  it('a guarantee of 60 days prints 60 days and a claim window of 30 days after day 60', () => {
    const t = render(settings((s) => (s.guarantee.days = 60)));
    expect(t).toContain('## 9. 60-day payback guarantee');
    expect(t).toContain('within 60 days of going live');
    expect(t).toContain('within 30 days after day 60.');
    expect(t).toContain('during the 90 days after go-live');
    expect(t).not.toContain('90-day');
  });
  it('prints the changed minimum spends, delivery days, covered sizes and inputs range', () => {
    const t = render(
      settings((s) => {
        s.guarantee.minSpend = { S: 250, M: 1200, L: 5000 };
        s.delivery.S = { min: 3, max: 4 };
        s.delivery.L = { min: 20, max: 20 };
        s.inputs = { ...s.inputs, min: 5, max: 5 };
      }),
    );
    expect(t).toContain('was $250 or more a month for an S fix, or $1,200 or more a month for an M fix, or $5,000 or more a month for an L fix (or the same in EUR or GBP).');
    expect(t).toContain('If an S, M or L fix does not save');
    expect(t).toContain('Fixes under a custom quote have no payback guarantee.');
    expect(t).not.toContain('L fixes and fixes under');
    expect(t).toContain('Delivery takes 3–4 working days for S, 10 for M and 20 for L');
    expect(t).toContain('Test the copy on 5 past inputs');
  });
  it('with no minimum for M, §9 names only S: no empty amount and M is listed as without a guarantee', () => {
    const t = render(settings((s) => (s.guarantee.minSpend = { S: 300, M: null, L: null })));
    expect(t).toContain('If an S fix does not save its price');
    expect(t).toContain('was $300 or more a month for an S fix (or the same in EUR or GBP).');
    expect(t).toContain('M and L fixes and fixes under a custom quote have no payback guarantee.');
  });
  it('with no minimum for S, §9 names only M', () => {
    const t = render(settings((s) => (s.guarantee.minSpend = { S: null, M: 1000, L: null })));
    expect(t).toContain('If an M fix does not save');
    expect(t).toContain('was $1,000 or more a month for an M fix (or the same in EUR or GBP).');
    expect(t).toContain('S and L fixes and fixes under');
  });
  it('with no guarantee at all, §9 says so, lists no conditions and the cross-references drop it', () => {
    const t = render(settings((s) => (s.guarantee.minSpend = { S: null, M: null, L: null })));
    expect(t).toContain('## 9. Payback guarantee');
    expect(t).toContain('Fixes ordered now come with no payback guarantee.');
    expect(t).not.toContain('within 30 days after day');
    expect(t).not.toContain('How we measure the saving');
    expect(t).not.toContain('<!--');
    expect(t).toContain('refunds are only given under section 8. If you buy');
    expect(t).toContain('Corrections (section 8), and the rest');
  });
  it('fills the same tokens in the Privacy Policy and the data terms', () => {
    const s = settings((x) => (x.guarantee.days = 45));
    expect(withLegalValues(readFileSync(join(LEGAL, 'privacy.md'), 'utf8'), s, null)).toContain('which is 45 days unless your order says otherwise');
    expect(withLegalValues(readFileSync(join(LEGAL, 'data-terms.md'), 'utf8'), s, null)).toContain('10–20 past inputs per workflow');
  });
  it('keeps the heading anchor stable as the number changes', () => {
    expect(withLegalValues('<h2 id="9-guaranteedays-day-payback-guarantee">9. {{guaranteeDays}}-day payback guarantee</h2>', settings(), null)).toBe('<h2 id="9-90-day-payback-guarantee">9. 90-day payback guarantee</h2>');
  });
  it('leaves an unknown token as written (the launch guard fails on it)', () => {
    expect(withLegalValues('<p>{{nope}}</p>', settings(), null)).toBe('<p>{{nope}}</p>');
  });
  it('"Last updated" is the later of LEGAL_PUBLISHED and the last Terms change', () => {
    const at = Date.UTC(2026, 11, 20, 10); // 20 December 2026
    expect(withLegalValues('[date]', settings((s) => (s.termsUpdatedAt = at)), '2026-12-09')).toBe('20 December 2026');
    expect(withLegalValues('[date]', settings((s) => (s.termsUpdatedAt = at)), '2027-01-05')).toBe('5 January 2027');
    expect(withLegalValues('[date]', settings((s) => (s.termsUpdatedAt = at)), null)).toBe('20 December 2026');
    expect(withLegalValues('[date]', settings(), '2026-12-09')).toBe('9 December 2026');
  });
  it('with no publication day and no Terms change the [date] placeholder stays', () => {
    expect(withLegalValues('<p>Last updated: [date].</p>', settings(), null)).toBe('<p>Last updated: [date].</p>');
    expect(legalDate(null, null)).toBeNull();
  });
  it('a save just after midnight in Madrid counts as the Madrid day', () => {
    expect(legalDate(null, Date.UTC(2026, 11, 19, 23, 30))).toBe('2026-12-20');
  });
});

describe('no token renders empty', () => {
  const shapes: Array<[string, (s: PublicSettings) => void]> = [
    ['defaults', () => {}],
    ['M without a guarantee', (s) => (s.guarantee.minSpend.M = null)],
    ['S without a guarantee', (s) => (s.guarantee.minSpend.S = null)],
    ['L with a guarantee', (s) => (s.guarantee.minSpend.L = 800)],
    ['no guarantee', (s) => (s.guarantee.minSpend = { S: null, M: null, L: null })],
    ['all changed', (s) => {
      s.guarantee.days = 365;
      s.delivery.M = { min: 7, max: 9 };
      s.inputs = { min: 3, max: 8, maxFileMb: 2 };
    }],
  ];
  for (const [name, change] of shapes) {
    it(`every legal page renders every token filled and no marker left: ${name}`, () => {
      const s = structuredClone(publicSettings(DEFAULT_SETTINGS)) as PublicSettings;
      change(s);
      const values = legalValues(s);
      const covered = Object.values(s.guarantee.minSpend).some((v) => v !== null);
      for (const [key, value] of Object.entries(values)) {
        if (key === 'guaranteedSizes' || key === 'spendCondition') expect(value === '', `${key} for ${name}`).toBe(!covered);
        else expect(value, key).not.toBe('');
      }
      for (const f of readdirSync(LEGAL)) {
        const out = withLegalValues(legal(f), s, '2026-12-09');
        expect(out, `${f} (${name})`).not.toContain('{{');
        expect(out, `${f} (${name})`).not.toContain('<!--');
        expect(out, `${f} (${name})`).not.toMatch(/\bor\s+or\b|\S {2,}\S|\bwas\s*\.|\ban\s+fix|\bfor\s+fix/);
        expect(out, `${f} (${name})`).not.toContain('an  fix');
      }
    });
  }
});

test('§9 hard-codes no size structure: sizes, spends and the no-guarantee sentence are tokens', () => {
  const t = legal('terms.md');
  expect(t).not.toMatch(/\bL fixes and fixes under a custom quote\b|an S or M fix|an S fix, or|an M fix/);
  expect(t).not.toMatch(/\bS or M\b|\bS and M\b/);
});

test('every number the Terms print from the settings is a token: no literal 90, 120, $300, $1,000, 10–20 or delivery days', () => {
  const t = legal('terms.md') + legal('data-terms.md') + legal('privacy.md');
  expect(t).not.toMatch(/\b(90|120)\b[- ]days?|\bday 90\b|\$300|\$1,000|10–20|14–21|5 working days/);
});

test('no file under src/ other than src/lib/settings.ts imports src/config/pricing.ts', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|astro|mjs)$/.test(e.name) && !p.endsWith(join('src', 'lib', 'settings.ts')) && /from\s+['"][^'"]*config\/pricing(\.ts)?['"]/.test(readFileSync(p, 'utf8'))) offenders.push(p);
    }
  };
  walk(join(__dirname, '..', '..', 'src'));
  expect(offenders).toEqual([]);
});

test('the Privacy Policy lists our notes about a client (users.admin_note, data catalogue K) and how long we keep them', () => {
  const t = legal('privacy.md');
  expect(t).toContain('| Notes we write about you as a client, such as what you asked us to keep in mind | We work with you on an order or answer your questions | To run your account and orders well | Contract (b); legitimate interest (f) |');
  expect(t).toContain('- Our notes about you as a client: kept until you delete your account.');
});
