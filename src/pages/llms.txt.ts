// /llms.txt — a plain-Markdown summary of the site for AI assistants (llmstxt.org format):
// what Datonum does, the offer and prices, then one described link per page. Facts follow
// PRODUCT.md; prices come from the build's settings (src/lib/settings.ts) so the file cannot drift from the site.
// Insights articles are left out until they are rewritten for v2 (docs/launch.md, section 1).
import type { APIRoute } from 'astro';
import { SIZES, availableCurrencies, formatPrice, guaranteeSpendLine, guaranteedSizes, sizeCopy, sizeList, withoutGuaranteeLine } from '../lib/quoteView.ts';
import { rangeText } from '../lib/settings.ts';
import { SITE_SETTINGS } from '../config/siteSettings';

// The build's settings.
const PRICES = SITE_SETTINGS.prices;
const SIZE_COPY = sizeCopy(SITE_SETTINGS);
import { routes } from '../lib/routes.ts';
import { vatLlmsClause } from '../lib/vatCopy.ts';
import { siteIdentity } from '../data/site.ts';

interface DescribedLink {
  label: string;
  href: string;
  description: string;
}

const pages: readonly DescribedLink[] = [
  {
    label: 'Free n8n cost scan',
    href: routes.home,
    description:
      'Drop an n8n workflow export (.json). The scan is rule-based and runs in the browser; the file is not uploaded during the free scan. It shows the cost hotspots, the workflow size and the price of the fix.',
  },
  {
    label: 'Custom size request',
    href: routes.custom,
    description: `For ${SITE_SETTINGS.sizeLimits.L + 1} or more AI nodes in one workflow, or more than ${SITE_SETTINGS.sizeLimits.workflows} workflows at once. We reply with a fixed quote.`,
  },
];

const legal: readonly DescribedLink[] = [
  { label: 'Terms of Service', href: routes.terms, description: 'The terms for the scan and the fix.' },
  { label: 'Privacy Policy', href: routes.privacy, description: 'How personal data is collected, used and protected.' },
  { label: 'Data Processing Agreement', href: '/dpa', description: 'How we process workflow data on your behalf.' },
  { label: 'Data terms for inputs', href: '/data-terms', description: 'How the inputs used to test a fix are handled.' },
];

export const GET: APIRoute = ({ site }) => {
  const section = (heading: string, links: readonly DescribedLink[]): string =>
    [
      `## ${heading}`,
      '',
      ...links.map((link) => `- [${link.label}](${new URL(link.href, site).href}): ${link.description}`),
      '',
    ].join('\n');

  const currencies = availableCurrencies(PRICES);
  const sizes = SIZES.map((size) => {
    const prices = currencies.map((c) => formatPrice(PRICES[size][c] as number, c)).join(' / ');
    return `- ${size}: ${prices} for ${SIZE_COPY[size].range} in one workflow. Delivery in ${SIZE_COPY[size].delivery}.`;
  });
  const inCurrencies = currencies.length === 1 ? 'in USD' : `in ${currencies.slice(0, -1).join(', ')} or ${currencies.at(-1)}`;

  const covered = guaranteedSizes(SITE_SETTINGS);
  const guaranteeParagraph = covered.length
    ? [
        `Payback guarantee (${sizeList(covered)}${withoutGuaranteeLine(SITE_SETTINGS) ? ' only' : ''}): if the fix does not save its price within ${SITE_SETTINGS.guarantee.days} days, we refund it. It applies when you spend ${guaranteeSpendLine(SITE_SETTINGS, (size) => `an ${size} fix`)}.`,
        withoutGuaranteeLine(SITE_SETTINGS),
        'Full conditions: section 9 of the Terms of Service.',
      ].filter(Boolean).join(' ')
    : 'There is no payback guarantee.';

  const body = [
    `# ${siteIdentity.name}`,
    '',
    `> ${siteIdentity.summary}`,
    '',
    'Who it is for: startup and small-business teams in the US and UK with AI agents in production inside n8n, and agencies that run n8n for several clients.',
    '',
    '## How it works',
    '',
    '1. Free scan: drop one or more n8n workflow exports on the homepage. The scan runs in your browser and lists the cost hotspots, the nodes with the biggest effect on your AI bill.',
    '2. Full report: leave your email after the scan, and the report comes to your inbox. Confirm it with a 6-digit code, or sign in with Google or Microsoft. Until then the workflow file stays in the browser and only numbers about the workflow and its prompts are sent, never the text. After that we save a copy with keys, webhook URLs and pinned data removed to your account.',
    `3. The fix: we fix a copy of your workflow, test it on ${rangeText(SITE_SETTINGS.inputs)} of your past inputs and deliver the fixed copy with a short report. We compare a week of model cost before and after on your own provider invoice.`,
    '',
    '## Prices',
    '',
    `One price per workflow size, set by the scan. One-time, ${inCurrencies}, excluding VAT; ${vatLlmsClause()}`,
    '',
    ...sizes,
    `- Custom size: above ${SITE_SETTINGS.sizeLimits.L} AI nodes, or more than ${SITE_SETTINGS.sizeLimits.workflows} workflows at once, priced from the scan.`,
    '',
    'Delivery times count from the day we have your past inputs.',
    '',
    guaranteeParagraph,
    '',
    'Not included: building new workflows, Make or Zapier, holding production credentials.',
    '',
    `Based in ${siteIdentity.city}, Spain. Contact: ${siteIdentity.contactEmail}`,
    '',
    section('Pages', pages),
    section('Legal', legal),
  ].join('\n');

  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
