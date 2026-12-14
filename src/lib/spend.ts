// The estimated monthly model spend of one workflow: the dollar view's "before" figure (board Portal-Report-Dollars), used by
// the report's fix card and by serverQuote's guarantee basis (plan 3, Task 5). Pure (P10): the API bundle imports it.
import { dollarRows, withAgentModel } from './dollars';
import type { Entry } from './scanView';
import { estimateCosts } from './scanner/estimate';
import type { N8nWorkflow, ScanResult } from './scanner/scan';

/**
 * The estimate's monthly cost of the hotspot nodes before the fix, in major units of the list prices (USD; QA1 compares the
 * same number in the order's currency). A lower bound of total model spend. Null when runs are unknown, there are no
 * hotspots, or the estimate prices none of them. `agentModel` is the model entered in the dollar view (null keeps the
 * workflow's own).
 */
export function estimatedMonthlySpend(wf: N8nWorkflow, result: ScanResult, runsPerMonth: number | null, agentModel: string | null): number | null {
  if (runsPerMonth === null || result.hotspots.length === 0) return null;
  // dollarRows reads only the scan and the hotspot cards from the entry; the name and key do not change the figure.
  const name = typeof wf.name === 'string' ? wf.name : '';
  const entry: Entry = { file: name, name, key: '', wf, result };
  const dr = dollarRows(entry, estimateCosts(wf, withAgentModel(result, agentModel), { runsPerMonth }));
  return dr.priced > 0 ? dr.totalNow : null;
}

/**
 * The estimated saving per month of the fix, in USD list prices: the "saved" figure of the report's dollar view (dollarRows), so a
 * lead email quotes the same number the client sees. Null when runs are unknown, nothing is priced or the fix saves nothing.
 */
export function estimatedMonthlySaving(wf: N8nWorkflow, result: ScanResult, runsPerMonth: number | null, agentModel: string | null): number | null {
  if (runsPerMonth === null || result.hotspots.length === 0) return null;
  const name = typeof wf.name === 'string' ? wf.name : '';
  const entry: Entry = { file: name, name, key: '', wf, result };
  const dr = dollarRows(entry, estimateCosts(wf, withAgentModel(result, agentModel), { runsPerMonth }));
  return dr.priced > 0 && dr.saved > 0 ? dr.saved : null;
}
