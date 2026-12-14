// GET /api/settings: the public settings (prices, size limits, delivery, guarantee, input limits), no session and no feature flag.
// The marketing block (sender, lead template) is never part of it.
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { json } from '../lib/http';
import { currentSettings } from '../lib/settings';
import { publicSettings } from '../../src/lib/settings';

export const settings = new Hono<AppEnv>();

settings.get('/', async (c) => json(c, publicSettings(await currentSettings(c.env))));
