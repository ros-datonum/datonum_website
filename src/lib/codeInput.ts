// Behaviour of the 6-box code row, shared by the sign-in page (src/islands/SignIn.ts) and the scan block's
// code step (src/islands/ScanBlock.ts): typing, paste and autofill spread digits across the boxes, arrows and
// Backspace move between them, and the sixth digit completes the code.
import { codeDigits } from './authView';

export type CodeInputHandlers = {
  /** Any typing or pasting: the caller drops a "wrong code" state. */
  onEdit(): void;
  /** All six boxes hold a digit. */
  onComplete(code: string): void;
};

export const codeValue = (digits: readonly HTMLInputElement[]): string => digits.map((d) => d.value).join('');

/** Empties every box; focus goes to the first when `focus` is set. */
export function clearCode(digits: readonly HTMLInputElement[], focus = false): void {
  digits.forEach((d) => (d.value = ''));
  if (focus) digits[0]?.focus();
}

export function wireCodeInput(digits: readonly HTMLInputElement[], h: CodeInputHandlers): void {
  const fill = (from: number, text: string) => {
    if (!text) return;
    for (let k = 0; k < text.length && from + k < 6; k++) digits[from + k]!.value = text[k]!;
    digits[Math.min(from + text.length, 5)]!.focus();
    const code = codeValue(digits);
    if (code.length === 6) h.onComplete(code);
  };
  digits.forEach((d, i) => {
    d.addEventListener('input', () => {
      h.onEdit();
      const typed = codeDigits(d.value);
      if (typed.length === 0) { d.value = ''; return; }
      // A paste, an autofill or a fast typist can put several digits in one box: spread them from here on.
      fill(i, typed);
    });
    d.addEventListener('paste', (e) => {
      e.preventDefault();
      h.onEdit();
      // A pasted code ("482 913") fills the boxes from the first, whichever box had focus.
      fill(0, codeDigits(e.clipboardData?.getData('text') ?? ''));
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
  });
}
