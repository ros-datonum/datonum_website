import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

// The file store the routes use (sanitized workflows): the R2-shaped surface plan 2 was written against
// (`put/get/delete/list`), on a directory of the server's data volume. Keys are slash-separated paths below the root.

export type StoredObject = { key: string; size: number; uploaded: Date };
export type FileBody = StoredObject & { text(): Promise<string>; json<T = unknown>(): Promise<T>; arrayBuffer(): Promise<ArrayBuffer> };
export type ListOptions = { prefix?: string; cursor?: string; limit?: number };
export type ListResult = { objects: StoredObject[]; truncated: boolean; cursor?: string };
/** A file as a byte stream with its size: the download path reads it chunk by chunk, never whole. */
export type FileStream = { body: ReadableStream<Uint8Array>; size: number };
export type PutOptions = { httpMetadata?: { contentType?: string } };

export interface Files {
  put(key: string, value: string | Uint8Array | ArrayBuffer, opts?: PutOptions): Promise<StoredObject>;
  get(key: string): Promise<FileBody | null>;
  /** The file as a stream (null when missing). Use it for downloads: `get` reads the whole file into memory. */
  stream(key: string): Promise<FileStream | null>;
  delete(keys: string | string[]): Promise<void>;
  list(opts?: ListOptions): Promise<ListResult>;
  /** Removes a whole directory prefix ("u/<id>/"), including leftover temp files that `list` does not show. */
  removePrefix(prefix: string): Promise<void>;
}

/** Thrown for a key (or list prefix) that is not a plain relative path made of safe segments. */
export class FileKeyError extends Error {
  constructor(key: string) {
    super(`unsafe file key ${JSON.stringify(key.slice(0, 80))}`);
    this.name = 'FileKeyError';
  }
}

const MAX_KEY = 1024;
const PAGE = 1000;
// One segment: letters, digits, dot, dash, underscore, @; never empty, never starting with a dot (no ".", "..", hidden or
// temp names). This rules out "/" at the start or end, "//", backslashes, NUL, "%" (encoded separators) and spaces.
const SEGMENT = /^[A-Za-z0-9_@-][A-Za-z0-9._@-]*$/;

function checkKey(key: string): string[] {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY) throw new FileKeyError(String(key));
  const parts = key.split('/');
  if (!parts.every((p) => SEGMENT.test(p))) throw new FileKeyError(key);
  return parts;
}

/** A list prefix: whole safe segments, and optionally a trailing "/" or a partial last segment. */
function checkPrefix(prefix: string): void {
  if (prefix === '') return;
  if (prefix.length > MAX_KEY) throw new FileKeyError(prefix);
  const parts = prefix.split('/');
  const last = parts.pop()!;
  if (!parts.every((p) => SEGMENT.test(p))) throw new FileKeyError(prefix);
  if (last !== '' && !SEGMENT.test(last)) throw new FileKeyError(prefix);
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT' || (e as NodeJS.ErrnoException)?.code === 'ENOTDIR';
const cursorOf = (key: string) => Buffer.from(key, 'utf8').toString('base64url');
const keyOfCursor = (c: string) => Buffer.from(c, 'base64url').toString('utf8');

class DirFiles implements Files {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }

  /** The file path for a key, checked again to be inside the root. */
  private path(key: string): string {
    const p = resolve(this.root, ...checkKey(key));
    const rel = relative(this.root, p);
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) throw new FileKeyError(key);
    return p;
  }

  async put(key: string, value: string | Uint8Array | ArrayBuffer, _opts?: PutOptions): Promise<StoredObject> {
    const path = this.path(key);
    const bytes = typeof value === 'string' ? enc.encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);
    // Write a temp file next to the target, then rename over it: a reader sees the old or the new file, never half.
    // A concurrent delete may remove the (empty) directory between mkdir and the write; try again then.
    for (let attempt = 0; ; attempt++) {
      const tmp = join(dirname(path), `.tmp-${randomBytes(8).toString('hex')}`);
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(tmp, bytes, { flag: 'wx' });
        await rename(tmp, path);
        return { key, size: bytes.byteLength, uploaded: new Date() };
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => {});
        if (!isMissing(e) || attempt >= 2) throw e;
      }
    }
  }

  async stream(key: string): Promise<FileStream | null> {
    const path = this.path(key);
    let size: number;
    try {
      const st = await stat(path);
      if (!st.isFile()) return null;
      size = st.size;
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
    // The stream opens the file when it is first read; a file removed in between ends it with an error the response shows as a cut-off body.
    return { body: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>, size };
  }

  async get(key: string): Promise<FileBody | null> {
    const path = this.path(key);
    let data: Buffer;
    let mtime: Date;
    try {
      data = await readFile(path);
      mtime = (await stat(path)).mtime;
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
    const text = () => dec.decode(data);
    return {
      key,
      size: data.byteLength,
      uploaded: mtime,
      text: async () => text(),
      json: async <T>() => JSON.parse(text()) as T,
      arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    const paths = list.map((k) => this.path(k));
    for (const p of paths) {
      try {
        await unlink(p);
      } catch (e) {
        if (!isMissing(e)) throw e;
      }
      await this.pruneDirs(dirname(p));
    }
  }

  async removePrefix(prefix: string): Promise<void> {
    const parts = prefix.split('/');
    if (parts.pop() !== '' || parts.length === 0) throw new FileKeyError(prefix);
    const dir = this.path(parts.join('/'));
    // A crash between writeFile and rename leaves `.tmp-*` (prompt text) here; walk() hides it, so remove the directory.
    await rm(dir, { recursive: true, force: true });
    await this.pruneDirs(dirname(dir));
  }

  /** Removes now-empty directories up to (not including) the root. */
  private async pruneDirs(dir: string): Promise<void> {
    let d = dir;
    while (d.startsWith(this.root + sep)) {
      try {
        await rmdir(d);
      } catch {
        return;
      }
      d = dirname(d);
    }
  }

  async list(opts: ListOptions = {}): Promise<ListResult> {
    const prefix = opts.prefix ?? '';
    checkPrefix(prefix);
    const limit = Math.max(1, Math.min(PAGE, opts.limit ?? PAGE));
    const after = opts.cursor ? keyOfCursor(opts.cursor) : null;
    // Walk only the directory the prefix names in full, then filter by the partial rest.
    const dirPart = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
    const keys: string[] = [];
    await this.walk(dirPart ? join(this.root, ...dirPart.split('/')) : this.root, dirPart, keys);
    const matching = keys.filter((k) => k.startsWith(prefix) && (after === null || k > after)).sort();
    const page = matching.slice(0, limit);
    const objects: StoredObject[] = [];
    for (const key of page) {
      try {
        const s = await stat(join(this.root, ...key.split('/')));
        objects.push({ key, size: s.size, uploaded: s.mtime });
      } catch (e) {
        if (!isMissing(e)) throw e;
      }
    }
    const truncated = matching.length > limit;
    return truncated ? { objects, truncated, cursor: cursorOf(page.at(-1)!) } : { objects, truncated };
  }

  private async walk(dir: string, keyDir: string, out: string[]): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (isMissing(e)) return;
      throw e;
    }
    for (const e of entries) {
      if (!SEGMENT.test(e.name)) continue; // temp files and anything not written through this store
      const key = keyDir ? `${keyDir}/${e.name}` : e.name;
      if (e.isDirectory()) await this.walk(join(dir, e.name), key, out);
      else if (e.isFile()) out.push(key);
    }
  }
}

/** A file store rooted at `root` (created on first write). The Node server passes `DATA_DIR/files`. */
export function openFiles(root: string): Files {
  return new DirFiles(root);
}
