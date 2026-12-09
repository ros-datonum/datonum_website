// Site routes and the public path of a built page.

export const routes = {
  home: '/',
  custom: '/custom',
  insights: '/insights',
  terms: '/terms',
  privacy: '/privacy',
} as const;

// The static build emits /custom.html and /index.html, so the pathname Astro reports at build
// time carries a file suffix the public URL never has. Returns the public route path.
const BUILT_PAGE_SUFFIX = /(?:\/index)?\.html$/;

export function toRoutePath(pathname: string): string {
  return pathname.replace(BUILT_PAGE_SUFFIX, '') || routes.home;
}
