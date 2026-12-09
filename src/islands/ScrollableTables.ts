// Tables in Markdown prose scroll sideways on narrow screens. A table that overflows gets
// tabindex="0" so keyboard users can scroll it too (WCAG 2.1.1).
function mark(): void {
  document.querySelectorAll<HTMLTableElement>('.prose table, .article-prose table').forEach((t) => {
    if (t.scrollWidth > t.clientWidth + 1) t.tabIndex = 0;
    else t.removeAttribute('tabindex');
  });
}
mark();
window.addEventListener('resize', mark, { passive: true });
