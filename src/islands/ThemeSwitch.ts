const SUN =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const MOON =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';

type Theme = 'dark' | 'light';

class ThemeSwitch extends HTMLElement {
  private button!: HTMLButtonElement;

  connectedCallback(): void {
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.style.cssText =
      'width:44px;height:44px;border-radius:var(--r-md);border:0;box-shadow:0 0 0 1px var(--ctl),var(--e1);background:var(--sf2);color:var(--tx);display:flex;align-items:center;justify-content:center;cursor:pointer';
    this.button.addEventListener('click', () => this.toggle());
    this.replaceChildren(this.button);
    this.render();
  }

  private current(): Theme {
    return document.documentElement.classList.contains('t-light') ? 'light' : 'dark';
  }

  private toggle(): void {
    const next: Theme = this.current() === 'dark' ? 'light' : 'dark';
    const root = document.documentElement;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduce) {
      root.style.transition = 'background-color .2s ease-out, color .2s ease-out';
      window.setTimeout(() => (root.style.transition = ''), 250); // timer-ok: ends the theme transition, one shot
    }
    root.classList.remove('t-dark', 't-light');
    root.classList.add(`t-${next}`);
    try {
      localStorage.setItem('theme', next);
    } catch {
      /* storage unavailable: the choice applies for this page only */
    }
    this.render();
  }

  private render(): void {
    const dark = this.current() === 'dark';
    // Pressed means light theme is on; the label names the action.
    this.button.setAttribute('aria-pressed', String(!dark));
    this.button.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    this.button.innerHTML = dark ? SUN : MOON;
  }
}

if (!customElements.get('theme-switch')) customElements.define('theme-switch', ThemeSwitch);
