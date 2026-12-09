// /llms.txt — a plain-Markdown summary of the site for AI assistants (llmstxt.org format):
// what Datonum does, the offer and prices, then one described link per page. Facts follow
// PRODUCT.md; prices come from src/config/pricing.ts so the file cannot drift from the site.
import type { APIRoute } from 'astro';
import { PRICES } from '../config/pricing.ts';
import { SIZES, SIZE_COPY, formatPrice } from '../lib/quoteView.ts';
import { routes } from '../lib/routes.ts';
import { siteIdentity } from '../data/site.ts';
import { getInsights, insightPath } from '../data/insights.ts';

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
      'Drop an n8n workflow export (.json). The scan is rule-based and runs in the browser; the file is not uploaded. It shows the cost hotspots, the workflow size and the price of the fix.',
  },
  {
    label: 'Custom size request',
    href: routes.custom,
    description: 'For 16 or more AI nodes in one workflow, or more than 10 workflows at once. We reply with a fixed quote.',
  },
];

const legal: readonly DescribedLink[] = [
  { label: 'Terms of Service', href: routes.terms, description: 'The terms for the scan and the fix.' },
  { label: 'Privacy Policy', href: routes.privacy, description: 'How personal data is collected, used and protected.' },
  { label: 'Data Processing Agreement', href: '/dpa', description: 'How we process workflow data on your behalf.' },
  { label: 'Data terms for inputs', href: '/data-terms', description: 'How the inputs used to test a fix are handled.' },
];

export const GET: APIRoute = async ({ site }) => {
  const section = (heading: string, links: readonly DescribedLink[]): string =>
    [
      `## ${heading}`,
      '',
      ...links.map((link) => `- [${link.label}](${new URL(link.href, site).href}): ${link.description}`),
      '',
    ].join('\n');

  const sizes = SIZES.map((size) => `- ${size}: ${formatPrice(PRICES[size].USD, 'USD')} for ${SIZE_COPY[size].range} in one workflow.`);

  const insights: DescribedLink[] = (await getInsights()).map((insight) => ({
    label: insight.data.title,
    href: insightPath(insight.id),
    description: insight.data.description,
  }));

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
    '2. Full report: leave your email after the scan, and the report comes to your inbox. Only a summary of the scan is sent with it (workflow count, AI node count, sizes and the rules that matched), never the workflow file.',
    '3. The fix: we fix a copy of your workflow, test it on 10–20 of your past inputs and deliver the fixed copy with a short report. We compare a week of model cost before and after on your own provider invoice.',
    '',
    '## Prices',
    '',
    'One price per workflow size, set by the scan. One-time, in USD, excluding VAT.',
    '',
    ...sizes,
    '- Custom size: above 15 AI nodes, or more than 10 workflows at once, priced from the scan.',
    '',
    'Payback guarantee: if the fix does not save its price within 90 days, we refund it. It applies when the account spends $300 or more a month on models. The exact terms are still being written.',
    '',
    'Not included: building new workflows, Make or Zapier, holding production credentials.',
    '',
    `Based in ${siteIdentity.city}, Spain. Contact: ${siteIdentity.contactEmail}`,
    '',
    section('Pages', pages),
    ...(insights.length > 0 ? [section('Insights', insights)] : []),
    section('Legal', legal),
  ].join('\n');

  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
