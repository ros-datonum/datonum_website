// Limits shared by the workflow routes (worker/routes/workflows.ts) and the n8n sync (worker/lib/n8n.ts), here so the two
// do not import each other.

/** Most workflows one account keeps. */
export const MAX_WORKFLOWS = 200;
