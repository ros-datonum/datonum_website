// What the portal shows. Flags come from PUBLIC_FEATURES at build time (a comma list of orders, billing, n8n; empty by
// default, so everything stays off in shipped config until launch). The API reads its own FEATURES (worker/lib/features.ts).
// orders: ordering a fix ("Order N fixes"); billing: invoices and billing details; n8n: connecting an n8n instance.
// `import.meta.env?.` keeps this module loadable where import.meta.env is undefined (P10); the API never imports it.
import { parseFeatures, type Features } from '../lib/featureList';

// The cast only keeps the worker type check (no vite/client types there) quiet; the emitted code is `import.meta.env?.…`,
// which Vite replaces at build time.
export const FEATURES: Features = parseFeatures((import.meta as { env?: { PUBLIC_FEATURES?: string } }).env?.PUBLIC_FEATURES ?? '');
