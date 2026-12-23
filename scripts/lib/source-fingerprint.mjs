import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Deterministic SHA-256 over all files under src/ (relative POSIX path + NUL + content + NUL).
 * Independent of bundler output formatting; used to reject stale test/acceptance evidence after source edits.
 */
export function computeSourceFingerprint(root = process.cwd()) {
  const srcDir = path.join(root, 'src');
  const files = [];
  const walk = (dir) => {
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
