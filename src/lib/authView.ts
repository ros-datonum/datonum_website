// Sign-in view logic: copy from the Auth board (states 1-3), the step machine and small input helpers.
// Pure, so tests/unit/authView.test.ts covers it; src/islands/SignIn.ts renders it.

export const COPY = {
  title: 'Sign in to Datonum',
  sub: 'Your scans, reports and orders.',
  google: 'Continue with Google',
  microsoft: 'Continue with Microsoft',
  or: 'or',
  emailLabel: 'Work email',
  emailCta: 'Email me a code',
  fineprint: 'No password. New here? This creates your account.',
  codeTitle: 'Check your email',
  back: 'Use a different email',
  codeCta: 'Continue',
  wrong: 'That code doesn’t match. Check the last email we sent, or get a new code.',
  // Not on the board (expired codes have no state there).
  expired: 'That code has expired. Get a new one to keep going.',
  sendNew: 'Send a new code',
  // Plan 4 (humanized): the optional, unticked marketing box under the email field, here and on the scan's email step.
  // A change to this text needs a new CONSENT_VERSION (worker/lib/marketing.ts).
  marketing: 'Email me tips and offers about my workflows. You can unsubscribe at any time.',
} as const;

export type Notice = { kind: 'bad_email' | 'too_many' | 'mail_failed' | 'network' };
export type SendFailure = Notice['kind'];

export type AuthStep = 'email' | 'sending' | 'code' | 'verifying' | 'done' | 'wrong' | 'expired';

export interface AuthState {
  step: AuthStep;
  email: string;
  /** The step a send started from, so a failed send goes back there. */
  prev: 'email' | 'code' | 'wrong' | 'expired';
  /** Seconds until a new code may be requested (from the API's resendAfter / retryAfter). */
  resendIn: number;
  notice: Notice | null;
}

export const initialAuth: AuthState = { step: 'email', email: '', prev: 'email', resendIn: 0, notice: null };

export type AuthEvent =
  | { type: 'submit-email'; email: string }
  | { type: 'code-sent'; resendAfter: number }
  | { type: 'send-failed'; reason: SendFailure; retryAfter?: number }
  | { type: 'tick' }
  | { type: 'submit-code' }
  | { type: 'verified' }
  | { type: 'rejected'; reason: 'wrong_code' | 'expired' }
  | { type: 'verify-failed' }
  | { type: 'edit' }
  | { type: 'resend' }
  | { type: 'change-email' };

const CODE_STEPS: AuthStep[] = ['code', 'wrong', 'expired'];

/*
 * The resend rules, one copy for the sign-in page (authStep) and the scan block's code step (src/lib/scanView.ts resendView).
 * `resendIn` counts down from the API's `resendAfter` (202) or a refused send's `retryAfter` (429); `tooMany` marks a wait
 * that came from a 429, whose notice ends with it.
 */
export interface CodeResend { resendIn: number; tooMany: boolean }
export const RESEND_IDLE: CodeResend = { resendIn: 0, tooMany: false };
/** A code went out (202): wait `resendAfter` seconds before the next one (fractions round up, never below zero). */
export const resendSent = (resendAfter: number): CodeResend => ({ resendIn: Math.max(0, Math.ceil(resendAfter)), tooMany: false });
/** A send was refused (429 too_many): wait `retryAfter` seconds (30 when the API gave none), at least one. */
export const resendRefused = (retryAfter?: number): CodeResend => ({ resendIn: Math.max(1, Math.ceil(retryAfter ?? 30)), tooMany: true });
/** One second of the countdown; the too-many notice ends with it. */
export function resendTick(r: CodeResend): CodeResend {
  if (r.resendIn <= 0) return r;
  const resendIn = r.resendIn - 1;
  return { resendIn, tooMany: resendIn > 0 && r.tooMany };
}
/** A new code may be asked for once the wait is over, or at once after a wrong or expired code (`wrong`). */
export const canResend = (resendIn: number, wrong: boolean): boolean => wrong || resendIn <= 0;

export function authStep(s: AuthState, e: AuthEvent): AuthState {
  switch (e.type) {
    case 'submit-email': {
      if (s.step !== 'email') return s;
      const email = e.email.trim();
      if (!isEmail(email)) return { ...s, email, notice: { kind: 'bad_email' } };
      return { ...s, step: 'sending', prev: 'email', email, notice: null };
    }
    case 'code-sent':
      if (s.step !== 'sending') return s;
      return { ...s, step: 'code', resendIn: resendSent(e.resendAfter).resendIn, notice: null };
    case 'send-failed':
      if (s.step !== 'sending') return s;
      return { ...s, step: s.prev, resendIn: e.reason === 'too_many' ? resendRefused(e.retryAfter).resendIn : 0, notice: { kind: e.reason } };
    case 'tick': {
      if (s.resendIn <= 0) return s;
      const tooMany = s.notice?.kind === 'too_many';
      const r = resendTick({ resendIn: s.resendIn, tooMany });
      return { ...s, resendIn: r.resendIn, notice: tooMany && !r.tooMany ? null : s.notice };
    }
    case 'submit-code':
      if (!CODE_STEPS.includes(s.step)) return s;
      return { ...s, step: 'verifying', notice: null };
    case 'verified':
      return s.step === 'verifying' ? { ...s, step: 'done' } : s;
    case 'rejected':
      return s.step === 'verifying' ? { ...s, step: e.reason === 'expired' ? 'expired' : 'wrong' } : s;
    case 'verify-failed':
      return s.step === 'verifying' ? { ...s, step: 'code', notice: { kind: 'network' } } : s;
    case 'edit':
      return s.step === 'wrong' || s.step === 'expired' ? { ...s, step: 'code' } : s;
    case 'resend': {
      if (!CODE_STEPS.includes(s.step)) return s;
      if (!canResend(s.resendIn, s.step !== 'code')) return s;
      return { ...s, step: 'sending', prev: s.step as AuthState['prev'], notice: null };
    }
    case 'change-email':
      return { ...s, step: 'email', prev: 'email', resendIn: 0, notice: null };
  }
}

export function codeSentLine(email: string): string {
  return `We sent a 6-digit code to ${email}. It works for 10 minutes.`;
}

/** m:ss, e.g. 24 -> "0:24". Fractions round up so a retry never shows early. */
export function formatCountdown(seconds: number): string {
  const n = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

/** "No email? Check spam, or resend in 0:24." Once the wait is over the countdown becomes the action. */
export function resendLine(resendIn: number): { before: string; action: string | null; wait: string | null; after: string } {
  const before = 'No email? Check spam, or ';
  return resendIn > 0
    ? { before, action: null, wait: `resend in ${formatCountdown(resendIn)}`, after: '.' }
    : { before, action: 'send a new code', wait: null, after: '.' };
}

/**
 * A notice in two parts: `alert`, the sentence the live region announces (once), and `wait`, the running countdown, which is
 * shown next to it but outside the live region so a screen reader does not read it again every second.
 */
export function noticeParts(n: Notice, resendIn: number): { alert: string; wait: string } {
  switch (n.kind) {
    case 'bad_email':
      return { alert: 'Enter an email like name@company.com.', wait: '' };
    case 'too_many':
      return { alert: 'Too many codes requested.', wait: `Try again in ${formatCountdown(resendIn)}.` };
    case 'mail_failed':
      return { alert: 'We couldn’t send the email. Try again in a minute, or continue with Google or Microsoft.', wait: '' };
    case 'network':
      return { alert: 'We couldn’t reach the server. Check your connection and try again.', wait: '' };
  }
}

/** The notice as one line (both parts). */
export function noticeCopy(n: Notice, resendIn: number): string {
  const p = noticeParts(n, resendIn);
  return p.wait ? `${p.alert} ${p.wait}` : p.alert;
}

/** Digits of whatever was typed or pasted ("482 913" -> "482913"), at most 6. */
export function codeDigits(input: string): string {
  return input.replace(/\D/g, '').slice(0, 6);
}

export function isEmail(input: string): boolean {
  const s = input.trim();
  return s.length <= 254 && /^[^\s@]+@[^\s@.][^\s@]*\.[^\s@.]+$/.test(s);
}

/** A same-site path for `return`: one leading "/", no "//", no backslash, no control characters; else /account. */
export function safeReturnPath(input: string | null | undefined): string {
  const fallback = '/account';
  if (!input || input.length > 500) return fallback;
  if (!input.startsWith('/') || input.startsWith('//')) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(input)) return fallback;
  return input;
}

/**
 * The Google or Microsoft start link (plan 4): `return` is where the callback sends the visitor; `mc=1` while the tips-and-offers
 * box is ticked (the API seals it and records consent only if the sign-in creates the account). An unescaped URL: escape it
 * (&amp;) when it goes into HTML markup.
 */
export function providerStartHref(provider: 'google' | 'microsoft', returnPath: string, marketing: boolean): string {
  return `/api/auth/${provider}/start?return=${encodeURIComponent(returnPath)}${marketing ? '&mc=1' : ''}`;
}
