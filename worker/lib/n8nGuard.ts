// The n8n fetch guard (SSRF on the VPS). A client's n8n URL is client-controlled, so every read of it goes through
// guardedGet: parse and refuse the URL, resolve the host ourselves (per call) and refuse any private answer, then
// connect straight to the checked address with a pinned lookup (no second DNS answer, no proxy, no redirects), with
// TLS verified against the host name. The API key is added only after both checks pass.
//
// No test hook of any kind (P36): guardedGet always uses the real resolver and the default block list plus
// env.N8N_DENY_IPS. Tests inject their own lookup, block list and request only through guardedGetWith's deps.
import { promises as dnsPromises } from 'node:dns';
import type { ClientRequest, IncomingMessage } from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';

export const N8N_MAX_BYTES = 8 * 1024 * 1024;
export const N8N_TIMEOUT_MS = 10_000;
/** Our own hosts: never an n8n target. */
export const N8N_DENY_HOST_SUFFIXES = ['datonum.com'];
const PRIVATE_SUFFIXES = ['local', 'localhost', 'internal', 'lan', 'home.arpa'];

export type N8nParseReason = 'bad-url' | 'not-https' | 'port' | 'userinfo' | 'ip-literal' | 'private-host';
export type N8nGuardReason = N8nParseReason | 'dns' | 'private-address' | 'redirect' | 'too-large' | 'timeout' | 'bad-response';

/**
 * Every refusal or failure of a guarded request. The message holds the reason and at most an HTTP status or a Node
 * error code: never the API key, never the response body.
 */
export class N8nGuardError extends Error {
  readonly reason: N8nGuardReason;
  readonly status?: number;
  readonly code?: string;
  constructor(reason: N8nGuardReason, detail: { status?: number; code?: string } = {}) {
    const status = Number.isInteger(detail.status) ? detail.status : undefined;
    const code = typeof detail.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(detail.code) ? detail.code : undefined;
    super(`n8n request refused: ${reason}${status !== undefined ? ` (HTTP ${status})` : ''}${code ? ` [${code}]` : ''}`);
    this.name = 'N8nGuardError';
    this.reason = reason;
    if (status !== undefined) this.status = status;
    if (code) this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// URL

export type N8nUrl = { ok: true; origin: string; host: string; basePath: string } | { ok: false; reason: N8nParseReason };

/**
 * WHATWG URL; https only; port empty or 443; no userinfo; no IP literal (after URL normalisation, so `0x7f.1` and
 * `2130706433` count, and `[::1]` once the brackets are stripped); no local or internal names. The path is kept only
 * as a base path prefix (query and fragment dropped).
 */
export function parseN8nUrl(raw: string): N8nUrl {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'bad-url' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'not-https' };
  if (u.port !== '' && u.port !== '443') return { ok: false, reason: 'port' };
  if (u.username !== '' || u.password !== '') return { ok: false, reason: 'userinfo' };
  let host = u.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (net.isIP(host) !== 0) return { ok: false, reason: 'ip-literal' };
  // Trailing dots name the same host (`foo.internal.`, `lab.datonum.com..`): drop them all before the name checks,
  // and use this one normalised host for DNS, SNI and Host too (QA17).
  host = host.replace(/\.+$/, '');
  if (host === '' || host.includes('..')) return { ok: false, reason: 'bad-url' };
  if (net.isIP(host) !== 0) return { ok: false, reason: 'ip-literal' };
  if (!host.includes('.')) return { ok: false, reason: 'private-host' }; // localhost and single-label names
  for (const s of [...PRIVATE_SUFFIXES, ...N8N_DENY_HOST_SUFFIXES]) {
    if (host === s || host.endsWith(`.${s}`)) return { ok: false, reason: 'private-host' };
  }
  const basePath = u.pathname.replace(/\/+$/, '');
  return { ok: true, origin: `https://${host}`, host, basePath };
}

// ---------------------------------------------------------------------------------------------------------------
// Addresses

const V4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], // Docker's default bridge and Compose networks
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
// ::ffff:0:0/96 (IPv4-mapped) and 64:ff9b::/96 (NAT64) are refused outright, whatever IPv4 they embed (QA15):
// lookup(all, verbatim) returns IPv4 answers as IPv4 and the VPS has no DNS64, so a real n8n host never lands there.
// They are checked in isBlockedAddress, not listed here: net.BlockList matches IPv4 addresses against an
// ::ffff:0:0/96 rule, so listing it would block every IPv4 address.
const V6_BLOCKED: Array<[string, number]> = [
  ['::', 128], ['::1', 128], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
];

const BLOCKED = new net.BlockList();
for (const [a, p] of V4_BLOCKED) BLOCKED.addSubnet(a, p, 'ipv4');
for (const [a, p] of V6_BLOCKED) BLOCKED.addSubnet(a, p, 'ipv6');

/** An IPv6 address (zone id dropped) as eight 16-bit groups, or null. Takes the dotted tail form too, so
 * `::ffff:1.2.3.4` and `::ffff:102:304` come out the same. */
function v6Groups(ip: string): number[] | null {
  const s = ip.split('%')[0]!;
  if (!net.isIPv6(s)) return null;
  const split = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (g.includes('.')) {
        if (!net.isIPv4(g)) return null;
        const o = g.split('.').map(Number) as [number, number, number, number];
        out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  const dbl = s.indexOf('::');
  const head = split(dbl >= 0 ? s.slice(0, dbl) : s);
  const tail = dbl >= 0 ? split(s.slice(dbl + 2)) : [];
  if (!head || !tail) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (dbl < 0 && fill !== 0)) return null;
  const groups = [...head, ...new Array<number>(dbl >= 0 ? fill : 0).fill(0), ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * One N8N_DENY_IPS entry: a single address, or a subnet in CIDR form (`51.15.20.0/24`, the VPS's IPv6 `/64`). Anything
 * else (not an IP, a prefix out of range, a second `/`) is null.
 */
export function parseDenyEntry(d: string): { addr: string; prefix: number | null; family: 'ipv4' | 'ipv6' } | null {
  const [addr = '', prefix, extra] = d.split('/');
  const f = net.isIP(addr);
  if (!f || extra !== undefined) return null;
  const family = f === 4 ? 'ipv4' : 'ipv6';
  if (prefix === undefined) return { addr, prefix: null, family };
  if (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (f === 4 ? 32 : 128)) return { addr, prefix: Number(prefix), family };
  return null;
}

/** The entries of an N8N_DENY_IPS list that `isBlockedAddress` skips (so a typo does not silently block nothing). */
export const skippedDenyEntries = (list: string[]): string[] => list.filter((d) => parseDenyEntry(d) === null);

/**
 * True when `ip` must never be connected to: the private, reserved and special ranges, anything outside 2000::/3 for
 * IPv6 (which takes in every IPv4-mapped ::ffff:0:0/96 and NAT64 64:ff9b::/96 address, whatever IPv4 it embeds,
 * QA15), every address and CIDR subnet in `denyIps` (the VPS's own), and anything that is not an IP address.
 */
export function isBlockedAddress(ip: string, denyIps: string[]): boolean {
  const deny = new net.BlockList();
  for (const d of denyIps) {
    const e = parseDenyEntry(d);
    if (!e) continue; // not an address or subnet: skipped (startServer logs it once)
    if (e.prefix === null) deny.addAddress(e.addr, e.family);
    else deny.addSubnet(e.addr, e.prefix, e.family);
  }
  const v4 = (a: string) => BLOCKED.check(a, 'ipv4') || deny.check(a, 'ipv4');
  if (net.isIPv4(ip)) return v4(ip);
  const g = v6Groups(ip);
  if (!g) return true;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d), in either spelling: refused outright (QA15).
  if (zeros(0, 5) && g[5] === 0xffff) return true;
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return true;
  if ((g[0]! & 0xe000) !== 0x2000) return true; // outside 2000::/3 (global unicast)
  const canonical = g.map((x) => x.toString(16)).join(':');
  return BLOCKED.check(canonical, 'ipv6') || deny.check(canonical, 'ipv6');
}

/**
 * N8N_DENY_IPS as a list: an array or a comma list, each entry trimmed, blanks skipped; missing is empty. Entries are single
 * addresses or CIDR subnets (isBlockedAddress reads both).
 */
export function denyIpList(v: string[] | string | undefined | null): string[] {
  const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return items.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------------------------------------------
// DNS

export type LookupAll = (host: string, options: { all: true; verbatim: boolean }) => Promise<Array<{ address: string; family: number }>>;
export type Resolved = { ok: true; address: string; family: 4 | 6 } | { ok: false; reason: 'dns' | 'private-address' };

/** Resolve `host` ourselves; refuse if any answer is blocked; use the first answer. */
export async function resolvePublic(
  host: string,
  deps: { lookup?: LookupAll; isBlocked?: (ip: string) => boolean } = {},
): Promise<Resolved> {
  const lookup: LookupAll = deps.lookup ?? ((h, o) => dnsPromises.lookup(h, o));
  const isBlocked = deps.isBlocked ?? ((ip: string) => isBlockedAddress(ip, []));
  let list: Array<{ address: string; family: number }>;
  try {
    list = await lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: 'dns' };
  }
  if (!Array.isArray(list) || list.length === 0) return { ok: false, reason: 'dns' };
  for (const a of list) {
    if (typeof a?.address !== 'string' || isBlocked(a.address)) return { ok: false, reason: 'private-address' };
  }
  const first = list[0]!;
  const family = net.isIP(first.address.split('%')[0]!);
  if (family !== 4 && family !== 6) return { ok: false, reason: 'private-address' };
  return { ok: true, address: first.address, family };
}

// ---------------------------------------------------------------------------------------------------------------
// The pinned request

/**
 * A lookup that always answers with the address already checked. Node 22's net.connect calls a custom lookup with
 * `{ all: true }` (autoSelectFamily) and then expects an array (P9).
 */
export function pinnedLookup(address: string, family: 4 | 6): net.LookupFunction {
  return ((_host: string, options: unknown, cb?: unknown) => {
    const callback = (typeof options === 'function' ? options : cb) as (err: Error | null, a: unknown, f?: number) => void;
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
    if (all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  }) as net.LookupFunction;
}

export type RequestFn = (options: https.RequestOptions, cb: (res: IncomingMessage) => void) => ClientRequest;

const failure = (e: unknown) => new N8nGuardError('bad-response', { code: (e as { code?: unknown })?.code as string | undefined });

/**
 * One GET to `address` for `host` (SNI and certificate checked against `host`), straight to the address: agent:
 * false, no proxy. A 3xx is refused, never followed; a body over maxBytes, a total time over timeoutMs (one one-shot
 * timer per request) and a body that is not JSON are refused. Every exit clears the timer; every refusal destroys the
 * request.
 */
export function pinnedRequest(
  o: { origin: string; host: string; address: string; family: 4 | 6; path: string; headers: Record<string, string>; maxBytes?: number; timeoutMs?: number },
  deps: { request: RequestFn } = { request: https.request },
): Promise<{ status: number; json: unknown }> {
  const maxBytes = o.maxBytes ?? N8N_MAX_BYTES;
  const timeoutMs = o.timeoutMs ?? N8N_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let done = false;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    const fail = (e: N8nGuardError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res?.destroy();
      req?.destroy();
      reject(e);
    };
    const succeed = (v: { status: number; json: unknown }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => fail(new N8nGuardError('timeout')), timeoutMs); // timer-ok: per-request timeout

    const onResponse = (r: IncomingMessage) => {
      res = r;
      if (done) {
        r.destroy();
        return;
      }
      const status = r.statusCode ?? 0;
      if (status >= 300 && status < 400) return fail(new N8nGuardError('redirect', { status }));
      if (status < 100 || status > 599) return fail(new N8nGuardError('bad-response'));
      const declared = Number(r.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) return fail(new N8nGuardError('too-large', { status }));
      const chunks: Buffer[] = [];
      let size = 0;
      r.on('data', (c: Buffer) => {
        if (done) return;
        size += c.length;
        if (size > maxBytes) return fail(new N8nGuardError('too-large', { status }));
        chunks.push(c);
      });
      r.on('end', () => {
        if (done) return;
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return fail(new N8nGuardError('bad-response', { status }));
        }
        succeed({ status, json });
      });
      r.on('error', (e) => fail(failure(e)));
      r.on('close', () => fail(new N8nGuardError('bad-response', { status }))); // closed before 'end'
    };

    // autoSelectFamily is a net.connect option that https.request passes through; @types/node leaves it off RequestOptions.
    const options: https.RequestOptions & { autoSelectFamily: boolean } = {
      host: o.host,
      servername: o.host,
      port: 443,
      path: o.path,
      method: 'GET',
      headers: o.headers,
      lookup: pinnedLookup(o.address, o.family),
      autoSelectFamily: false,
      agent: false,
      rejectUnauthorized: true,
    };
    try {
      req = deps.request(options, onResponse);
    } catch (e) {
      fail(failure(e));
      return;
    }
    req.on('error', (e) => fail(failure(e)));
    req.end();
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The guarded GET

export type GuardDeps = { lookup: LookupAll; isBlocked: (ip: string) => boolean; request: RequestFn };

/**
 * parse → resolve (every call) → pinned request with X-N8N-API-KEY. The key goes into the headers only after both
 * checks pass. A non-2xx answer is refused as `bad-response` with its status. Production code calls guardedGet; this
 * form exists so a test can pass its own deps.
 */
export async function guardedGetWith(deps: GuardDeps, baseUrl: string, path: string, apiKey: string): Promise<unknown> {
  const u = parseN8nUrl(baseUrl);
  if (!u.ok) throw new N8nGuardError(u.reason);
  if (!path.startsWith('/')) throw new N8nGuardError('bad-url');
  const r = await resolvePublic(u.host, { lookup: deps.lookup, isBlocked: deps.isBlocked });
  if (!r.ok) throw new N8nGuardError(r.reason);
  const { status, json } = await pinnedRequest(
    {
      origin: u.origin,
      host: u.host,
      address: r.address,
      family: r.family,
      path: u.basePath + path,
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'X-N8N-API-KEY': apiKey },
    },
    { request: deps.request },
  );
  if (status < 200 || status > 299) throw new N8nGuardError('bad-response', { status });
  return json;
}

/** A GET on a client's n8n instance: the system resolver, the default block list plus env.N8N_DENY_IPS. */
export function guardedGet(env: { N8N_DENY_IPS?: string[] | string }, baseUrl: string, path: string, apiKey: string): Promise<unknown> {
  const deny = denyIpList(env.N8N_DENY_IPS);
  return guardedGetWith(
    {
      lookup: (h, o) => dnsPromises.lookup(h, o),
      isBlocked: (ip) => isBlockedAddress(ip, deny),
      request: https.request,
    },
    baseUrl,
    path,
    apiKey,
  );
}
