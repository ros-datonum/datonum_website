import { ApiError, stopEmailActivity } from '../lib/api';

const TOKEN = /^[0-9a-f]{64}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The /email-activity card (batch 4, item 5), as the /unsubscribe card: reads u and t from the footer link and POSTs them only
 * when the button is pressed, so a mail scanner that opens the link turns nothing off. A malformed link shows the bad-link
 * text at once, without a request.
 */
class EmailActivityFlow extends HTMLElement {
  private busy = false;

  connectedCallback(): void {
    const q = new URLSearchParams(location.search);
    const u = q.get('u') ?? '';
    const t = q.get('t') ?? '';
    if (!USER_ID.test(u) || !TOKEN.test(t)) return this.show('bad', false);
    const button = this.querySelector<HTMLButtonElement>('[data-stop]')!;
    button.addEventListener('click', () => void this.send(button, u, t));
  }

  private async send(button: HTMLButtonElement, u: string, t: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const error = this.querySelector<HTMLElement>('[data-error]')!;
    error.hidden = true;
    try {
      await stopEmailActivity(u, t);
      this.show('done', true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'not_found') this.show('bad', true);
      else error.hidden = false;
    }
    this.busy = false;
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }

  private show(view: 'done' | 'bad', focus: boolean): void {
    for (const el of this.querySelectorAll<HTMLElement>('[data-view]')) el.hidden = el.dataset.view !== view;
    if (focus) this.querySelector<HTMLElement>(`[data-view=${view}]`)!.focus();
  }
}

customElements.define('email-activity-flow', EmailActivityFlow);
