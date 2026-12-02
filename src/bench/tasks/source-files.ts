import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** One company's companyfacts file found in a blob folder. */
export interface CompanyFactsFile {
  readonly cik: number;
  readonly path: string;
  readonly bytes: number;
  /** The latest `filed` date the file holds. */
  readonly newestFiled: string;
  readonly text: string;
}

// A companyfacts file starts with its CIK and holds a `facts` object; nothing else in a blob
// store has that shape at the start.
const companyFactsHead = /^\s*\{\s*"cik"\s*:\s*(\d+)\s*,[^]{0,2048}?"facts"\s*:/;
const filedDate = /"filed"\s*:\s*"(\d{4}-\d{2}-\d{2})"/g;
const headBytes = 4096;

function headOf(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(headBytes);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function newestFiled(text: string): string {
  let newest = '';
  for (const match of text.matchAll(filedDate)) {
    const date = match[1] ?? '';
    if (date > newest) {
      newest = date;
    }
  }
  return newest;
}

/**
 * The companyfacts files in `dir` (a blob store, `<data>/blobs`, or a fixture blob folder), by
 * CIK. A file counts when it starts with a CIK and holds a `facts` object. When a folder holds more
 * than one copy for a company, the copy with the latest `filed` date wins, then the larger file,
 * then the name that sorts first, so the choice depends only on the folder's contents. Only the
 * first 4 KiB of any other file is read.
 */
export function findCompanyFacts(dir: string): ReadonlyMap<number, CompanyFactsFile> {
  const found = new Map<number, CompanyFactsFile>();
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (!stat.isFile()) {
      continue;
    }
    const head = companyFactsHead.exec(headOf(path));
    if (head === null) {
      continue;
    }
    const text = readFileSync(path, 'utf8');
    const file: CompanyFactsFile = {
      cik: Number(head[1]),
      path,
      bytes: stat.size,
      newestFiled: newestFiled(text),
      text,
    };
    const held = found.get(file.cik);
    if (
      held === undefined ||
      file.newestFiled > held.newestFiled ||
      (file.newestFiled === held.newestFiled && file.bytes > held.bytes)
    ) {
      found.set(file.cik, file);
    }
  }
  return found;
}
