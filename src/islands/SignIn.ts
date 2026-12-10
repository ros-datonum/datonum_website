import { ApiError, me, requestCode, verifyCode } from '../lib/api';
import {
  authStep, codeDigits, codeSentLine, COPY, initialAuth, noticeCopy, resendLine, safeReturnPath,
  type AuthEvent, type AuthState,
} from '../lib/authView';

const must = <T extends Element>(root: ParentNode, sel: string): T => {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`sign-in: missing ${sel}`);
  return el;
};

/** The sign-in card: state 1 (email or provider), state 2 (code), state 3 (wrong code). */
class SignInFlow extends HTMLElement {
  private state: AuthState = initialAuth;
  private returnPath = '/account';
  private timer: number | undefined;
  private $!: ReturnType<SignInFlow['collect']>;

  private collect() {
    return {
      emailView: must<HTMLElement>(this, '[data-view=email]'),
      codeView: must<HTMLElement>(this, '[data-view=code]'),
      emailForm: must<HTMLFormElement>(this, '[data-email-form]'),
      email: must<HTMLInputElement>(this, '#si-email'),
      emailErr: must<HTMLElement>(this, '[data-email-err]'),
      emailCta: must<HTMLButtonElement>(this, '[data-email-cta]'),
      back: must<HTMLButtonElement>(this, '[data-back]'),
      sent: must<HTMLElement>(this, '[data-sent]'),
      codeForm: must<HTMLFormElement>(this, '[data-code-form]'),
      digits: [...this.querySelectorAll<HTMLInputElement>('[data-digit]')],
      codeErr: must<HTMLElement>(this, '[data-code-err]'),
      codeCta: must<HTMLButtonElement>(this, '[data-code-cta]'),
      before: must<HTMLElement>(this, '[data-resend-before]'),
      wait: must<HTMLElement>(this, '[data-resend-wait]'),
      action: must<HTMLButtonElement>(this, '[data-resend-action]'),
      after: must<HTMLElement>(this, '[data-resend-after]'),
      resend: must<HTMLElement>(this, '[data-resend]'),
      sendNew: must<HTMLButtonElement>(this, '[data-send-new]'),
      titles: [...this.querySelectorAll<HTMLElement>('h1')],
    };
  }

  connectedCallback(): void {
    this.$ = this.collect();
    const q = new URLSearchParams(location.search);
    this.returnPath = safeReturnPath(q.get('return'));
    for (const a of this.querySelectorAll<HTMLAnchorElement>('[data-provider]')) {
      a.href = `/api/auth/${a.dataset.provider}/start?return=${encodeURIComponent(this.returnPath)}`;
    }

    const $ = this.$;
    $.emailForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitEmail($.email.value);
    });
    $.codeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitCode();
    });
    $.back.addEventListener('click', () => this.send({ type: 'change-email' }));
    $.action.addEventListener('click', () => this.resend());
    $.sendNew.addEventListener('click', () => this.resend());
    $.digits.forEach((d, i) => this.wireDigit(d, i));

    // OAuth callback with an unconfirmed provider email: confirm it by code, here, before anything is linked.
    const email = q.get('email');
    if (q.get('verify') === '1' && email) {
      $.email.value = email;
      this.submitEmail(email);
    }
    this.render();
    // Already signed in: nothing to do here.
    void me().then((u) => { if (u && this.state.step === 'email') location.replace(this.returnPath); }, () => {});
  }

  disconnectedCallback(): void {
    window.clearInterval(this.timer);
  }

  private send(e: AuthEvent): void {
    const before = this.state;
    this.state = authStep(before, e);
    this.render(before);
  }

  private wireDigit(d: HTMLInputElement, i: number): void {
    const { digits } = this.$;
    d.addEventListener('input', () => {
      this.send({ type: 'edit' });
      const typed = codeDigits(d.value);
      if (typed.length === 0) { d.value = ''; return; }
      // A paste, an autofill or a fast typist can put several digits in one box: spread them from here on.
      this.fill(i, typed);
    });
    d.addEventListener('paste', (e) => {
      e.preventDefault();
      this.send({ type: 'edit' });
      // A pasted code ("482 913") fills the boxes from the first, whichever box had focus.
      this.fill(0, codeDigits(e.clipboardData?.getData('text') ?? ''));
    });
    d.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && d.value === '' && i > 0) {
        digits[i - 1]!.value = '';
        digits[i - 1]!.focus();
        e.preventDefault();
      } else if (e.key === 'ArrowLeft' && i > 0) {
        digits[i - 1]!.focus();
        e.preventDefault();
      } else if (e.key === 'ArrowRight' && i < 5) {
        digits[i + 1]!.focus();
        e.preventDefault();
      }
    });
    d.addEventListener('focus', () => d.select());
  }

  private fill(from: number, text: string): void {
    const { digits } = this.$;
    if (!text) return;
    for (let k = 0; k < text.length && from + k < 6; k++) digits[from + k]!.value = text[k]!;
    const next = Math.min(from + text.length, 5);
    digits[next]!.focus();
    const code = digits.map((d) => d.value).join('');
    if (code.length === 6) this.submitCode();
  }

  private submitEmail(value: string): void {
    this.send({ type: 'submit-email', email: value });
    if (this.state.step === 'sending') void this.deliver();
  }

  private resend(): void {
    this.send({ type: 'resend' });
    if (this.state.step === 'sending') void this.deliver();
  }

  private async deliver(): Promise<void> {
    try {
      const { resendAfter } = await requestCode(this.state.email);
      this.send({ type: 'code-sent', resendAfter });
      this.$.digits.forEach((d) => (d.value = ''));
      this.$.digits[0]!.focus();
    } catch (err) {
      const e = err instanceof ApiError ? err : null;
      const reason = e?.code === 'too_many' || e?.code === 'bad_email' || e?.code === 'mail_failed' ? e.code : 'network';
      this.send({ type: 'send-failed', reason, retryAfter: e?.retryAfter });
    }
  }

  private submitCode(): void {
    const code = this.$.digits.map((d) => d.value).join('');
    if (code.length !== 6) {
      this.$.digits[Math.max(0, code.length)]?.focus();
      return;
    }
    this.send({ type: 'submit-code' });
    if (this.state.step === 'verifying') void this.confirm(code);
  }

  private async confirm(code: string): Promise<void> {
    try {
      await verifyCode(this.state.email, code);
      this.send({ type: 'verified' });
      location.assign(this.returnPath);
    } catch (err) {
      const c = err instanceof ApiError ? err.code : 'network';
      if (c === 'wrong_code' || c === 'expired') this.send({ type: 'rejected', reason: c });
      else this.send({ type: 'verify-failed' });
    }
  }

  private render(before?: AuthState): void {
    const s = this.state;
    const $ = this.$;
    const onCode = s.step === 'code' || s.step === 'verifying' || s.step === 'done' || s.step === 'wrong' || s.step === 'expired'
      || (s.step === 'sending' && s.prev !== 'email');
    $.emailView.hidden = onCode;
    $.codeView.hidden = !onCode;

    // State 1
    const busy = s.step === 'sending';
    $.emailCta.disabled = busy;
    $.emailCta.setAttribute('aria-busy', String(busy));
    const emailNotice = s.step === 'email' && s.notice ? noticeCopy(s.notice, s.resendIn) : '';
    $.emailErr.hidden = !emailNotice;
    $.emailErr.textContent = emailNotice;
    $.email.setAttribute('aria-invalid', String(!!emailNotice && s.notice?.kind === 'bad_email'));

    // States 2 and 3
    $.sent.replaceChildren();
    const line = codeSentLine(s.email);
    const [pre, post] = line.split(s.email) as [string, string];
    const b = document.createElement('b');
    b.textContent = s.email;
    // State 3 drops "It works for 10 minutes." (board); the code step keeps it.
    const tail = s.step === 'wrong' ? '.' : post;
    $.sent.append(pre, b, tail);

    const wrong = s.step === 'wrong';
    const expired = s.step === 'expired';
    let codeNotice = '';
    if (s.notice && onCode) codeNotice = noticeCopy(s.notice, s.resendIn);
    else if (wrong) codeNotice = COPY.wrong;
    else if (expired) codeNotice = COPY.expired;
    $.codeErr.hidden = !codeNotice;
    $.codeErr.textContent = codeNotice;
    for (const d of $.digits) {
      d.setAttribute('aria-invalid', String(wrong || expired));
      d.disabled = s.step === 'verifying' || s.step === 'done';
    }
    $.codeCta.disabled = s.step === 'verifying' || s.step === 'done' || s.step === 'sending';
    $.codeCta.setAttribute('aria-busy', String(s.step === 'verifying' || s.step === 'done'));

    const r = resendLine(s.resendIn);
    $.before.textContent = r.before;
    $.wait.textContent = r.wait ?? '';
    $.action.hidden = !r.action;
    $.action.textContent = r.action ?? '';
    $.after.textContent = r.after;
    // Wrong or expired: the board shows "Send a new code" in place of the countdown line.
    $.resend.hidden = wrong || expired;
    $.sendNew.hidden = !(wrong || expired);

    this.tickTimer(s.resendIn > 0);

    // Every entry into the code step, every wrong or expired result and every return to the email step starts from
    // an empty row, so no old digit can complete a code by itself. (Typing after a wrong code, wrong -> code, keeps what was typed.)
    if (before && before.step !== s.step) {
      const typing = s.step === 'code' && (before.step === 'wrong' || before.step === 'expired');
      const entering = s.step === 'code' || s.step === 'wrong' || s.step === 'expired' || s.step === 'email';
      if (entering && !typing) $.digits.forEach((d) => (d.value = ''));
      // Focus follows the step.
      if (s.step === 'email' && before.step !== 'sending') $.email.focus();
      else if (entering && !typing && s.step !== 'email') $.digits[0]!.focus();
    }
  }

  private tickTimer(on: boolean): void {
    if (on && this.timer === undefined) {
      this.timer = window.setInterval(() => this.send({ type: 'tick' }), 1000);
    } else if (!on && this.timer !== undefined) {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

customElements.define('sign-in-flow', SignInFlow);
