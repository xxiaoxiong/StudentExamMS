// Generates pure-synthetic follow-up exam workbooks that reuse the de-identified fixture's synthetic identities
// so V2 E2E can exercise real common-student comparison without touching any real student data.
import fs from 'node:fs';
import path from 'node:path';
import XLSX from 'xlsx';

const outDir = path.resolve('tests/fixtures/v2');
fs.mkdirSync(outDir, { recursive: true });
const wb = XLSX.read(fs.readFileSync('tests/fixtures/summary-24.xlsx'), { type: 'buffer' });
const ws = wb.Sheets[wb.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
const headers = rows[1].map((h) => String(h));
const data = rows.slice(2).filter((r) => r && typeof r[0] === 'string' && r[0].includes('中学') && r[3]);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function build(fileName, title, seed, absentIndices) {
  const out = [[title], headers];
  data.forEach((r, i) => {
    const absent = absentIndices.includes(i);
    const base = Number(r[headers.indexOf('历史')]) || 60;
    const scores = {
      语文: absent ? '缺考' : clamp(55 + ((i * (3 + seed) + 201) % 40), 0, 100),
      数学: absent ? '缺考' : clamp(50 + ((i * (5 + seed) + 202) % 42), 0, 100),
      英语: absent ? '缺考' : clamp(58 + ((i * 4 + seed * 3 + 203) % 38), 0, 100),
      政治: absent ? '缺考' : clamp(52 + ((i * 3 + seed * 5 + 204) % 36), 0, 100),
      历史: absent ? '缺考' : clamp(base + ((i * 5 + seed * 13) % (seed === 2 ? 24 : 27)) - (seed === 2 ? 2 : -3), 0, 100),
      地理: absent ? '缺考' : clamp(55 + ((i * 2 + seed * 7 + 205) % 35), 0, 100)
    };
    const sum6 = absent ? '缺考' : scores.语文 + scores.数学 + scores.英语 + scores.政治 + scores.历史 + scores.地理;
    const outRow = headers.map((h, idx) => {
      const orig = r[idx];
      if (['学校', '行政班', '考生号', '姓名', '准考证号', '考生类型', '学号', '选科组合', '备注'].includes(h)) return orig;
      if (h in scores) return scores[h];
      if (h === '物理' || h === '化学' || h === '生物' || h === '日语') return absent ? '缺考' : '';
      if (h === '总分' || h === '新高考原始总分') return sum6;
      if (h === '新高考总分') return absent ? '缺考' : sum6 + 16;
      if (h === '新高考语数外总分') return absent ? '缺考' : scores.语文 + scores.数学 + scores.英语;
      if (h === '新高考3+1总分') return absent ? '缺考' : scores.语文 + scores.数学 + scores.英语 + scores.历史;
      return orig;
    });
    out.push(outRow);
  });
  out.push(['说明'], ['本文件为 V2 E2E 纯合成夹具（仅复用去标识合成身份以验证共同学生对比），不含任何真实学生信息']);
  const outWs = XLSX.utils.aoa_to_sheet(out);
  const outWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(outWb, outWs, '总成绩数据(历史类)');
  fs.writeFileSync(path.join(outDir, fileName), XLSX.write(outWb, { type: 'buffer', bookType: 'xlsx' }));
  return { file: fileName, count: data.length };
}

const generated = [
  build('v2-e2-summary.xlsx', '示例中学2025-2026学年下学期高二年级期中考试(4月)总成绩数据(历史类)', 2, [5, 17]),
  build('v2-e3-summary.xlsx', '示例中学2025-2026学年下学期高二年级期末联考(6月)总成绩数据(历史类)', 3, [6])
];
console.log(JSON.stringify({ generated }, null, 2));
