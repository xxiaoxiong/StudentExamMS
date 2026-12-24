// Generates pure-synthetic historical-teaching demo workbooks (no real student data, no de-identified patterns).
// Output: demo-data/raw/*.xlsx + demo-data/manifest.json
import fs from 'node:fs';
import path from 'node:path';
import XLSX from 'xlsx';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'demo-data', 'raw');
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const SCHOOL = '启明实验中学';
const GRADE = '高二';
const ACADEMIC_YEAR = '2026-2027';
const CLASS_CODE = '03';
const CLASS_NAME = '高二3班';
const CLASS_LABEL = '3班';
const NOTE = '本文件为 StudentExamMS 软件演示用纯合成数据，所有姓名/考号/成绩均为虚构，不含任何真实学生信息。';

const STUDENTS = [
  { name: '陈思远', gender: '男' }, { name: '林晓岚', gender: '女' },
  { name: '周予安', gender: '男' }, { name: '许知夏', gender: '女' },
  { name: '沈明哲', gender: '男' }, { name: '顾清和', gender: '男' },
  { name: '陆嘉树', gender: '男' }, { name: '苏若溪', gender: '女' },
  { name: '唐景行', gender: '男' }, { name: '宋知微', gender: '女' },
  { name: '韩子墨', gender: '男' }, { name: '叶清扬', gender: '男' },
  { name: '方梓晴', gender: '女' }, { name: '程以宁', gender: '女' },
  { name: '白书禾', gender: '女' }, { name: '江晚舟', gender: '男' },
  { name: '秦朗', gender: '男' }, { name: '夏沐言', gender: '女' },
  { name: '贺云舒', gender: '女' }, { name: '温以沫', gender: '女' }
].map((s, i) => ({
  index: i,
  ...s,
  candidateNo: `992603${String(i + 1).padStart(2, '0')}`,
  studentNo: 260301 + i
}));

const EXAMS = [
  {
    key: 'E1', label: '历史9月月考', name: '历史9月月考', date: '2026-09-25', seed: 11,
    filePrefix: '02_历史9月月考',
    title: `${SCHOOL}${ACADEMIC_YEAR}学年上学期${GRADE}年级9月月考总成绩数据(历史类)`,
    historyScores: [78, 85, 62, 91, 58, 74, 66, 88, 71, 69, 80, 55, 63, 93, 76, 60, 82, 68, 72, 57],
    ranked: false
  },
  {
    key: 'E2', label: '历史10月月考', name: '历史10月月考', date: '2026-10-30', seed: 22,
    filePrefix: '04_历史10月月考',
    title: `${SCHOOL}${ACADEMIC_YEAR}学年上学期${GRADE}年级10月月考总成绩数据(历史类)(含排名)`,
    historyScores: [82, 79, 66, 87, 66, 70, 72, 84, 74, 64, 86, 61, 68, 90, 80, 65, 76, 59, 0, null],
    ranked: true
  },
  {
    key: 'E3', label: '历史11月期中', name: '历史11月期中', date: '2026-11-27', seed: 33,
    filePrefix: '06_历史11月期中',
    title: `${SCHOOL}${ACADEMIC_YEAR}学年上学期${GRADE}年级11月期中考试总成绩数据(历史类)`,
    historyScores: [84, 73, 70, 83, 77, 68, 69, 85, 71, 67, 83, 63, 74, 86, 81, 69, null, 68, 58, 63],
    ranked: true
  }
];

const SUBJECTS = [
  { code: 'chinese', label: '语文' }, { code: 'math', label: '数学' }, { code: 'english', label: '英语' },
  { code: 'politics', label: '政治' }, { code: 'history', label: '历史' }, { code: 'geography', label: '地理' }
];
const STANDARD_HEADERS = ['学校', '行政班', '考生号', '姓名', '准考证号', '考生类型', '学号', '选科组合', '备注', '总分', '新高考总分', '新高考语数外总分', '新高考3+1总分', '新高考原始总分', '语文', '数学', '英语', '政治', '物理', '化学', '历史', '地理', '生物', '日语'];

function round4(n) {
  return Number(Number(n).toFixed(4));
}

function synthSubjectScore(si, examSeed, subject) {
  const base = { 语文: 70, 数学: 64, 英语: 72, 政治: 66, 地理: 68 }[subject];
  const delta = ((si * 7 + examSeed * 5 + subject.length * 3) % 29) - 9;
  return Math.max(42, Math.min(98, base + delta));
}

function examSubjectRows(exam) {
  return STUDENTS.map((st) => {
    const raw = exam.historyScores[st.index];
    const absent = raw === null;
    const scores = {};
    for (const sub of SUBJECTS) {
      if (sub.code === 'history') scores[sub.label] = absent ? '缺考' : raw;
      else scores[sub.label] = absent ? '缺考' : synthSubjectScore(st.index, exam.seed, sub.label);
    }
    return { student: st, absent, scores };
  });
}

function totalsOf(scores) {
  if (scores.历史 === '缺考') {
    return { 总分: '缺考', 新高考总分: '缺考', 新高考语数外总分: '缺考', '新高考3+1总分': '缺考', 新高考原始总分: '缺考' };
  }
  const sum6 = SUBJECTS.reduce((a, s) => a + Number(scores[s.label]), 0);
  return {
    总分: sum6,
    新高考总分: sum6,
    新高考语数外总分: scores.语文 + scores.数学 + scores.英语,
    '新高考3+1总分': scores.语文 + scores.数学 + scores.英语 + scores.历史,
    新高考原始总分: sum6
  };
}

function writeSummaryWorkbook(exam, fileName, options = {}) {
  const headers = options.headers || STANDARD_HEADERS;
  const rows = [[`${exam.title}（纯合成演示数据）`], headers];
  for (const row of examSubjectRows(exam)) {
    const totals = totalsOf(row.scores);
    const line = headers.map((h) => {
      if (h === '学校') return SCHOOL;
      if (h === '行政班') return CLASS_LABEL;
      if (h === '考生号' || h === '准考证号') return row.student.candidateNo;
      if (h === '姓名') return row.student.name;
      if (h === '考生类型') return '学籍生';
      if (h === '学号') return row.student.studentNo;
      if (h === '选科组合') return '历地政';
      if (h === '备注') return '';
      if (h in totals) return totals[h];
      if (h in row.scores) return row.scores[h];
      return '';
    });
    rows.push(line);
  }
  rows.push(['说明', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']);
  rows.push([NOTE, '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']);
  const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: false });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '总成绩数据(历史类)');
  fs.writeFileSync(path.join(OUT_DIR, fileName), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

const RANK_METRICS = ['总分', '新高考总分', '新高考语数外总分', '新高考3+1总分', '新高考原始总分', '语文', '数学', '英语', '政治', '物理', '化学', '历史', '地理', '生物', '日语'];
const RANK_SUBS = ['分数', '全省文科全体排名(不含缺考)', '市文科名次*', '区县文科名次*', '校文科名次*', '班名次*'];

function writeRankedWorkbook(exam, fileName) {
  const row1 = [...STANDARD_HEADERS.slice(0, 9)];
  for (const m of RANK_METRICS) row1.push(m, '', '', '', '', '');
  const row2 = ['', '', '', '', '', '', '', '', ''];
  for (let i = 0; i < RANK_METRICS.length; i++) row2.push(...RANK_SUBS);
  const rows = [[`${exam.title}（纯合成演示数据）`], row1, row2];
  const metricScores = new Map();
  const data = examSubjectRows(exam);
  for (const m of RANK_METRICS) {
    const vals = data.map((row) => {
      const totals = totalsOf(row.scores);
      if (m in totals) return row.absent ? null : totals[m];
      return row.absent ? null : row.scores[m];
    });
    metricScores.set(m, vals);
  }
  const rankMaps = new Map();
  for (const m of RANK_METRICS) {
    const vals = metricScores.get(m);
    const ranks = vals.map((v, i) => {
      if (v === null || v === undefined) return null;
      const better = vals.filter((x) => x !== null && x !== undefined && x > v).length;
      let rank = better + 1;
      if (m === '历史' && v === 0) rank = vals.filter((x) => x !== null && x !== undefined && x > 0).length + 1;
      return rank;
    });
    rankMaps.set(m, ranks);
  }
  for (const row of data) {
    const line = [
      SCHOOL, CLASS_LABEL, row.student.candidateNo, row.student.name, row.student.candidateNo, '学籍生',
      row.student.studentNo, '历地政', ''
    ];
    for (const m of RANK_METRICS) {
      const isReportedSubject = SUBJECTS.some((s) => s.label === m);
      const isTotal = m.startsWith('总分') || m === '新高考总分' || m === '新高考语数外总分' || m === '新高考3+1总分' || m === '新高考原始总分';
      if (!isReportedSubject && !isTotal) {
        line.push('', '', '', '', '', '');
        continue;
      }
      const val = metricScores.get(m)[row.student.index];
      if (val === null || val === undefined) {
        line.push('缺考', '', '', '', '', '');
        continue;
      }
      const r = rankMaps.get(m)[row.student.index] || 1;
      line.push(val, 120 + r * 7, 40 + r * 3, 15 + r * 2, 8 + r, r);
    }
    rows.push(line);
  }
  rows.push(['说明', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']);
  rows.push([NOTE]);
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const merges = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 98 } }];
  for (let c = 0; c < 9; c++) merges.push({ s: { r: 1, c }, e: { r: 2, c } });
  for (let g = 0; g < RANK_METRICS.length; g++) {
    const start = 9 + g * 6;
    merges.push({ s: { r: 1, c: start }, e: { r: 2 - 1, c: start + 5 } });
  }
  ws['!merges'] = merges;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '总成绩数据(历史类)(含排名)');
  fs.writeFileSync(path.join(OUT_DIR, fileName), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

function writeRosterWorkbook(fileName) {
  const rows = [[`${GRADE}（${CLASS_CODE}）班花名册（纯合成演示数据）`], ['序号', '姓名', '性别', '考生号', '学号']];
  for (const st of STUDENTS) rows.push([st.index + 1, st.name, st.gender, st.candidateNo, st.studentNo]);
  rows.push(['说明', '', '', '', '']);
  rows.push([NOTE, '', '', '', '']);
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  fs.writeFileSync(path.join(OUT_DIR, fileName), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

// History paper structure: 10 objective (3 points each = 30) + 6 subjective leaves (70) = 100.
const OBJECTIVE = [
  { code: '1', max: 3, answer: 'B' }, { code: '2', max: 3, answer: 'C' },
  { code: '3', max: 3, answer: 'A' }, { code: '4', max: 3, answer: 'D' },
  { code: '5', max: 3, answer: 'B' }, { code: '6', max: 3, answer: 'A' },
  { code: '7', max: 3, answer: 'C' }, { code: '8', max: 3, answer: 'D' },
  { code: '9', max: 3, answer: 'B' }, { code: '10', max: 3, answer: 'C' }
];
const SUBJECTIVE = [
  { code: '1001', name: '11(1)', max: 10 }, { code: '1002', name: '11(2)', max: 12 },
  { code: '1003', name: '12(1)', max: 10 }, { code: '1004', name: '12(2)', max: 12 },
  { code: '1005', name: '13(1)', max: 12 }, { code: '1006', name: '13(2)', max: 14 }
];
const OPTION_LETTERS = ['A', 'B', 'C', 'D'];

function allocateSubjective(total, caps, seed) {
  const out = caps.map(() => 0);
  if (total <= 0) return out;
  const weights = caps.map((c, i) => c * (0.65 + (((seed * 7 + i * 3) % 9) / 10)));
  const wsum = weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < caps.length; i++) out[i] = Math.min(caps[i], Math.floor((total * weights[i]) / wsum));
  let diff = total - out.reduce((a, b) => a + b, 0);
  let step = seed % caps.length;
  let guard = 0;
  while (diff > 0 && guard < 2000) {
    const i = step++ % caps.length;
    if (out[i] < caps[i]) { out[i] += 1; diff -= 1; }
    guard++;
  }
  if (diff !== 0) throw new Error(`allocateSubjective failed total=${total}`);
  return out;
}

function computeStats(scores, max) {
  const n = scores.length;
  const mean = scores.reduce((a, b) => a + b, 0) / n;
  const variance = scores.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  return {
    stdev: round4(Math.sqrt(variance)),
    passRate: round4(scores.filter((s) => s >= max * 0.6).length / n),
    excellentRate: round4(scores.filter((s) => s >= max * 0.8).length / n),
    min: Math.min(...scores),
    max: Math.max(...scores),
    difficulty: round4(mean / max),
    lowRate: round4(scores.filter((s) => s < max * 0.3).length / n)
  };
}

function statsCols(st) {
  return [st.stdev, st.passRate, st.excellentRate, st.min, st.max, st.difficulty, st.lowRate];
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function generateQuestionScoresForExam(exam) {
  const effective = STUDENTS
    .map((st) => ({ st, score: exam.historyScores[st.index] }))
    .filter((x) => x.score !== null);
  const perStudent = new Map();
  for (const { st, score } of effective) {
    const correct = score === 0 ? 0 : Math.min(10, Math.max(1, Math.round(score / 10)));
    let safeCorrect = correct;
    while (safeCorrect * 3 > score) safeCorrect -= 1;
    const wrongCount = 10 - safeCorrect;
    const order = Array.from({ length: 10 }, (_, i) => i).sort((a, b) => {
      const ka = (a * 7 + st.index * 11 + exam.seed * 13) % 97;
      const kb = (b * 7 + st.index * 11 + exam.seed * 13) % 97;
      return ka - kb || a - b;
    });
    const wrong = new Set(order.slice(0, wrongCount));
    const objScores = OBJECTIVE.map((q, i) => (wrong.has(i) ? 0 : q.max));
    const objectiveSum = objScores.reduce((a, b) => a + b, 0);
    const subjScores = allocateSubjective(score - objectiveSum, SUBJECTIVE.map((q) => q.max), st.index * 13 + exam.seed);
    const totalByLeaf = [...objScores, ...subjScores];
    const sum = totalByLeaf.reduce((a, b) => a + b, 0);
    if (sum !== score) throw new Error(`question sum mismatch ${exam.key} ${st.name}: ${sum} != ${score}`);
    perStudent.set(st.index, { objScores, subjScores, choices: OBJECTIVE.map((q, i) => (wrong.has(i) ? OPTION_LETTERS.filter((l) => l !== q.answer)[(st.index + i + exam.seed) % 3] : q.answer)) });
  }
  return { effective, perStudent };
}

function writeHistoryAnalysisWorkbook(exam, fileName) {
  const { effective, perStudent } = generateQuestionScoresForExam(exam);
  const n = effective.length;
  const header = ['题目', '名称', '满分值', '实考人数', '标准差', '及格率', '优秀率', '最低分', '最高分', '难度', '低分率', 'A', 'B', 'C', 'D', '答错名单'];
  const rows = [[`高二（${CLASS_CODE}）班历史学科分析（${exam.label}，纯合成演示数据）`], header];

  // Class region: each leaf row.
  for (let qi = 0; qi < OBJECTIVE.length; qi++) {
    const q = OBJECTIVE[qi];
    const scores = effective.map(({ st }) => perStudent.get(st.index).objScores[qi]);
    const st = computeStats(scores, q.max);
    const counts = { A: 0, B: 0, C: 0, D: 0 };
    for (const { st: stu } of effective) counts[perStudent.get(stu.index).choices[qi]] += 1;
    const list = effective.filter(({ st: stu }) => perStudent.get(stu.index).objScores[qi] < q.max)
      .map(({ st: stu }) => `${stu.name}(0)`).join(',');
    rows.push([q.code, q.answer, q.max, n, ...statsCols(st),
      round4(counts.A / n), round4(counts.B / n), round4(counts.C / n), round4(counts.D / n), list]);
  }
  for (let qi = 0; qi < SUBJECTIVE.length; qi++) {
    const q = SUBJECTIVE[qi];
    const scores = effective.map(({ st }) => perStudent.get(st.index).subjScores[qi]);
    const st = computeStats(scores, q.max);
    const list = effective.filter(({ st: stu }) => perStudent.get(stu.index).subjScores[qi] < q.max)
      .map(({ st: stu }) => `${stu.name}(${perStudent.get(stu.index).subjScores[qi]})`).join(',');
    rows.push([q.code, q.name, q.max, n, ...statsCols(st), '', '', '', '', list]);
  }
  const official = effective.map(({ score }) => score);
  const objSums = effective.map(({ st }) => perStudent.get(st.index).objScores.reduce((a, b) => a + b, 0));
  const subjSums = effective.map(({ st }) => perStudent.get(st.index).subjScores.reduce((a, b) => a + b, 0));
  rows.push(['客观分', `题目数${OBJECTIVE.length}`, 30, n, ...statsCols(computeStats(objSums, 30)), '', '', '', '', '']);
  rows.push(['主观分', `题目数${SUBJECTIVE.length}`, 70, n, ...statsCols(computeStats(subjSums, 70)), '', '', '', '', '']);
  rows.push(['全卷', '全卷', 100, n, ...statsCols(computeStats(official, 100)), '', '', '', '', '']);

  // School region (aggregate only, 160 synthetic examinees; never produces individual scores).
  const SCHOOL_N = 160;
  const schoolHeader = [...header.slice(0, 15), ''];
  rows.push([`${SCHOOL}全部考生历史学科分析（纯合成群体统计 N=${SCHOOL_N}）`]);
  rows.push(schoolHeader);
  const schoolQ = [];
  const objProbs = [0.62, 0.85, 0.72, 0.9, 0.87, 0.83, 0.69, 0.59, 0.75, 0.45];
  for (let qi = 0; qi < OBJECTIVE.length; qi++) {
    const q = OBJECTIVE[qi];
    const rnd = lcg(501 + qi * 37 + exam.seed * 11);
    const scores = Array.from({ length: SCHOOL_N }, () => (rnd() < objProbs[qi] ? q.max : 0));
    const st = computeStats(scores, q.max);
    const correct = scores.filter((s) => s === q.max).length / SCHOOL_N;
    const rest = (1 - correct) / 3;
    const ratios = OPTION_LETTERS.map((l) => (l === q.answer ? round4(correct) : round4(rest)));
    schoolQ.push(scores);
    rows.push([q.code, q.answer, q.max, SCHOOL_N, ...statsCols(st), ...ratios, '']);
  }
  for (let qi = 0; qi < SUBJECTIVE.length; qi++) {
    const q = SUBJECTIVE[qi];
    const rnd = lcg(901 + qi * 53 + exam.seed * 17);
    const scores = Array.from({ length: SCHOOL_N }, () => {
      const r = rnd();
      return Math.max(0, Math.min(q.max, Math.round(q.max * (0.22 + 0.62 * r))));
    });
    const st = computeStats(scores, q.max);
    schoolQ.push(scores);
    rows.push([q.code, q.name, q.max, SCHOOL_N, ...statsCols(st), '', '', '', '', '']);
  }
  const schoolObj = Array.from({ length: SCHOOL_N }, (_, i) => schoolQ.slice(0, OBJECTIVE.length).reduce((a, arr) => a + arr[i], 0));
  const schoolSubj = Array.from({ length: SCHOOL_N }, (_, i) => schoolQ.slice(OBJECTIVE.length).reduce((a, arr) => a + arr[i], 0));
  const schoolAll = schoolObj.map((v, i) => v + schoolSubj[i]);
  rows.push(['客观分', `题目数${OBJECTIVE.length}`, 30, SCHOOL_N, ...statsCols(computeStats(schoolObj, 30)), '', '', '', '', '']);
  rows.push(['主观分', `题目数${SUBJECTIVE.length}`, 70, SCHOOL_N, ...statsCols(computeStats(schoolSubj, 70)), '', '', '', '', '']);
  rows.push(['全卷', '全卷', 100, SCHOOL_N, ...statsCols(computeStats(schoolAll, 100)), '', '', '', '', '']);

  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '历史');
  fs.writeFileSync(path.join(OUT_DIR, fileName), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

writeRosterWorkbook('01_学生花名册.xlsx');
for (const exam of EXAMS) {
  if (exam.ranked) writeRankedWorkbook(exam, `${exam.filePrefix}_成绩与排名.xlsx`);
  else writeSummaryWorkbook(exam, `${exam.filePrefix}_成绩单.xlsx`);
  writeHistoryAnalysisWorkbook(exam, `${exam.filePrefix.replace(/^0[246]/, (m) => ({ '02': '03', '04': '05', '06': '07' }[m]))}_逐题分析.xlsx`);
}

// Math-only follow-up exam (dated after the latest history exam to verify "latest history exam" is not just the newest any-exam).
const mathExam = {
  key: 'MATH', label: '数学12月周测', name: '数学周测（仅数学）', date: '2026-12-08', seed: 44,
  title: `${SCHOOL}${ACADEMIC_YEAR}学年上学期${GRADE}年级12月数学周测（仅数学）`,
  historyScores: STUDENTS.map(() => null)
};
const mathHeaders = STANDARD_HEADERS.filter((h) => h !== '历史');
{
  const rows = [[`${mathExam.title}（纯合成演示数据）`], mathHeaders];
  for (const st of STUDENTS) {
    const math = synthSubjectScore(st.index, mathExam.seed + 3, '数学');
    const line = mathHeaders.map((h) => {
      if (h === '学校') return SCHOOL;
      if (h === '行政班') return CLASS_LABEL;
      if (h === '考生号' || h === '准考证号') return st.candidateNo;
      if (h === '姓名') return st.name;
      if (h === '考生类型') return '学籍生';
      if (h === '学号') return st.studentNo;
      if (h === '选科组合') return '历地政';
      if (h === '数学') return math;
      if (h === '总分') return math;
      return '';
    });
    rows.push(line);
  }
  rows.push(['说明', ...Array(mathHeaders.length - 1).fill('')]);
  rows.push([NOTE, ...Array(mathHeaders.length - 1).fill('')]);
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '总成绩数据(历史类)');
  fs.writeFileSync(path.join(OUT_DIR, '08_数学周测_仅数学.xlsx'), XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

const manifest = {
  generatedAt: new Date().toISOString(),
  synthetic: true,
  notice: NOTE,
  school: SCHOOL,
  academicYear: ACADEMIC_YEAR,
  grade: GRADE,
  classCode: CLASS_CODE,
  className: CLASS_NAME,
  students: STUDENTS.map((s) => ({ index: s.index + 1, name: s.name, gender: s.gender, candidateNo: s.candidateNo, studentNo: s.studentNo })),
  exams: [
    ...EXAMS.map((e) => ({
      key: e.key, name: e.name, date: e.date,
      files: [
        e.ranked ? `${e.filePrefix}_成绩与排名.xlsx` : `${e.filePrefix}_成绩单.xlsx`,
        `${e.filePrefix.replace(/^0[246]/, (m) => ({ '02': '03', '04': '05', '06': '07' }[m]))}_逐题分析.xlsx`
      ],
      historyScores: STUDENTS.map((st, i) => ({ name: st.name, score: e.historyScores[i] === null ? '缺考' : e.historyScores[i] }))
    })),
    { key: 'MATH', name: mathExam.name, date: mathExam.date, files: ['08_数学周测_仅数学.xlsx'], note: '仅数学、无历史字段；日期晚于历史11月期中，用于验证最新历史考试仍为历史11月期中' }
  ],
  files: fs.readdirSync(OUT_DIR).sort()
};
fs.writeFileSync(path.join(ROOT, 'demo-data', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ outDir: path.relative(ROOT, OUT_DIR), files: manifest.files }, null, 2));
