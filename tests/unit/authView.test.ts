import { describe, expect, test } from 'vitest';
import {
  authStep, codeDigits, codeSentLine, COPY, formatCountdown, initialAuth, isEmail, noticeCopy, noticeParts, providerStartHref, resendLine, safeReturnPath,
  type AuthState,
} from '../../src/lib/authView';

const at = (s: Partial<AuthState>): AuthState => ({ ...initialAuth, ...s });

describe('copy from the Auth board', () => {
  test('state 1', () => {
    expect(COPY.title).toBe('Sign in to Datonum');
    expect(COPY.sub).toBe('Your scans, reports and orders.');
    expect(COPY.google).toBe('Continue with Google');
    expect(COPY.microsoft).toBe('Continue with Microsoft');
    expect(COPY.emailLabel).toBe('Work email');
    expect(COPY.emailCta).toBe('Email me a code');
    expect(COPY.fineprint).toBe('No password. New here? This creates your account.');
  });
  test('state 2', () => {
    expect(COPY.codeTitle).toBe('Check your email');
    expect(COPY.back).toBe('Use a different email');
    expect(COPY.codeCta).toBe('Continue');
    expect(codeSentLine('ros@acme.io')).toBe('We sent a 6-digit code to ros@acme.io. It works for 10 minutes.');
  });
  test('state 3', () => {
    expect(COPY.wrong).toBe('That code doesn’t match. Check the last email we sent, or get a new code.');
    expect(COPY.sendNew).toBe('Send a new code');
  });
});

describe('formatCountdown', () => {
  test.each([[24, '0:24'], [30, '0:30'], [5, '0:05'], [0, '0:00'], [65, '1:05'], [600, '10:00'], [-3, '0:00']])('%i -> %s', (n, out) => {
    expect(formatCountdown(n)).toBe(out);
  });
  test('rounds a fractional retry up', () => expect(formatCountdown(24.2)).toBe('0:25'));
});

describe('resendLine', () => {
  test('counting down', () => expect(resendLine(24)).toEqual({ before: 'No email? Check spam, or ', action: null, wait: 'resend in 0:24', after: '.' }));
  test('ready', () => expect(resendLine(0)).toEqual({ before: 'No email? Check spam, or ', action: 'send a new code', wait: null, after: '.' }));
});

describe('input helpers', () => {
  test('codeDigits strips spaces and non-digits, caps at 6', () => {
    expect(codeDigits('482 913')).toBe('482913');
    expect(codeDigits('482-913 99')).toBe('482913');
    expect(codeDigits('abc')).toBe('');
  });
  test('isEmail', () => {
    expect(isEmail('ros@acme.io')).toBe(true);
    expect(isEmail(' ros@acme.io ')).toBe(true);
    for (const bad of ['', 'ros', 'ros@', 'ros@acme', 'a b@acme.io', '@acme.io']) expect(isEmail(bad)).toBe(false);
  });
  test('safeReturnPath keeps same-site paths only', () => {
    expect(safeReturnPath('/account?probe=1')).toBe('/account?probe=1');
    expect(safeReturnPath('/account/report?id=X')).toBe('/account/report?id=X');
    for (const bad of [null, '', 'account', '//evil.example', '/\\evil.example', 'https://evil.example', '/a\\b', 'javascript:alert(1)']) {
      expect(safeReturnPath(bad)).toBe('/account');
    }
  });
});

describe('authStep', () => {
  test('email -> sending -> code, countdown from the API', () => {
    let s = authStep(initialAuth, { type: 'submit-email', email: 'ros@acme.io' });
    expect(s).toMatchObject({ step: 'sending', email: 'ros@acme.io', prev: 'email' });
    s = authStep(s, { type: 'code-sent', resendAfter: 30 });
    expect(s).toMatchObject({ step: 'code', resendIn: 30, notice: null });
  });
  test('a bad email never leaves the email step', () => {
    const s = authStep(initialAuth, { type: 'submit-email', email: 'nope' });
    expect(s).toMatchObject({ step: 'email', notice: { kind: 'bad_email' } });
  });
  test('submit-email is ignored outside the email step', () => {
    const s = at({ step: 'code', email: 'a@b.co' });
    expect(authStep(s, { type: 'submit-email', email: 'x@y.co' })).toBe(s);
  });
  test('a failed first send returns to the email step with the reason and retry time', () => {
    const sending = at({ step: 'sending', prev: 'email', email: 'ros@acme.io' });
    const s = authStep(sending, { type: 'send-failed', reason: 'too_many', retryAfter: 45 });
    expect(s).toMatchObject({ step: 'email', resendIn: 45, notice: { kind: 'too_many' } });
  });
  test('a failed resend stays on the code step', () => {
    const sending = at({ step: 'sending', prev: 'code', email: 'ros@acme.io' });
    expect(authStep(sending, { type: 'send-failed', reason: 'mail_failed' })).toMatchObject({ step: 'code', notice: { kind: 'mail_failed' } });
  });
  test('tick counts down and clears the too_many notice at zero', () => {
    let s = at({ step: 'email', resendIn: 2, notice: { kind: 'too_many' } });
    s = authStep(s, { type: 'tick' });
    expect(s).toMatchObject({ resendIn: 1, notice: { kind: 'too_many' } });
    s = authStep(s, { type: 'tick' });
    expect(s).toMatchObject({ resendIn: 0, notice: null });
    expect(authStep(s, { type: 'tick' }).resendIn).toBe(0);
  });
  test('code -> verifying -> done', () => {
    let s = authStep(at({ step: 'code', email: 'a@b.co' }), { type: 'submit-code' });
    expect(s.step).toBe('verifying');
    s = authStep(s, { type: 'verified' });
    expect(s.step).toBe('done');
  });
  test('wrong and expired, then editing returns to the code step', () => {
    const v = at({ step: 'verifying', email: 'a@b.co' });
    const w = authStep(v, { type: 'rejected', reason: 'wrong_code' });
    expect(w.step).toBe('wrong');
    expect(authStep(w, { type: 'edit' }).step).toBe('code');
    const x = authStep(v, { type: 'rejected', reason: 'expired' });
    expect(x.step).toBe('expired');
    expect(authStep(x, { type: 'submit-code' }).step).toBe('verifying');
  });
  test('an unreachable server while verifying returns to the code step with a network notice', () => {
    const s = authStep(at({ step: 'verifying', email: 'a@b.co' }), { type: 'verify-failed' });
    expect(s).toMatchObject({ step: 'code', notice: { kind: 'network' } });
  });
  test('submit-code is ignored while verifying or on the email step', () => {
    const v = at({ step: 'verifying' });
    expect(authStep(v, { type: 'submit-code' })).toBe(v);
    expect(authStep(initialAuth, { type: 'submit-code' })).toBe(initialAuth);
  });
  test('resend: only when the countdown is over from code; always from wrong or expired', () => {
    const waiting = at({ step: 'code', email: 'a@b.co', resendIn: 10 });
    expect(authStep(waiting, { type: 'resend' })).toBe(waiting);
    expect(authStep({ ...waiting, resendIn: 0 }, { type: 'resend' })).toMatchObject({ step: 'sending', prev: 'code' });
    expect(authStep(at({ step: 'wrong', email: 'a@b.co', resendIn: 12 }), { type: 'resend' })).toMatchObject({ step: 'sending', prev: 'wrong' });
    expect(authStep(at({ step: 'expired', email: 'a@b.co' }), { type: 'resend' })).toMatchObject({ step: 'sending', prev: 'expired' });
  });
  test('a resend that works lands on the code step with a fresh countdown', () => {
    const s = authStep(at({ step: 'sending', prev: 'wrong', email: 'a@b.co' }), { type: 'code-sent', resendAfter: 30 });
    expect(s).toMatchObject({ step: 'code', resendIn: 30, notice: null });
  });
  test('change-email goes back to state 1 and keeps the address', () => {
    const s = authStep(at({ step: 'wrong', email: 'a@b.co', resendIn: 9 }), { type: 'change-email' });
    expect(s).toMatchObject({ step: 'email', email: 'a@b.co', resendIn: 0, notice: null });
  });
});

describe('noticeCopy', () => {
  test('one line per notice', () => {
    expect(noticeCopy({ kind: 'bad_email' }, 0)).toBe('Enter an email like name@company.com.');
    expect(noticeCopy({ kind: 'too_many' }, 45)).toBe('Too many codes requested. Try again in 0:45.');
    expect(noticeCopy({ kind: 'mail_failed' }, 0)).toBe('We couldn’t send the email. Try again in a minute, or continue with Google or Microsoft.');
    expect(noticeCopy({ kind: 'network' }, 0)).toBe('We couldn’t reach the server. Check your connection and try again.');
  });
});

describe('noticeParts (the live region says the sentence once; the countdown ticks outside it)', () => {
  test('only the too-many notice has a wait, and only the wait changes with time', () => {
    expect(noticeParts({ kind: 'too_many' }, 45)).toEqual({ alert: 'Too many codes requested.', wait: 'Try again in 0:45.' });
    expect(noticeParts({ kind: 'too_many' }, 44).alert).toBe(noticeParts({ kind: 'too_many' }, 45).alert);
    for (const kind of ['bad_email', 'mail_failed', 'network'] as const) {
      expect(noticeParts({ kind }, 30).wait, kind).toBe('');
      expect(noticeParts({ kind }, 30).alert, kind).toBe(noticeCopy({ kind }, 30));
    }
  });
});

describe('providerStartHref (plan 4: the tips-and-offers box)', () => {
  test('carries the return path, and mc=1 only while the box is ticked', () => {
    expect(providerStartHref('google', '/account', false)).toBe('/api/auth/google/start?return=%2Faccount');
    expect(providerStartHref('microsoft', '/?scan=report', true)).toBe('/api/auth/microsoft/start?return=%2F%3Fscan%3Dreport&mc=1');
  });
});

describe('one copy of the resend rules (review M-5): authStep and the scan code step agree', () => {
  test('the same sends, refusals and ticks give the same wait, notice and permission', async () => {
    const { resendView } = await import('../../src/lib/scanView');
    const { RESEND_IDLE, resendRefused, resendSent, resendTick, canResend } = await import('../../src/lib/authView');
    let s = authStep(at({ step: 'sending', prev: 'email', email: 'a@b.co' }), { type: 'code-sent', resendAfter: 2.4 });
    let r = resendSent(2.4);
    const same = () => {
      expect(s.resendIn).toBe(r.resendIn);
      expect(s.notice?.kind === 'too_many').toBe(r.tooMany);
      expect(authStep(s, { type: 'resend' }).step === 'sending').toBe(resendView(r, false).canSend);
      expect(canResend(s.resendIn, false)).toBe(resendView(r, false).canSend);
    };
    same();
    for (let i = 0; i < 4; i++) { s = authStep(s, { type: 'tick' }); r = resendTick(r); same(); }
    // A refused resend (429), with and without retryAfter, then the wait runs out.
    for (const retryAfter of [2, undefined]) {
      s = authStep(authStep(s, { type: 'resend' }), { type: 'send-failed', reason: 'too_many', retryAfter });
      r = resendRefused(retryAfter);
      same();
      while (r.resendIn > 0) { s = authStep(s, { type: 'tick' }); r = resendTick(r); same(); }
    }
    expect(r).toEqual(RESEND_IDLE);
    // After a wrong code a new code is allowed at once, wait or not.
    expect(authStep(at({ step: 'wrong', resendIn: 20 }), { type: 'resend' }).step).toBe('sending');
    expect(resendView(resendSent(20), true).canSend).toBe(true);
  });
});
