import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Entry } from '../../src/lib/scanView';

afterEach(() => {
  vi.doUnmock('../../src/lib/scanner/features');
  vi.resetModules();
});

const entry = () => ({ file: 'a.json', name: 'a', key: 'k', wf: {}, result: {}, raw: { nodes: [{ secret: 'sk-live' }] } }) as unknown as Entry;

describe('attachFacts', () => {
  test('lets go of the raw export when the features chunk fails to load', async () => {
    vi.resetModules();
    vi.doMock('../../src/lib/scanner/features', () => {
      throw new Error('chunk failed');
    });
    const { attachFacts } = await import('../../src/lib/factsClient');
    const entries = [entry(), entry()];
    await attachFacts(entries, { source: 'anonymous', page: 'home', currency: 'USD' });
    expect(entries.every((e) => e.raw === undefined && e.facts === undefined)).toBe(true);
  });
});
