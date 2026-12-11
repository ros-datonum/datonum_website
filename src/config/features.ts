// What the portal shows today. A flag turns on once its feature exists; until then its buttons and links stay hidden.
// orders: ordering a fix ("Order N fixes"); billing: invoices and billing details; n8n: connecting an n8n instance.
export const FEATURES: { orders: boolean; billing: boolean; n8n: boolean } = { orders: false, billing: false, n8n: false };
