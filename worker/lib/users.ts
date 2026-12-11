import type { Env } from '../env';
import { randomId } from './ids';
import type { SessionUser } from './session';

/** Finds the user with this (already normalized) email or creates one. Safe against a first-sign-in race. */
export async function findOrCreateUser(env: Env, email: string): Promise<{ user: SessionUser; created: boolean } | null> {
  const select = () => env.DB.prepare('select id, email, name, company from users where email = ?').bind(email).first<SessionUser>();
  const now = Date.now();
  let user = await select();
  let created = false;
  if (!user) {
    const id = randomId();
    await env.DB.prepare('insert into users (id, email, created_at, last_seen_at) values (?, ?, ?, ?) on conflict do nothing').bind(id, email, now, now).run();
    user = await select();
    created = user?.id === id;
  }
  if (!user) return null;
  await env.DB.prepare('update users set last_seen_at = ? where id = ?').bind(now, user.id).run();
  return { user, created };
}

export async function findUserById(env: Env, id: string): Promise<SessionUser | null> {
  const user = await env.DB.prepare('select id, email, name, company from users where id = ?').bind(id).first<SessionUser>();
  if (!user) return null;
  await env.DB.prepare('update users set last_seen_at = ? where id = ?').bind(Date.now(), id).run();
  return user;
}
