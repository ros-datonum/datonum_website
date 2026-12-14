// Shared by the client's uploads (worker/routes/files.ts) and the admin's deliverables (worker/routes/admin.ts): the streamed
// size cap, the one-file multipart read, content sniffing, and the streamed download response.
import type { Env } from '../env';
import { INPUT_EXTS, cleanFileName, countItems, fileExt, type InputExt } from '../../src/lib/orderView';

/**
 * The admin's deliverables cap: the technical ceiling of one upload (8 MiB, under nginx's and the server's 9 MiB body limit,
 * W9). The client's uploads use the settings' `inputs.maxFileMb` instead (maxUploadBytes), which is never above it.
 */
export const DELIVERABLE_MAX_BYTES = 8 * 1024 * 1024;

/** Room for the multipart headers and the consent field around the one file. */
const ENVELOPE = 64 * 1024;

/** The body's bytes, or null once they pass `max` (Content-Length is checked first, then every chunk as it arrives). */
export async function readBytes(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) (all.set(p, at), (at += p.byteLength));
  return all;
}

export type Upload = { name: string; ext: string; bytes: Uint8Array<ArrayBuffer>; fields: Map<string, string> };
export type UploadError = { status: 400 | 413; code: 'bad_request' | 'too_large' };

/** The request's one file (at most `maxBytes`) and its other fields; an error for anything else. */
export async function readUpload(req: Request, maxBytes: number): Promise<Upload | UploadError> {
  const type = req.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data;/i.test(type)) return { status: 400, code: 'bad_request' };
  const body = await readBytes(req, maxBytes + ENVELOPE);
  if (!body) return { status: 413, code: 'too_large' };
  let form: FormData;
  try {
    form = await new Response(body, { headers: { 'content-type': type } }).formData();
  } catch {
    return { status: 400, code: 'bad_request' };
  }
  const found: File[] = [];
  const fields = new Map<string, string>();
  for (const [k, v] of form.entries()) {
    if (typeof v === 'string') fields.set(k, v);
    else found.push(v as File);
  }
  if (found.length !== 1) return { status: 400, code: 'bad_request' };
  const file = found[0]!;
  if (file.size > maxBytes) return { status: 413, code: 'too_large' };
  const name = cleanFileName(file.name ?? '');
  return { name, ext: fileExt(name) ?? '', bytes: new Uint8Array(await file.arrayBuffer()), fields };
}

const startsWith = (b: Uint8Array, magic: number[]) => magic.every((x, i) => b[i] === x);
const utf8 = (b: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
};

/** Past inputs: the item count when the content matches its extension, else null. */
export function sniffInput(ext: string, bytes: Uint8Array): number | null {
  if (!(INPUT_EXTS as readonly string[]).includes(ext)) return null;
  const text = utf8(bytes);
  if (text === null || text.includes('\u0000')) return null;
  return countItems(ext as InputExt, text);
}

/** A spend proof: true when the bytes are the PDF, PNG or JPG its extension says. */
export function sniffProof(ext: string, bytes: Uint8Array): boolean {
  if (ext === 'pdf') return startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
  if (ext === 'png') return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (ext === 'jpg') return startsWith(bytes, [0xff, 0xd8, 0xff]);
  return false;
}


/** A deliverable `.json`: valid JSON text (any shape: it is an n8n workflow export). */
export function sniffJson(bytes: Uint8Array): boolean {
  const text = utf8(bytes);
  if (text === null) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const TYPES: Record<string, string> = {
  json: 'application/json', csv: 'text/csv; charset=utf-8', txt: 'text/plain; charset=utf-8', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
};

/** `attachment; filename="…"` with an ASCII name, plus filename* when the real name is not plain ASCII. */
export function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  // RFC 5987: encodeURIComponent leaves ' ( ) * as they are; they are not attr-chars, so they are encoded too.
  const ext = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return ascii === name ? `attachment; filename="${ascii}"` : `attachment; filename="${ascii}"; filename*=UTF-8''${ext}`;
}


/** The stored file as an attachment, read from the volume as a stream (null when the file is gone). */
export async function downloadFile(env: Env, name: string, key: string): Promise<Response | null> {
  const f = await env.FILES.stream(key);
  if (!f) return null;
  const ext = key.split('.').pop() ?? '';
  return new Response(f.body, {
    headers: {
      'content-type': TYPES[ext] ?? 'application/octet-stream',
      'content-length': String(f.size),
      'content-disposition': attachment(name),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    },
  });
}
