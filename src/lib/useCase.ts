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
