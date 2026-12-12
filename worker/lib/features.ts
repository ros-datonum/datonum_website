// Feature flags on the API (R15): `FEATURES` in .env.api, a comma list of orders, billing, n8n (empty = all off).
// A route behind a flag that is off answers 404, as if it did not exist.
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { parseFeatures, type FeatureName, type Features } from '../../src/lib/featureList';
import { fail } from './http';

export function apiFeatures(source: Record<string, string | undefined>): Features {
  return parseFeatures(source.FEATURES ?? '');
}

/** 404 `not_found` unless `name` is on in `env.FEATURES`. */
export function requireFeature(name: FeatureName): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.env.FEATURES?.[name]) return fail(c, 404, 'not_found');
    await next();
  };
}
