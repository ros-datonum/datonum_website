// A size-limited JSON request body, shared by the routes that read small JSON bodies (orders, quotes).
import { readLimited } from './facts';

/** readJsonBody's answer for a body past its limit: the route answers 413 too_large. */
export const TOO_LARGE = Symbol('too_large');

/**
 * The parsed body; TOO_LARGE past `max` bytes whatever Content-Length says (the read stops there); null when it is empty or not
 * JSON.
 */
export async function readJsonBody(req: Request, max: number): Promise<unknown> {
  const text = await readLimited(req, max);
  if (text === null) return TOO_LARGE;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
