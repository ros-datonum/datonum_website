// The n8n fetch guard (Task 14): the client controls the n8n URL, so this module is the only thing between that URL and
// the VPS's internal network and cloud metadata. Stubs stand in for DNS and https.request; one test runs the real
// https.request against a local TLS server on Node 22 defaults (P9). No production test hook exists (P36): the test
// injects the block list, port and CA only through the deps parameter of guardedGetWith.
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import * as https from 'node:https';
import type { RequestOptions } from 'node:https';
import type { AddressInfo } from 'node:net';
import * as net from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  N8N_DENY_HOST_SUFFIXES,
  N8N_MAX_BYTES,
  N8N_TIMEOUT_MS,
  N8nGuardError,
  denyIpList,
  guardedGet,
  guardedGetWith,
  isBlockedAddress,
  parseDenyEntry,
  skippedDenyEntries,
  parseN8nUrl,
  pinnedLookup,
  pinnedRequest,
  resolvePublic,
} from '../../worker/lib/n8nGuard';
import { tempDir } from './env';

const KEY = 'n8n_api_SECRET-KEY-1234567890';
const DENY = ['51.15.20.30', '2a01:4f8:1:2::3'];

type Answer = { address: string; family: number };
const answers = (...ips: string[]): Answer[] => ips.map((address) => ({ address, family: net.isIP(address) }));
const lookupOf = (...ips: string[]) => vi.fn(async () => answers(...ips));

type Reply = 'stall' | { status: number; headers?: Record<string, string>; body?: string | Buffer };

/** A stub for https.request: records the options and answers each request with `reply`. */
function stubRequest(reply: Reply | ((o: RequestOptions) => Reply)) {
  const calls: RequestOptions[] = [];
  const reqs: Array<EventEmitter & { destroyed: boolean }> = [];
  const request = vi.fn((o: RequestOptions, cb: (res: IncomingMessage) => void) => {
    calls.push(o);
    const req = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy(this: { destroyed: boolean }) {
        this.destroyed = true;
        return this;
      },
      end() {
        const r = typeof reply === 'function' ? reply(o) : reply;
        if (r === 'stall') return req;
        const res = Object.assign(new PassThrough(), { statusCode: r.status, headers: r.headers ?? {} });
        process.nextTick(() => {
          cb(res as unknown as IncomingMessage);
          res.end(r.body ?? '');
        });
        return req;
      },
    });
    reqs.push(req);
    return req as unknown as ClientRequest;
  });
  return { request, calls, reqs };
}

const ok = (json: unknown): Reply => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) });

async function refusal(p: Promise<unknown>): Promise<N8nGuardError> {
  const e = await p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(N8nGuardError);
  return e as N8nGuardError;
}

describe('parseN8nUrl', () => {
  const refused: Array<[string, string]> = [
    ['http://n8n.acme.io', 'not-https'],
    ['https://n8n.acme.io:5678', 'port'],
    ['https://user:pw@n8n.acme.io', 'userinfo'],
    ['https://10.0.0.5', 'ip-literal'],
    ['https://0x7f.1', 'ip-literal'],
    ['https://2130706433', 'ip-literal'],
    ['https://[::1]', 'ip-literal'],
    ['https://[fd00::1]', 'ip-literal'],
    ['https://localhost', 'private-host'],
    ['https://datonum-db', 'private-host'],
    ['https://foo.internal', 'private-host'],
    ['https://lab.datonum.com', 'private-host'],
    ['https://datonum.com', 'private-host'],
    ['https://n8n.local', 'private-host'],
    ['https://app.localhost', 'private-host'],
    ['https://n8n.lan', 'private-host'],
    ['https://n8n.home.arpa', 'private-host'],
    ['https://foo.internal.', 'private-host'],
    ['https://localhost.', 'private-host'],
    ['https://LAB.Datonum.COM./x', 'private-host'],
    ['https://lab.datonum.com..', 'private-host'],
    ['https://datonum.com..', 'private-host'],
    ['https://datonum-db..', 'private-host'],
    ['https://foo.internal..', 'private-host'],
    ['https://localhost..', 'private-host'],
    ['https://n8n.local..', 'private-host'],
    ['https://.', 'bad-url'],
    ['https://..', 'bad-url'],
    ['not a url', 'bad-url'],
    ['', 'bad-url'],
    ['ftp://n8n.acme.io', 'not-https'],
    ['https://:pw@n8n.acme.io', 'userinfo'],
  ];
  it.each(refused)('refuses %s (%s)', (raw, reason) => {
    expect(parseN8nUrl(raw)).toEqual({ ok: false, reason });
  });

  it('accepts a public https host, port 443 or none, and keeps the path only as a base path prefix', () => {
    expect(parseN8nUrl('https://n8n.acme.io')).toEqual({ ok: true, origin: 'https://n8n.acme.io', host: 'n8n.acme.io', basePath: '' });
    expect(parseN8nUrl('https://N8N.Acme.io:443/')).toEqual({ ok: true, origin: 'https://n8n.acme.io', host: 'n8n.acme.io', basePath: '' });
    expect(parseN8nUrl('https://acme.io/n8n/?x=1#y')).toEqual({ ok: true, origin: 'https://acme.io', host: 'acme.io', basePath: '/n8n' });
    expect(parseN8nUrl('https://notdatonum.com')).toMatchObject({ ok: true, host: 'notdatonum.com' });
  });

  it('strips every trailing dot (QA17): n8n.acme.io. and n8n.acme.io.. parse to host n8n.acme.io', () => {
    for (const raw of ['https://n8n.acme.io.', 'https://n8n.acme.io..', 'https://n8n.acme.io.../api']) {
      expect(parseN8nUrl(raw)).toMatchObject({ ok: true, origin: 'https://n8n.acme.io', host: 'n8n.acme.io' });
    }
  });

  it('denies datonum.com host suffixes', () => {
    expect(N8N_DENY_HOST_SUFFIXES).toEqual(['datonum.com']);
  });
});

describe('parseDenyEntry and skippedDenyEntries (plan 3b, C4)', () => {
  it('reads an address, an IPv4 or IPv6 subnet; anything else is null', () => {
    expect(parseDenyEntry('1.2.3.4')).toEqual({ addr: '1.2.3.4', prefix: null, family: 'ipv4' });
    expect(parseDenyEntry('51.15.20.0/24')).toEqual({ addr: '51.15.20.0', prefix: 24, family: 'ipv4' });
    expect(parseDenyEntry('2a01::/64')).toEqual({ addr: '2a01::', prefix: 64, family: 'ipv6' });
    for (const bad of ['nope', '1.2.3.4/33', '2a01::/129', '1.2.3.4/x', '1.2.3.4/8/8', '']) expect(parseDenyEntry(bad)).toBeNull();
  });
  it('lists the entries isBlockedAddress would skip', () => {
    expect(skippedDenyEntries(['1.2.3.4', 'nope', '2a01::/64', '1.2.3.4/33'])).toEqual(['nope', '1.2.3.4/33']);
  });
});

describe('isBlockedAddress', () => {
  const blocked = [
    '127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.17.0.1', '172.20.0.5', '192.168.1.1',
    '0.0.0.0', '192.0.0.8', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', '64:ff9b::10.0.0.1', '64:ff9b::7f00:1',
    'fd12::1', 'fc00::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '100::1', '2001::1', '2001:db8::1', '2002:7f00:1::1',
    '::127.0.0.1', '1000::1', '4000::1', 'e000::1',
    'not-an-ip', '',
  ];
  it.each(blocked)('blocks %s', (ip) => {
    expect(isBlockedAddress(ip, [])).toBe(true);
  });

  const allowed = ['93.184.216.34', '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e'];
  // QA15: IPv4-mapped and NAT64 addresses are refused outright, even when the embedded IPv4 is public (outside 2000::/3).
  const mappedPublic = ['::ffff:93.184.216.34', '::ffff:5db8:d822', '64:ff9b::5db8:d822', '64:ff9b::93.184.216.34', '::ffff:1.2.3.4', '::ffff:102:304'];
  it.each(mappedPublic)('blocks %s although its embedded IPv4 is public', (ip) => {
    expect(isBlockedAddress(ip, [])).toBe(true);
  });

  it.each(allowed)('allows public %s', (ip) => {
    expect(isBlockedAddress(ip, [])).toBe(false);
  });

  it('blocks every address in denyIps (the VPS), also as an IPv4-mapped address, and ignores bad entries', () => {
    expect(isBlockedAddress('51.15.20.30', DENY)).toBe(true);
    expect(isBlockedAddress('::ffff:51.15.20.30', DENY)).toBe(true);
    expect(isBlockedAddress('2a01:4f8:1:2:0:0:0:3', DENY)).toBe(true);
    expect(isBlockedAddress('51.15.20.31', DENY)).toBe(false);
    expect(isBlockedAddress('8.8.8.8', ['nonsense', '', '8.8.4.4'])).toBe(false);
  });

  it('final fix 6: CIDR entries block their whole subnet, IPv4 and IPv6 (the VPS /64), next to single addresses; bad ones are ignored', () => {
    const cidr = ['51.15.20.0/24', '2a01:4f8:1:2::/64', '95.217.1.1'];
    expect(isBlockedAddress('51.15.20.200', cidr)).toBe(true);
    expect(isBlockedAddress('::ffff:51.15.20.7', cidr)).toBe(true);
    expect(isBlockedAddress('51.15.21.1', cidr)).toBe(false);
    expect(isBlockedAddress('2a01:4f8:1:2:abcd:ef01:2345:6789', cidr)).toBe(true);
    expect(isBlockedAddress('2a01:4f8:1:2::1', cidr)).toBe(true);
    expect(isBlockedAddress('2a01:4f8:1:3::1', cidr)).toBe(false);
    expect(isBlockedAddress('95.217.1.1', cidr)).toBe(true);
    expect(isBlockedAddress('95.217.1.2', cidr)).toBe(false);
    // A bad prefix or address is skipped (never blocks everything, never throws).
    for (const bad of ['8.8.8.0/33', '8.8.8.0/', '8.8.8.0/x', '2a01:4f8::/129', 'nope/24', '8.8.8.0/24/1', '/24']) {
      expect(isBlockedAddress('8.8.8.8', [bad])).toBe(false);
      expect(isBlockedAddress('2a01:4f8::1', [bad])).toBe(false);
    }
    expect(denyIpList(' 51.15.20.0/24 , 2a01:4f8:1:2::/64')).toEqual(['51.15.20.0/24', '2a01:4f8:1:2::/64']);
  });
});

describe('denyIpList (N8N_DENY_IPS)', () => {
  it('takes a comma list or an array, trims, skips blanks; missing is empty and never throws', () => {
    expect(denyIpList(' 51.15.20.30, ,2a01:4f8:1:2::3 ,')).toEqual(DENY);
    expect(denyIpList([' 51.15.20.30 ', '', '2a01:4f8:1:2::3'])).toEqual(DENY);
    expect(denyIpList(undefined)).toEqual([]);
    expect(denyIpList('')).toEqual([]);
  });
});

describe('resolvePublic', () => {
  const privates = ['127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.17.0.1', '172.20.0.5', '192.168.1.1', '::ffff:127.0.0.1', '64:ff9b::a00:1', 'fd12::1', 'fe80::1', DENY[0]!, DENY[1]!];
  it.each(privates)('a host resolving to %s → private-address', async (ip) => {
    const lookup = lookupOf(ip);
    expect(await resolvePublic('n8n.acme.io', { lookup, isBlocked: (a) => isBlockedAddress(a, DENY) })).toEqual({ ok: false, reason: 'private-address' });
    expect(lookup).toHaveBeenCalledWith('n8n.acme.io', { all: true, verbatim: true });
  });

  it('refuses a host with one public and one private answer, in either order', async () => {
    expect(await resolvePublic('n8n.acme.io', { lookup: lookupOf('93.184.216.34', '10.0.0.7') })).toEqual({ ok: false, reason: 'private-address' });
    expect(await resolvePublic('n8n.acme.io', { lookup: lookupOf('::1', '93.184.216.34') })).toEqual({ ok: false, reason: 'private-address' });
  });

  it('uses the first answer when every answer is public', async () => {
    expect(await resolvePublic('n8n.acme.io', { lookup: lookupOf('2606:4700::1', '93.184.216.34') })).toEqual({ ok: true, address: '2606:4700::1', family: 6 });
  });

  it('a lookup failure or no answers → dns', async () => {
    const fail = vi.fn(async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND nope.acme.io'), { code: 'ENOTFOUND' });
    });
    expect(await resolvePublic('nope.acme.io', { lookup: fail })).toEqual({ ok: false, reason: 'dns' });
    expect(await resolvePublic('nope.acme.io', { lookup: vi.fn(async () => []) })).toEqual({ ok: false, reason: 'dns' });
  });
});

describe('pinnedLookup', () => {
  it('honours options.all (P9): { all: true } → [{ address, family }], {} → (address, family)', () => {
    const lookup = pinnedLookup('93.184.216.34', 4);
    const all = vi.fn();
    lookup('n8n.acme.io', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
    const one = vi.fn();
    lookup('n8n.acme.io', {}, one);
    expect(one).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });
});

describe('pinnedRequest', () => {
  const base = { origin: 'https://n8n.acme.io', host: 'n8n.acme.io', address: '93.184.216.34', family: 4 as const, path: '/api/v1/workflows', headers: { 'X-N8N-API-KEY': KEY } };
  afterEach(() => {
    vi.useRealTimers();
  });

  it('connects directly to the pinned address with TLS verification and SNI for the host', async () => {
    const s = stubRequest(ok({ data: [] }));
    expect(await pinnedRequest(base, { request: s.request })).toEqual({ status: 200, json: { data: [] } });
    const o = s.calls[0]!;
    expect(o).toMatchObject({
      host: 'n8n.acme.io', servername: 'n8n.acme.io', port: 443, path: '/api/v1/workflows', method: 'GET',
      autoSelectFamily: false, agent: false, rejectUnauthorized: true,
    });
    expect(o.headers).toMatchObject({ 'X-N8N-API-KEY': KEY });
    expect(typeof o.lookup).toBe('function');
  });

  it('returns the status and JSON of a non-2xx answer', async () => {
    const s = stubRequest({ status: 401, body: '{"message":"unauthorized"}' });
    expect(await pinnedRequest(base, { request: s.request })).toEqual({ status: 401, json: { message: 'unauthorized' } });
  });

  it('a 302 → redirect, never followed (no second request)', async () => {
    const s = stubRequest({ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    const e = await refusal(pinnedRequest(base, { request: s.request }));
    expect(e.reason).toBe('redirect');
    expect(s.request).toHaveBeenCalledTimes(1);
    expect(s.reqs[0]!.destroyed).toBe(true);
  });

  it('a 9 MiB body → too-large', async () => {
    const s = stubRequest({ status: 200, body: Buffer.alloc(9 * 1024 * 1024, 0x20) });
    expect(N8N_MAX_BYTES).toBe(8 * 1024 * 1024);
    const e = await refusal(pinnedRequest(base, { request: s.request }));
    expect(e.reason).toBe('too-large');
    expect(s.reqs[0]!.destroyed).toBe(true);
  });

  it('a Content-Length over the limit → too-large before reading the body', async () => {
    const s = stubRequest({ status: 200, headers: { 'content-length': String(N8N_MAX_BYTES + 1) }, body: '{}' });
    expect((await refusal(pinnedRequest(base, { request: s.request }))).reason).toBe('too-large');
  });

  it('a server that stalls → timeout at 10 s (one-shot timer), and the request is destroyed', async () => {
    vi.useFakeTimers();
    const s = stubRequest('stall');
    const p = pinnedRequest(base, { request: s.request });
    let settled = false;
    p.catch(() => {}).finally(() => (settled = true));
    expect(N8N_TIMEOUT_MS).toBe(10_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const e = await refusal(p);
    expect(e.reason).toBe('timeout');
    expect(s.reqs[0]!.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its timer on success, redirect and error', async () => {
    vi.useFakeTimers();
    await pinnedRequest(base, { request: stubRequest(ok({})).request });
    expect(vi.getTimerCount()).toBe(0);
    await refusal(pinnedRequest(base, { request: stubRequest({ status: 301 }).request }));
    expect(vi.getTimerCount()).toBe(0);
    const s = stubRequest('stall');
    const p = pinnedRequest(base, { request: s.request });
    s.reqs[0]!.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const e = await refusal(p);
    expect(e.reason).toBe('bad-response');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a non-JSON body → bad-response, with only a short status in the message', async () => {
    const html = '<html>secret page body</html>';
    const e = await refusal(pinnedRequest(base, { request: stubRequest({ status: 200, body: html }).request }));
    expect(e.reason).toBe('bad-response');
    expect(e.status).toBe(200);
    expect(e.message).not.toContain('secret page body');
  });
});

describe('guardedGet / guardedGetWith', () => {
  const refusedUrls = [
    'http://n8n.acme.io', 'https://n8n.acme.io:5678', 'https://user:pw@n8n.acme.io', 'https://10.0.0.5', 'https://0x7f.1',
    'https://2130706433', 'https://[::1]', 'https://[fd00::1]', 'https://localhost', 'https://datonum-db', 'https://foo.internal', 'https://lab.datonum.com',
    'https://lab.datonum.com..', 'https://datonum.com..', 'https://datonum-db..', 'https://foo.internal..', 'https://localhost..', 'https://n8n.local..',
  ];
  const privateAnswers = ['127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.17.0.1', '172.20.0.5', '192.168.1.1', '::ffff:127.0.0.1', '64:ff9b::a00:1', 'fd12::1', 'fe80::1', DENY[0]!];

  it('key never sent to refused host', async () => {
    const cases: Array<{ url: string; lookup: ReturnType<typeof lookupOf>; reason: string }> = [
      ...refusedUrls.map((url) => ({ url, lookup: lookupOf('93.184.216.34'), reason: '' })),
      ...privateAnswers.map((ip) => ({ url: 'https://n8n.acme.io', lookup: lookupOf(ip), reason: 'private-address' })),
      { url: 'https://n8n.acme.io', lookup: lookupOf('93.184.216.34', '10.0.0.7'), reason: 'private-address' },
    ];
    for (const c of cases) {
      const s = stubRequest(ok({}));
      const e = await refusal(guardedGetWith({ lookup: c.lookup, request: s.request, isBlocked: (ip) => isBlockedAddress(ip, DENY) }, c.url, '/api/v1/workflows?limit=1', KEY));
      if (c.reason) expect(e.reason).toBe(c.reason);
      expect(s.request).not.toHaveBeenCalled();
      expect(e.message).not.toContain(KEY);
      expect(JSON.stringify(e)).not.toContain(KEY);
    }
  });

  it('uses the one normalised host (trailing dots stripped) for DNS, SNI and Host', async () => {
    const lookup = lookupOf('93.184.216.34');
    const s = stubRequest(ok({}));
    await guardedGetWith({ lookup, request: s.request, isBlocked: (ip) => isBlockedAddress(ip, []) }, 'https://n8n.acme.io..', '/api/v1/workflows', KEY);
    expect(lookup).toHaveBeenCalledWith('n8n.acme.io', { all: true, verbatim: true });
    expect(s.calls[0]).toMatchObject({ host: 'n8n.acme.io', servername: 'n8n.acme.io' });
  });

  it('URL refusals happen before any DNS lookup', async () => {
    for (const url of refusedUrls) {
      const lookup = lookupOf('93.184.216.34');
      const s = stubRequest(ok({}));
      await refusal(guardedGetWith({ lookup, request: s.request, isBlocked: (ip) => isBlockedAddress(ip, []) }, url, '/api/v1/workflows', KEY));
      expect(lookup).not.toHaveBeenCalled();
    }
  });

  it('rebinding stays pinned: the request uses the first answer, and a second lookup never happens', async () => {
    const lookup = vi.fn().mockResolvedValueOnce(answers('93.184.216.34')).mockResolvedValueOnce(answers('127.0.0.1'));
    const s = stubRequest(ok({ data: [1] }));
    const json = await guardedGetWith({ lookup, request: s.request, isBlocked: (ip) => isBlockedAddress(ip, []) }, 'https://acme.io/n8n/', '/api/v1/workflows?limit=1', KEY);
    expect(json).toEqual({ data: [1] });
    const o = s.calls[0]!;
    expect(o.path).toBe('/n8n/api/v1/workflows?limit=1');
    expect(o.host).toBe('acme.io');
    expect(o.headers).toMatchObject({ 'X-N8N-API-KEY': KEY, 'Accept-Encoding': 'identity' });
    const lk = o.lookup as unknown as (h: string, opts: object, cb: (...a: unknown[]) => void) => void;
    const all = vi.fn();
    lk('acme.io', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
    const one = vi.fn();
    lk('acme.io', {}, one);
    expect(one).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('resolves again on every call', async () => {
    const lookup = lookupOf('93.184.216.34');
    const deps = { lookup, request: stubRequest(ok({})).request, isBlocked: (ip: string) => isBlockedAddress(ip, []) };
    await guardedGetWith(deps, 'https://n8n.acme.io', '/a', KEY);
    await guardedGetWith(deps, 'https://n8n.acme.io', '/b', KEY);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('a non-2xx answer → bad-response carrying the status, without the key or the body', async () => {
    const s = stubRequest({ status: 401, body: '{"message":"bad key ' + 'x'.repeat(20) + '"}' });
    const e = await refusal(guardedGetWith({ lookup: lookupOf('93.184.216.34'), request: s.request, isBlocked: () => false }, 'https://n8n.acme.io', '/api/v1/workflows', KEY));
    expect(e).toMatchObject({ reason: 'bad-response', status: 401 });
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain('bad key');
  });

  it('refuses a path that does not start with /', async () => {
    const s = stubRequest(ok({}));
    await refusal(guardedGetWith({ lookup: lookupOf('93.184.216.34'), request: s.request, isBlocked: () => false }, 'https://n8n.acme.io', 'api/v1', KEY));
    expect(s.request).not.toHaveBeenCalled();
  });

  it('guardedGet refuses the same URLs whatever the env holds (no test hook reachable from env, P36)', async () => {
    const env = { N8N_DENY_IPS: [], TEST_HOOKS: '1', N8N_TEST_HOSTS: 'localhost,datonum-db', N8N_BLOCKLIST: '' } as unknown as Parameters<typeof guardedGet>[0];
    for (const url of refusedUrls) await refusal(guardedGet(env, url, '/api/v1/workflows', KEY));
    await refusal(guardedGet({ N8N_DENY_IPS: undefined } as unknown as Parameters<typeof guardedGet>[0], 'https://localhost', '/x', KEY));
  });

  it('the module reads no environment variables and has no test switch', () => {
    const src = readFileSync('worker/lib/n8nGuard.ts', 'utf8');
    expect(src).not.toMatch(/process\.env|TEST_HOOKS|N8N_TEST/);
  });
});

describe('integration: real https.request against a local TLS server (Node 22 defaults)', () => {
  const HOST = 'n8n.acme.test';
  let server: https.Server;
  let port = 0;
  let ca = '';
  let seen: { servername?: string | false; key?: string; host?: string; path?: string; encoding?: string; remote?: string } = {};

  beforeAll(async () => {
    const dir = tempDir('n8n-guard-tls-');
    const keyFile = join(dir, 'key.pem');
    const certFile = join(dir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`, '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', keyFile, '-out', certFile,
    ], { stdio: 'ignore' });
    ca = readFileSync(certFile, 'utf8');
    server = https.createServer({ key: readFileSync(keyFile), cert: ca }, (req, res) => {
      const tls = req.socket as unknown as { servername?: string | false };
      seen = { servername: tls.servername, key: req.headers['x-n8n-api-key'] as string, host: req.headers.host, path: req.url, encoding: req.headers['accept-encoding'], remote: req.socket.remoteAddress };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'wf1' }] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  // The test's own deps: a lookup naming 127.0.0.1, a block list that lets only that address through, and a request
  // that adds the test CA and the server's port. Everything else (pinned lookup, SNI, agent: false) is the module's.
  // On proxies: Node 22's https.request reads HTTPS_PROXY only with NODE_USE_ENV_PROXY, and then only through the
  // global agent; the module passes agent: false, so it never uses a proxy agent. This test does not try to prove that.
  const testDeps = (withCa: boolean) => ({
    lookup: vi.fn(async () => answers('127.0.0.1')),
    isBlocked: (ip: string) => ip !== '127.0.0.1' && isBlockedAddress(ip, []),
    request: ((o: RequestOptions, cb: (res: IncomingMessage) => void) => https.request({ ...o, port, ...(withCa ? { ca } : {}) }, cb)) as typeof https.request,
  });

  it('fetches JSON through the pinned lookup with SNI and the key, on Node 22 defaults', async () => {
    expect(process.versions.node.split('.')[0], 'P9: this test must run on Node 22 (custom lookup called with { all: true } by default)').toBe('22');
    expect(net.getDefaultAutoSelectFamily(), 'P9: run on Node 22 defaults, without --no-network-family-autoselection').toBe(true);
    const deps = testDeps(true);
    const json = await guardedGetWith(deps, `https://${HOST}`, '/api/v1/workflows?limit=1', KEY);
    expect(json).toEqual({ data: [{ id: 'wf1' }] });
    // Host carries the port only because the test server is not on 443.
    expect(seen).toMatchObject({ servername: HOST, key: KEY, host: `${HOST}:${port}`, path: '/api/v1/workflows?limit=1', encoding: 'identity', remote: '127.0.0.1' });
    expect(deps.lookup).toHaveBeenCalledTimes(1);
  });

  it('refuses the server without the test CA (certificates are verified)', async () => {
    const e = await refusal(guardedGetWith(testDeps(false), `https://${HOST}`, '/api/v1/workflows', KEY));
    expect(e.reason).toBe('bad-response');
    expect(e.message).not.toContain(KEY);
  });
});
