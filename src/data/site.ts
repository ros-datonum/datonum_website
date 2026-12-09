// Site identity. Single source of truth for the facts repeated across head metadata,
// structured data, the footer and llms.txt. Wording follows PRODUCT.md.

export const siteIdentity = {
  name: 'Datonum',
  summary:
    'Datonum is an AI cost audit for n8n. We find the n8n workflows and nodes that drive your AI bill and fix them at a fixed price.',
  contactEmail: 'hello@datonum.com',
  city: 'Alicante',
  countryCode: 'ES',
  language: 'en',
  locale: 'en_US',
  dateLocale: 'en-US',
} as const;

export const founder = {
  name: 'Rostyslav Bachyk',
  jobTitle: 'Founder',
  linkedInUrl: 'https://www.linkedin.com/in/ros-bachyk',
} as const;

export const socialProfiles = {
  linkedIn: 'https://www.linkedin.com/company/datonum-systems/',
  threads: 'https://www.threads.com/@datonumhq',
} as const;

// Social share card (public/og.png): the homepage H1 on navy with the Datonum mark.
export const shareImage = {
  path: '/og.png',
  width: 1200,
  height: 630,
  alt: 'Your AI bill went up. Which n8n workflow did it? Datonum',
} as const;

export const logoPath = '/brand/logo/datonum-app-tile.svg';
