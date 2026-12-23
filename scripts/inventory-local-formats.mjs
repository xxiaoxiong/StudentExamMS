import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const XLSX = require('xlsx');

const rawArgs = process.argv.slice(2);
const argRoots = [];
let outFile = path.join('docs', 'execution', 'evidence', 'format-inventory.json');
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--out' && rawArgs[i + 1]) {
    outFile = path.resolve(rawArgs[i + 1]);
    i++;
  } else if (!rawArgs[i].startsWith('--')) {
    argRoots.push(rawArgs[i]);
  }
}
const envRoots = (process.env.STUDYTRACK_INVENTORY_ROOTS || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
const defaultRoots = ['D:\\Software\\Wechat'].filter((r) => fs.existsSync(r));
const searchRoots = argRoots.length ? argRoots : (envRoots.length ? envRoots : defaultRoots);
const maxDepth = Number(process.env.STUDYTRACK_INVENTORY_MAX_DEPTH || 6);
const maxFiles = Number(process.env.STUDYTRACK_INVENTORY_MAX_FILES || 1000);
const knownPublicNames = new Set([
  '(全体)考生成绩总表.xlsx', '(全体)考生成绩总表(含排名).xlsx', '(全体)历史学科分析(1).xlsx', '高二14班（历政地）学生名单.xlsx'
]);

const safeHeaderWhitelist = new Set([
  '序号', '姓名', '性别', '学校', '行政班', '考生号', '准考证号', '考生类型', '学号', '选科组合', '备注',
  '总分', '新高考总分', '新高考语数外总分', '新高考3+1总分', '新高考原始总分', '语文', '数学', '英语', '政治', '物理', '化学', '历史', '地理', '生物', '日语',
  '分数', '题目', '名称', '满分值', '实考人数', '标准差', '及格率', '优秀率', '最低分', '最高分', '难度', '低分率', 'A', 'B', 'C', 'D', '答错名单', '缺考标记',
  '全省文科全体排名(不含缺考)', '市文科名次*', '区县文科名次*', '校文科名次*', '班名次*'
]);

function collectFiles(dir, out = [], depth = 0) {
  if (depth > maxDepth || out.length >= maxFiles) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectFiles(full, out, depth + 1);
    else if (/\.(xlsx|xls)$/i.test(e.name) && !e.name.startsWith('~$')) out.push(full);
    if (out.length >= maxFiles) break;
  }
  return out;
}

const allPaths = [];
for (const r of searchRoots) if (fs.existsSync(r)) collectFiles(r, allPaths);
allPaths.sort();

const records = [];
for (const p of allPaths.slice(0, maxFiles)) {
  const buf = fs.readFileSync(p);
  if (buf.length > 50 * 1024 * 1024) continue;
  let wb;
  try { wb = XLSX.read(buf, { type: 'buffer', nodim: true, raw: true }); } catch { continue; }
  const ws = wb.Sheets[wb.SheetNames[0]];
  let maxR = -1, maxC = -1, cells = 0;
  const rowVals = new Map();
  for (const k of Object.keys(ws)) {
    if (!/^[A-Z]+\d+$/.test(k)) continue;
    const { r, c } = XLSX.utils.decode_cell(k);
    maxR = Math.max(maxR, r); maxC = Math.max(maxC, c); cells++;
    if (r < 40) {
      if (!rowVals.has(r)) rowVals.set(r, []);
      rowVals.get(r)[c] = ws[k].v;
    }
  }
  // Flatten first 4 non-empty rows header candidates into known keywords only (never output unknown strings that could be names).
  const matchedHeaders = new Set();
  let textSampleForScope = '';
  for (const [, vals] of rowVals) {
    for (const v of vals || []) {
      const s = String(v ?? '').trim();
      if (safeHeaderWhitelist.has(s)) matchedHeaders.add(s);
      if (/^[一-龥A-Za-z()（）*0-9+-]{2,18}$/.test(s) && /排名|名次|题|满分|考号|姓名|班|语文|数学|英语|物理|化学|生物|政治|历史|地理/.test(s)) {
        if (s.length <= 18 && !/^[一-龥]{2,4}$/.test(s.replace(/名次|排名/g, ''))) textSampleForScope += ' ' + s;
      }
    }
  }
  const hasWrongList = matchedHeaders.has('答错名单');
  const has99Ranks = [...matchedHeaders].some((h) => h.includes('文科名次') || h.includes('全体排名'));
  const hasSummary = matchedHeaders.has('考生号') && matchedHeaders.has('总分') && !hasWrongList;
  const isRoster = matchedHeaders.has('序号') && matchedHeaders.has('姓名') && !matchedHeaders.has('总分');
  const isQuestionMatrix = matchedHeaders.has('题目') && matchedHeaders.has('满分值') && hasWrongList;
  let category = 'UNKNOWN_STRUCTURE';
  if (isRoster) category = 'ROSTER';
  else if (has99Ranks) category = 'RANKED_SUMMARY_99';
  else if (isQuestionMatrix) category = 'HISTORY_QUESTION_ANALYSIS';
  else if (hasSummary) category = 'SUMMARY_24';
  else if (/题|小题|得分|考号/.test(textSampleForScope) && (matchedHeaders.has('姓名') || matchedHeaders.has('考生号') || matchedHeaders.has('学号') || matchedHeaders.has('准考证号'))) category = 'CANDIDATE_STUDENT_ITEM_MATRIX_UNCONFIRMED';
  else category = 'NON_BASELINE_UNCONFIRMED_WORKBOOK';

  records.push({
    displayName: knownPublicNames.has(path.basename(p)) ? path.basename(p) : `local-file-${crypto.createHash('sha256').update(path.basename(p)).digest('hex').slice(0, 12)}`,
    isNamedBaselineSample: knownPublicNames.has(path.basename(p)),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.length,
    sheetCount: wb.SheetNames.length,
    physicalRows: maxR + 1,
    physicalCols: maxC + 1,
    physicalCells: cells,
    category,
    matchedKnownHeaderKeywords: [...matchedHeaders].sort(),
    note: '本地只读结构盘点；未输出任何姓名、编号或具体个人成绩'
  });
}

const byCategory = records.reduce((acc, r) => { acc[r.category] = (acc[r.category] || 0) + 1; return acc; }, {});
const rootLabelOf = (root) => {
  const base = path.basename(path.resolve(root)).toLowerCase();
  if (base === 'wechat') return '本机微信接收目录';
  if (base === 'resources') return 'resources/ 目录';
  return `自定义本地目录（根路径哈希前 10 位 ${crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 10)}）`;
};
const scopeLabel = searchRoots.length === 1
  ? rootLabelOf(searchRoots[0])
  : searchRoots.length === 0 ? '默认授权根目录' : `${searchRoots.length} 个本地目录（${searchRoots.map(rootLabelOf).join('；')}）`;
const baselineCount = Number(byCategory.ROSTER || 0) + Number(byCategory.SUMMARY_24 || 0) + Number(byCategory.RANKED_SUMMARY_99 || 0) + Number(byCategory.HISTORY_QUESTION_ANALYSIS || 0);
const candidateCount = Number(byCategory.CANDIDATE_STUDENT_ITEM_MATRIX_UNCONFIRMED || 0);
const nonBaselineCount = Number(byCategory.UNKNOWN_STRUCTURE || 0) + Number(byCategory.NON_BASELINE_UNCONFIRMED_WORKBOOK || 0);
const hasCandidate = candidateCount > 0;
const summary = {
  generatedAt: new Date().toISOString(),
  scopeLabel,
  searchRootCount: searchRoots.length,
  totalWorkbooksFound: records.length,
  byCategory,
  hasOtherFiveSubjectRealQuestionFiles: hasCandidate,
  unrelatedOrNonBaselineCount: nonBaselineCount,
  explanation: hasCandidate
    ? `本次本地只读盘点共 ${records.length} 个工作簿，其中已识别基线结构 ${baselineCount} 个、候选学生逐题/科目矩阵未确认结构 ${candidateCount} 个；候选结构须人工核对科目、授权范围与真实语义后建立专用适配，不自动视为已通过专用格式验收。`
    : `本次本地只读盘点共 ${records.length} 个工作簿，其中已识别基线格式 ${baselineCount} 个、非基线普通/非考试结构 ${nonBaselineCount} 个、候选学生逐题矩阵结构 ${candidateCount} 个；未发现可确认的其他五科真实个人逐题或校内期中专用导出原件，故 T09-01 / T09-04 的真实专用格式验收须标 BLOCKED_DATA。`,
  privacy: '仅输出白名单教学字段关键词、行列规模、文件哈希与已知4样本文件名；其他文件用哈希代称，不含学生姓名或编号。',
  records
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ out: outFile, scopeLabel: summary.scopeLabel, totalWorkbooksFound: summary.totalWorkbooksFound, byCategory: summary.byCategory, hasOtherFiveSubjectRealQuestionFiles: summary.hasOtherFiveSubjectRealQuestionFiles }, null, 2));
