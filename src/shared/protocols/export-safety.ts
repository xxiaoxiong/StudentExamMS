/** Export text/CSV/XLSX formula-injection protection and filename sanitization (pure, browser/Node safe). */

const FORMULA_PREFIX_RE = /^[\s]*[=+\-@]/;

/** Prefix text with a single quote when Excel/Calc could interpret it as a formula, keeping legitimate numbers numeric. */
export function escapeSpreadsheetText(value: string): string {
  if (FORMULA_PREFIX_RE.test(value)) return "'" + value;
  return value;
}

export function safeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  let s = String(value);
  if (FORMULA_PREFIX_RE.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function toCsvContent(rows: Array<Record<string, unknown>>, columns: Array<{ key: string; label: string }>, bom = true): string {
  const header = columns.map((c) => safeCsvCell(c.label)).join(',');
  const body = rows.map((row) => columns.map((c) => {
    const v = row[c.key];
    if (v !== null && typeof v === 'object') return safeCsvCell(JSON.stringify(v));
    return safeCsvCell(v);
  }).join(',')).join('\r\n');
  return (bom ? '\uFEFF' : '') + header + (body ? '\r\n' + body : '') + '\r\n';
}

export function safeSheetName(name: string): string {
  const clean = name.replace(/[\\/?*[\]:]/g, '_').trim();
  return (clean || 'Sheet1').slice(0, 31);
}

export function safeFileName(name: string, fallback = 'export'): string {
  const base = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\.\.+/g, '.').trim();
  return (base || fallback).slice(0, 120);
}

export function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
