import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Mirrors scripts/lib/source-fingerprint.mjs computeSourceFingerprint for test-side evidence stamping. */
export function computeSourceFingerprint(root = process.cwd()): string {
  const srcDir = path.join(root, 'src');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  if (fs.existsSync(srcDir)) walk(srcDir);
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    hash.update(path.relative(root, f).replace(/\\/g, '/'));
    hash.update('\0');
    hash.update(fs.readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}
