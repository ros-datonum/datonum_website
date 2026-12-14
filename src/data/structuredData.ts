// schema.org JSON-LD builders. Each returns one node; pages pass the nodes they need to
// Base.astro, which renders them in <head>. `site` is Astro.site, so every URL is absolute
// and follows the configured origin.
import { SIZES, availableCurrencies, sizeCopy } from '../lib/quoteView.ts';
import { SITE_SETTINGS } from '../config/siteSettings';
import { rangeText } from '../lib/settings.ts';
import { routes } from '../lib/routes.ts';
import { siteIdentity, founder, socialProfiles, shareImage, logoPath } from './site.ts';

// The build's settings.
const PRICES = SITE_SETTINGS.prices;
const SIZE_COPY = sizeCopy(SITE_SETTINGS);

export type StructuredDataNode = Record<string, unknown>;
// Astro.site as Astro types it. It is always set in astro.config.mjs; if it were removed,
// URL construction below fails the build rather than emitting relative URLs.
type SiteOrigin = URL | undefined;

const SCHEMA_CONTEXT = 'https://schema.org';
const ORGANIZATION_FRAGMENT = '#organization';
const WEBSITE_FRAGMENT = '#website';
const SERVICE_FRAGMENT = '#n8n-ai-cost-fix';

function absoluteUrl(site: SiteOrigin, path: string): string {
  return new URL(path, site).href;
}

// Other nodes point at the Organization by @id instead of repeating it.
function organizationReference(site: SiteOrigin): StructuredDataNode {
  return { '@id': absoluteUrl(site, ORGANIZATION_FRAGMENT) };
}

export function organizationSchema(site: SiteOrigin): StructuredDataNode {
  return {
    '@context': SCHEMA_CONTEXT,
    '@type': 'Organization',
    '@id': absoluteUrl(site, ORGANIZATION_FRAGMENT),
    name: siteIdentity.name,
    url: absoluteUrl(site, routes.home),
    logo: absoluteUrl(site, logoPath),
    image: absoluteUrl(site, shareImage.path),
    description: siteIdentity.summary,
    email: siteIdentity.contactEmail,
    address: {
      '@type': 'PostalAddress',
      addressLocality: siteIdentity.city,
      addressCountry: siteIdentity.countryCode,
    },
    sameAs: Object.values(socialProfiles),
    founder: {
      '@type': 'Person',
      name: founder.name,
      jobTitle: founder.jobTitle,
      sameAs: [founder.linkedInUrl],
    },
  };
}

export function webSiteSchema(site: SiteOrigin): StructuredDataNode {
  return {
    '@context': SCHEMA_CONTEXT,
    '@type': 'WebSite',
    '@id': absoluteUrl(site, WEBSITE_FRAGMENT),
    name: siteIdentity.name,
    url: absoluteUrl(site, routes.home),
    inLanguage: siteIdentity.language,
    publisher: organizationReference(site),
  };
}

// The one thing Datonum sells: a tested fix of one n8n workflow, priced by its size.
// One Offer per size and currency (USD, EUR, GBP: every currency whose prices are all set in
// the build's settings, src/lib/settings.ts).
export function serviceSchema(site: SiteOrigin): StructuredDataNode {
  const url = absoluteUrl(site, routes.home);
  return {
    '@context': SCHEMA_CONTEXT,
    '@type': 'Service',
    '@id': absoluteUrl(site, SERVICE_FRAGMENT),
    name: 'n8n AI cost fix',
    serviceType: 'AI cost audit for n8n',
    description:
      `We find the n8n workflow nodes that drive your AI bill, fix a copy of the workflow, test it on ${rangeText(SITE_SETTINGS.inputs)} of your past inputs and compare a week of cost before and after on your invoice.`,
    url,
    provider: organizationReference(site),
    offers: SIZES.flatMap((size) =>
      availableCurrencies(PRICES).map((currency) => ({
        '@type': 'Offer',
        name: `Size ${size} (${currency})`,
        description: `${SIZE_COPY[size].range} in one workflow. Delivery in ${SIZE_COPY[size].delivery} from receipt of the client's past inputs. One-time price, excluding VAT.`,
        url,
        price: PRICES[size][currency],
        priceCurrency: currency,
        priceSpecification: {
          '@type': 'PriceSpecification',
          price: PRICES[size][currency],
          priceCurrency: currency,
          valueAddedTaxIncluded: false,
        },
      })),
    ),
  };
}

interface PageSummary {
  name: string;
  description: string;
  path: string;
}

// Insights articles carry a byline and dates.
interface Publication {
  authorName: string;
  published: Date;
  updated?: Date;
}

export function articleSchema(site: SiteOrigin, article: PageSummary, publication: Publication): StructuredDataNode {
  const url = absoluteUrl(site, article.path);
  return {
    '@context': SCHEMA_CONTEXT,
    '@type': 'Article',
    headline: article.name,
    description: article.description,
    url,
    mainEntityOfPage: url,
    image: absoluteUrl(site, shareImage.path),
    inLanguage: siteIdentity.language,
    author: { '@type': 'Person', name: publication.authorName },
    publisher: organizationReference(site),
    datePublished: publication.published.toISOString(),
    dateModified: (publication.updated ?? publication.published).toISOString(),
  };
}

interface Crumb {
  label: string;
  href: string;
}

// `trail` runs from the top-level section down to the current page; Home is prepended.
export function breadcrumbSchema(site: SiteOrigin, trail: readonly Crumb[]): StructuredDataNode {
  const crumbs: readonly Crumb[] = [{ label: 'Home', href: routes.home }, ...trail];
  return {
    '@context': SCHEMA_CONTEXT,
    '@type': 'BreadcrumbList',
    itemListElement: crumbs.map((crumb, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: crumb.label,
      item: absoluteUrl(site, crumb.href),
    })),
  };
}
