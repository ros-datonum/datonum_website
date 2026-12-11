// "What does this workflow do?" on the report page (docs/data-catalogue.md D). Keys match worker/lib/facts.ts USE_CASES.
import type { UseCase } from './api';

export const USE_CASE_COPY = {
  label: 'What does this workflow do?',
  hint: 'Optional. It helps us compare your workflow with similar ones.',
  placeholder: 'Choose one',
  saved: 'Saved',
  failed: 'We couldn’t save that. Try again.',
} as const;

export const USE_CASE_OPTIONS: readonly { value: UseCase; label: string }[] = [
  { value: 'support_inbox', label: 'Support inbox' },
  { value: 'lead_qualification', label: 'Lead qualification' },
  { value: 'sales_outreach', label: 'Sales outreach' },
  { value: 'content_generation', label: 'Content generation' },
  { value: 'research_summaries', label: 'Research and summaries' },
  { value: 'data_enrichment', label: 'Data extraction and enrichment' },
  { value: 'internal_assistant', label: 'Internal assistant or chat' },
  { value: 'document_processing', label: 'Document processing' },
  { value: 'monitoring_alerts', label: 'Monitoring and alerts' },
  { value: 'other', label: 'Other' },
];

export type UseCaseStatus = { text: string; error: boolean } | null;

/**
 * The "What does this workflow do?" control (a native select) as markup, shared by the portal report and the home report.
 * `prefix` keeps the element ids unique when several controls are on one page.
 */
export function useCaseMarkup(value: UseCase | null, status: UseCaseStatus, prefix = 'uc', workflowId = ''): string {
  const e = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<section class="card usecase"${workflowId ? ` data-uc-wf="${e(workflowId)}"` : ''}>
      <div class="field"><label for="${prefix}-select">${e(USE_CASE_COPY.label)}</label>
        <p class="uc-hint" id="${prefix}-hint">${e(USE_CASE_COPY.hint)}</p>
        <select class="inp" id="${prefix}-select" data-r-usecase data-focus-key="usecase-${prefix}" aria-describedby="${prefix}-hint ${prefix}-status">
          <option value=""${value ? '' : ' selected'}>${e(USE_CASE_COPY.placeholder)}</option>
          ${USE_CASE_OPTIONS.map((o) => `<option value="${o.value}"${value === o.value ? ' selected' : ''}>${e(o.label)}</option>`).join('')}
        </select></div>
      <p class="uc-status${status?.error ? ' err' : ''}" id="${prefix}-status" data-r-uc-status aria-live="${status?.error ? 'assertive' : 'polite'}">${status ? e(status.text) : ''}</p>
    </section>`;
}

/** Saves the select's choice with `save`; shows the result in the status line and puts the old choice back on failure. */
export async function applyUseCaseChoice(
  select: HTMLSelectElement,
  previous: UseCase | null,
  save: (value: UseCase | null) => Promise<UseCase | null>,
): Promise<{ useCase: UseCase | null; status: Exclude<UseCaseStatus, null> }> {
  const status = select.closest('.usecase')?.querySelector<HTMLElement>('[data-r-uc-status]') ?? null;
  const show = (text: string, error: boolean) => {
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('err', error);
    status.setAttribute('aria-live', error ? 'assertive' : 'polite');
  };
  try {
    const useCase = await save((select.value || null) as UseCase | null);
    show(USE_CASE_COPY.saved, false);
    return { useCase, status: { text: USE_CASE_COPY.saved, error: false } };
  } catch {
    show(USE_CASE_COPY.failed, true);
    select.value = previous ?? '';
    return { useCase: previous, status: { text: USE_CASE_COPY.failed, error: true } };
  }
}
