import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = process.cwd();
const args = process.argv.slice(2);
const srcIdx = args.indexOf('--source');
const sourceDir = srcIdx >= 0 ? args[srcIdx + 1] : process.env.STUDYTRACK_SAMPLE_DIR;

let files = [];
try {
  files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/).filter(Boolean);
} catch {
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', '.vite', 'out'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else files.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(root);
}

const secretPatterns = [
  { code: 'OPENAI_STYLE_KEY', re: /\bsk-[A-Za-z0-9_-]{24,}\b/g },
  { code: 'PRIVATE_KEY_BLOCK', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { code: 'ASSIGNED_API_KEY_LITERAL', re: /(?:api[_-]?key|apikey)\s*[:=]\s*['"][A-Za-z0-9_-]{24,}['"]/gi }
];
const forbidden = new Set();
if (sourceDir && fs.existsSync(sourceDir)) {
  const XLSX = require('xlsx');
  for (const f of fs.readdirSync(sourceDir).filter((n) => n.endsWith('.xlsx'))) {
    const wb = XLSX.read(fs.readFileSync(path.join(sourceDir, f)), { type: 'buffer', nodim: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const headers = [];
    for (const key of Object.keys(ws)) {
      if (!/^[A-Z]+\d+$/.test(key)) continue;
      const { r, c } = XLSX.utils.decode_cell(key);
      if (r === 1 || r === 2) headers[c] = String(ws[key].v ?? '');
    }
    const nameCol = headers.indexOf('姓名');
    const candCol = headers.indexOf('考生号');
    for (const key of Object.keys(ws)) {
      if (!/^[A-Z]+\d+$/.test(key)) continue;
      const { r, c } = XLSX.utils.decode_cell(key);
      if (r < 2) continue;
      const val = String(ws[key].v ?? '');
      if (c === nameCol && val && val !== '姓名') {
        // Only collect plausible Chinese personal names, not header/status labels.
        if (/^[\u4e00-\u9fa5]{2,4}$/.test(val) && !['缺考', '学籍生', '说明', '行政班', '姓名'].includes(val)) forbidden.add('NAME:' + val);
      }
      if ((c === candCol || c === nameCol + 1) && /^\d{10}$/.test(val)) forbidden.add('NUM:' + val);
    }
  }
}

let violations = 0;
let scanned = 0;
for (const rel of files) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full) || fs.statSync(full).size > 20 * 1024 * 1024) continue;
  const ext = path.extname(rel).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.ico', '.zip', '.node', '.exe'].includes(ext)) continue;
  // Baseline docs intentionally contain no real student identities; scan them too.
  const buf = fs.readFileSync(full);
  const text = buf.toString('utf8');
  scanned++;
  for (const p of secretPatterns) {
    // Exclude pattern definitions in this script itself.
    if (rel === 'scripts/check-privacy.mjs') continue;
    p.re.lastIndex = 0;
    if (p.re.test(text)) { violations++; console.error(`Privacy violation (${p.code}) in ${rel}`); }
  }
  for (const token of forbidden) {
    const value = token.slice(token.indexOf(':') + 1);
    if (value && text.includes(value)) {
      violations++;
      console.error(`Source identity leaked (${token.slice(0, token.indexOf(':'))}) in ${rel}`);
      break;
    }
  }
}
if (violations > 0) { console.error(`Privacy scan FAILED: ${violations} violation(s)`); process.exit(1); }
console.log(`Privacy scan passed: ${scanned} files checked; source-identifier scan=${sourceDir ? 'enabled' : 'not configured'}; 0 leaks.`);
