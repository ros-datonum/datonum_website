// Content collections. Insights articles are Markdown files in src/content/insights/;
// the filename (without .md) is the URL slug: /insights/<slug>.
import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { caseStudies } from './data/caseStudies.ts';

const INSIGHTS_DIRECTORY = './src/content/insights';
const DESCRIPTION_MAX_LENGTH = 160;

const caseStudySlugs = caseStudies.map((study) => study.slug) as [string, ...string[]];

const insights = defineCollection({
  loader: glob({ pattern: '*.md', base: INSIGHTS_DIRECTORY }),
  schema: z.object({
    title: z.string(),
    // Optional shorter <title> when the headline is too long for search results.
    metaTitle: z.string().max(50).optional(),
    // Doubles as the meta description and the lead under the headline.
    description: z.string().max(DESCRIPTION_MAX_LENGTH),
    publishedDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    // Key of the service route in data/navigation.ts this article leads to.
    relatedService: z.enum(['audit', 'deep', 'impl', 'retainer']),
    relatedCaseStudy: z.enum(caseStudySlugs).optional(),
    // Fixed-price package this article's problem maps to (src/data/packages.ts).
    relatedPackage: z.enum(['inbox-desk', 'team-answers', 'doc-intake']).optional(),
  }),
});

// Legal pages: one Markdown file per route (/legal, /terms, /privacy, /dpa, /data-terms, /cookies).
// The H1 is the first line of each file.
const legal = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/legal' }),
});

export const collections = { insights, legal };
