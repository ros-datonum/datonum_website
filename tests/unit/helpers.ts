import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseWorkflowFiles } from '../../src/lib/scanner/parse';
import type { N8nWorkflow } from '../../src/lib/scanner/scan';

const dir = join(__dirname, '..', 'fixtures');
const text = (name: string) => readFileSync(join(dir, `${name}.json`), 'utf8');

export const load = (name: string): N8nWorkflow => JSON.parse(text(name));
export const file = (name: string) => ({ name: `${name}.json`, text: text(name), bytes: Buffer.byteLength(text(name)) });
/** parseWorkflowFiles on one fixture, returning the single ParsedFile (loosely typed for test access). */
export const parse = (name: string): any => parseWorkflowFiles([file(name)])[0];
