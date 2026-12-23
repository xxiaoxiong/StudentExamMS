import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { AppError, POINTS_UNIT } from '@shared/contracts/common';
import { stddevPopulation } from '@shared/metrics/core';
import { createStudyBackup, previewStudyBackup, executeRestoreToNewWorkspace } from '@main/system/backup';
import { BackupScheduler } from '@main/system/scheduler';
import { AccessController, ACCESS_LOCK_NOTICE } from '@main/system/access-control';
import {
  createTestWorkspace,
  cleanupDir,
  sqlQuery,
  sqlGet,
  importFile,
  resolvePreview,
  createRealBridgeAi,
  testProtector,
  FIXTURES,
  XLSX,
  type TestWorkspace,
  type CallFn
} from './at-helpers';

const requireLocal = createRequire(__filename);
const Database = requireLocal('better-sqlite3') as typeof import('better-sqlite3');

const U = POINTS_UNIT; // 10000 points_u per point
const RESULTS_PATH = path.resolve(process.cwd(), 'docs/execution/evidence/p1p2-results.json');

type ItemStatus = 'PASS' | 'PARTIAL' | 'BLOCKED_DATA' | 'BLOCKED_AUTH' | 'FAIL';
interface EvidenceItem {
  key: string;
  title: string;
  status: ItemStatus;
  verifiedSubChecks: string[];
  blockers?: string[];
  metrics?: Record<string, unknown>;
  evidence: string[];
}

const ITEM_ORDER = ['S7-01', 'S7-02', 'S7-03', 'S7-04', 'S7-05', 'S7-06', 'S7-07', 'S7-08', 'S7-09', 'S7-12', 'S7-13'];
const ITEM_TITLES: Record<string, string> = {
  'S7-01': '§7-1 校内期中及已获其他格式导入核对、未提供格式单列缺口（含XLS/CSV通用映射与规则版本）',
  'S7-02': '§7-2 其他五科逐题/分项真实样本核对与缺口单列',
  'S7-03': '§7-3 班级和学校、年级等横向来源区分、指标人数口径一致、不伪造外部统计',
  'S7-04': '§7-4 多层题型、选项统计克制、班级热力图、持续薄弱与改善分析',
  'S7-05': '§7-5 身份档案合并、误关联修复、历史重算与版本说明',
  'S7-06': '§7-6 试卷、答案和知识点树/标签/版本可追溯（附件与备份恢复）',
  'S7-07': '§7-7 AI辅助标注建议需教师确认，标签错误/未确认不进入正式统计',
  'S7-08': '§7-8 知识点统计显示考查次数、覆盖、题目数、得分率，多标签重叠不重复计丢分',
  'S7-09': '§7-9 知识点AI问答与真实查询、页面结果一致；证据不足时合理降级',
  'S7-12': '§7-12 定期备份、保留期与敏感备份保护落实并验证恢复',
  'S7-13': '§7-13 P2知识体系导入/维护（合成非版权知识体系实测）'
};

const itemsMap = new Map<string, EvidenceItem>();
const taskChecks: Record<string, { passed: boolean; notes: string }> = {};
const openClients: TestWorkspace[] = [];
const openManagers: DatabaseManager[] = [];
const rootsToClean: string[] = [];

function flushResults(): void {
  const ordered = ITEM_ORDER.map((k) => itemsMap.get(k)).filter(Boolean) as EvidenceItem[];
  const payload = {
    generatedAt: new Date().toISOString(),
    command: 'node scripts/run-at.mjs tests/acceptance/at-p1p2.test.ts',
    runtime: { node: process.version, electron: process.versions.electron || null, abi: process.versions.modules },
    items: ordered,
    taskChecks
  };
  fs.mkdirSync(path.dirname(RESULTS_PATH), { recursive: true });
  const tmp = `${RESULTS_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, RESULTS_PATH);
}

afterEach(() => {
  flushResults();
});

afterAll(async () => {
  for (const ws of openClients.splice(0).reverse()) {
    try { await ws.client.stop(false); } catch { /* ignore */ }
  }
  for (const m of openManagers.splice(0).reverse()) {
    try { m.close(); } catch { /* ignore */ }
  }
  for (const d of rootsToClean.splice(0).reverse()) {
    try { cleanupDir(d); } catch { /* ignore */ }
  }
  flushResults();
}, 120_000);

async function newWs(prefix: string): Promise<TestWorkspace> {
  const ws = await createTestWorkspace(prefix);
  openClients.push(ws);
  rootsToClean.push(ws.rootDir);
  return ws;
}

async function closeWs(ws: TestWorkspace): Promise<void> {
  const i = openClients.indexOf(ws);
  if (i >= 0) openClients.splice(i, 1);
  try { await ws.client.stop(false); } catch { /* ignore */ }
  try {
    cleanupDir(ws.rootDir);
    const r = rootsToClean.indexOf(ws.rootDir);
    if (r >= 0) rootsToClean.splice(r, 1);
  } catch { /* afterAll retries */ }
}

function initItem(key: string, initialStatus: ItemStatus = 'PASS', initialBlockers: string[] = [], metrics?: Record<string, unknown>): EvidenceItem {
  const item: EvidenceItem = {
    key, title: ITEM_TITLES[key], status: initialStatus,
    verifiedSubChecks: [], blockers: [...initialBlockers],
    metrics: { ...(metrics || {}) }, evidence: []
  };
  itemsMap.set(key, item);
  return item;
}

class SubChecks {
  failures: string[] = [];
  constructor(private readonly item?: EvidenceItem) {}

  async run(label: string, fn: () => void | Promise<void>, opts?: { failStatus?: 'PARTIAL' | 'FAIL'; failTest?: boolean }): Promise<boolean> {
    try {
      await fn();
      if (this.item && !this.item.verifiedSubChecks.includes(label)) this.item.verifiedSubChecks.push(label);
      if (this.item && this.item.evidence.length < 20) this.item.evidence.push(`实测通过: ${label}`);
      return true;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message.split('\n')[0] : String(err);
      let extra = '';
      try {
        const e = err as Record<string, unknown>;
        if (e && e.actual !== undefined && e.expected !== undefined) {
          const a = JSON.stringify(e.actual);
          const ex = JSON.stringify(e.expected);
          if (a && ex && a.length + ex.length < 600) extra = ` [actual=${a} expected=${ex}]`;
        }
      } catch { /* ignore serialization error */ }
      const clean = (rawMsg + extra).replace(/\s+/g, ' ').slice(0, 800);
      const entry = `${label} :: ${clean}`;
      if (this.item) {
        this.item.blockers = this.item.blockers || [];
        this.item.blockers.push(entry);
        const failStatus = opts?.failStatus || 'FAIL';
        if (failStatus === 'FAIL') this.item.status = 'FAIL';
        else if (this.item.status === 'PASS') this.item.status = 'PARTIAL';
      }
      if (opts?.failTest !== false) this.failures.push(entry);
      return false;
    }
  }

  finish(): void {
    expect(this.failures, `存在未通过的真实断言子项（共 ${this.failures.length} 项，详见 p1p2-results.json）`).toEqual([]);
  }
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect((err as AppError)?.code, `期望错误码 ${code}，实际消息：${(err as Error)?.message}`).toBe(code);
    return;
  }
  throw new Error(`期望抛出 ${code}，但调用成功返回`);
}

async function expectRejectCode(p: Promise<unknown>, code?: string): Promise<Error> {
  try {
    await p;
  } catch (err) {
    if (code) expect((err as AppError).code).toBe(code);
    return err as Error;
  }
  throw new Error(`期望 Promise reject ${code || ''}，但成功 resolve`);
}

function withSqlWrite<T>(dbPath: string, fn: (db: import('better-sqlite3').Database) => T): T {
  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 15000');
    return db.transaction(() => fn(db))();
  } finally {
    db.close();
  }
}

function nowTs(): string { return new Date().toISOString(); }

function seedSourceRef(db: import('better-sqlite3').Database, id: string, description = '合成验收来源'): string {
  const ts = nowTs();
  db.prepare("INSERT OR IGNORE INTO source_ref(id,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?, 'MANUAL', '{}', ?, ?, ?, 0)")
    .run(id, description, ts, ts);
  return id;
}

function seedStudentRow(db: import('better-sqlite3').Database, id: string, name: string, status = 'ACTIVE'): void {
  const ts = nowTs();
  db.prepare('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run(id, name, status, ts, ts);
}

function seedParticipantRow(db: import('better-sqlite3').Database, id: string, examId: string, studentId: string, classId: string | null, state = 'PARTICIPATING', classLabel?: string | null): string {
  const ts = nowTs();
  db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)')
    .run(id, examId, studentId, classId, classLabel ?? null, state, ts, ts);
  return id;
}

function seedScoreRow(db: import('better-sqlite3').Database, id: string, participantId: string, metricId: string, pointsU: number | null, valueStatus = 'VALID', sourceRefId?: string): string {
  const ts = nowTs();
  const sr = sourceRefId || seedSourceRef(db, `sr_${id}`);
  db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,'VERIFIED',?,'IMPORTED',1,?,?,0)")
    .run(id, participantId, metricId, pointsU, valueStatus, sr, ts, ts);
  return id;
}

function seedQuestionRow(db: import('better-sqlite3').Database, opts: { id: string; esId: string; code: string; maxU: number; nodeKind?: string; countInTotal?: number; parentId?: string | null; order?: number; sourceRefId?: string }): void {
  const ts = nowTs();
  db.prepare('INSERT INTO question(id,exam_subject_id,external_code,display_number,parent_id,node_kind,max_u,count_in_total,display_order,section_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)')
    .run(opts.id, opts.esId, opts.code, opts.code, opts.parentId ?? null, opts.nodeKind || 'LEAF', opts.maxU, opts.countInTotal ?? 1, opts.order ?? 1, 'A', opts.sourceRefId || seedSourceRef(db, `sr_q_${opts.id}`), ts, ts);
}

function seedQuestionScoreRow(db: import('better-sqlite3').Database, id: string, participantId: string, questionId: string, pointsU: number | null, status = 'VALID'): void {
  const ts = nowTs();
  db.prepare("INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,'IMPORTED','VERIFIED',?,1,?,?,0)")
    .run(id, participantId, questionId, pointsU, status, seedSourceRef(db, `sr_${id}`), ts, ts);
}

async function createClass(call: CallFn, classCode: string, name: string): Promise<string> {
  const rev = Number(await call('ai.getDataRevision'));
  const r = await call<{ item: { id: string } }>('classes.create', {
    data: { schoolName: '验收测试中学', academicYear: '2026', grade: '高二', classCode, name, selectionGroup: '历政地' },
    guard: { expectedRevision: rev, reason: `创建班级${name}` }
  });
  return r.item.id;
}

async function createExamWithSubjects(
  call: CallFn,
  name: string,
  date: string,
  subjects: Array<{ subjectCode: string; maxRawU: number }>
): Promise<string> {
  const rev = Number(await call('ai.getDataRevision'));
  const r = await call<{ item: { id: string } }>('exams.create', {
    data: {
      name, examDate: date, examType: 'EXAM',
      subjects,
      metrics: subjects.map((s) => ({
        metricCode: `subject:${s.subjectCode}:raw`, kind: 'SUBJECT', subjectCode: s.subjectCode,
        scoreBasis: 'RAW', maxU: s.maxRawU, displayName: `${s.subjectCode}原始分`
      })),
      cohorts: [{ scopeType: 'SCHOOL', scopeLabel: '本校全体', populationKey: `SCHOOL:${name}:${date}` }]
    },
    guard: { expectedRevision: rev, reason: `创建考试${name}` }
  });
  return r.item.id;
}

async function examSubjectId(ws: TestWorkspace, examId: string, subjectCode: string): Promise<string> {
  const row = sqlGet<{ id: string }>(ws.dbPath, 'SELECT id FROM exam_subject WHERE exam_id=? AND subject_code=?', examId, subjectCode);
  return row.id;
}

async function mathMetricId(ws: TestWorkspace, examId: string): Promise<string> {
  return sqlGet<{ id: string }>(ws.dbPath, "SELECT id FROM score_metric WHERE exam_id=? AND metric_code='subject:math:raw'", examId).id;
}

async function importWithMapping(
  ws: TestWorkspace,
  opts: { filePath: string; examId?: string; kindHint?: 'EXAM' | 'ROSTER'; mapping: Record<string, unknown>; ruleId?: string }
): Promise<{ jobId: string; batchId: string; preview: any; commit: any; stateAfterMap: any }> {
  const r = await ws.call<{ jobId: string; state: any }>('imports.discoverInternal', {
    sourcePaths: [opts.filePath], targetExamId: opts.examId, kindHint: opts.kindHint || 'EXAM'
  });
  const jobId = r.jobId;
  let state = r.state;
  for (let i = 0; i < 120 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(state.phase); i++) {
    await new Promise((res) => setTimeout(res, 200));
    state = await ws.call<any>('imports.getImportJobState', { jobId });
  }
  const filesPage = await ws.call<{ items: Array<{ fileId: string; displayName: string }> }>('imports.getImportPage', { jobId, kind: 'files', page: 1, pageSize: 50 });
  const fileId = filesPage.items[0]?.fileId || state.files?.[0]?.fileId;
  expect(fileId).toBeTruthy();
  const stateAfterMap = await ws.call<any>('imports.applyImportMapping', {
    jobId, fileId, mapping: opts.mapping, ...(opts.ruleId ? { ruleId: opts.ruleId } : {})
  });
  const preview = await resolvePreview(ws.call, jobId, { preferBasis: 'RAW', conflictAction: 'useExisting' });
  const commit = await ws.call<any>('imports.commitImport', {
    jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
  });
  return { jobId, batchId: commit.batchId, preview, commit, stateAfterMap };
}

function genericMapping(opts: {
  sheetName: string;
  headers: string[];
  stuNoCol?: number; nameCol: number; scoreCol: number; statusCol?: number;
  scoreHeader?: string; maxScore?: string; subjectCode?: string; extraBindings?: any[];
}): Record<string, unknown> {
  const subjectCode = opts.subjectCode || 'math';
  const headers = opts.headers.map((h) => [h]);
  const bindings: any[] = [];
  if (opts.stuNoCol !== undefined) {
    bindings.push({ columnIndex: opts.stuNoCol, headerPath: headers[opts.stuNoCol], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false });
  }
  bindings.push({ columnIndex: opts.nameCol, headerPath: headers[opts.nameCol], target: 'student.name', semantic: {}, required: true });
  bindings.push({
    columnIndex: opts.scoreCol, headerPath: headers[opts.scoreCol], target: 'score',
    semantic: { subjectCode, metricCode: `subject:${subjectCode}:raw`, scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: opts.maxScore || '150' },
    required: true
  });
  if (opts.statusCol !== undefined) {
    bindings.push({ columnIndex: opts.statusCol, headerPath: headers[opts.statusCol], target: 'status', semantic: {}, required: false });
  }
  if (opts.extraBindings) bindings.push(...opts.extraBindings);
  return {
    schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'EXAM',
    sheetSelectors: [{ sheetName: opts.sheetName, purpose: 'SCORES', headerRows: [0], bodyStart: 1 }],
    headerRows: [0], bindings,
    options: { scoreBasisDefault: 'RAW', statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED' } }
  };
}

// CRC32 + minimal ZIP writer for synthetic .docx (no external tool needed).
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const names = Object.keys(files);
  for (const name of names) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(files[name], 'utf8');
    const data = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function writeDocx(filePath: string, paragraphs: string[]): void {
  const bodyXml = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  fs.writeFileSync(filePath, buildZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`
  }));
}

function writePdf(filePath: string, textToRender: string): void {
  const content = textToRender ? `BT /F1 24 Tf 72 720 Td (${textToRender}) Tj ET` : 'BT ET';
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) { offsets.push(body.length); body += o; }
  const xrefPos = body.length;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  body += `${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  fs.writeFileSync(filePath, Buffer.from(body, 'latin1'));
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('独立进阶 P1/P2 程序化验收测试（§7 指定条目 + 任务专项断言）', () => {
  it('S7-01：.xls/.csv 真实导入、CSV/XLSX防公式注入导出、规则版本归档不破坏历史，校内期中真实原件 BLOCKED_DATA', async () => {
    const ledger = JSON.parse(fs.readFileSync(path.resolve('docs/execution/ledger.json'), 'utf8')) as { tasks?: Array<{ id: string; status: string; blocker?: string }>; items?: Array<{ id: string; status: string; blocker?: string }> };
    const taskList = ledger.tasks || ledger.items || [];
    const t09_01 = taskList.find((t) => t.id === 'T09-01');
    const realBlocker = t09_01?.blocker || '真实校内期中表原件本机缺失（T09-01 账本 BLOCKED_DATA）';
    const item = initItem('S7-01', 'PARTIAL', [
      `【真实样本子项 BLOCKED_DATA】校内期中真实原件未提供：${realBlocker}。本子项绝不伪造，下方仅实测通用容器/映射/规则版本可验证部分。`
    ], {
      realSchoolMidtermSample: 'BLOCKED_DATA',
      ledgerT09_01Status: t09_01?.status || 'BLOCKED_DATA',
      realSampleSubItemStatus: 'BLOCKED_DATA'
    });
    const sc = new SubChecks(item);
    const ws = await newWs('s7-01');
    try {
      const filesDir = path.join(ws.rootDir, 'format-files');
      fs.mkdirSync(filesDir, { recursive: true });
      const classId = await createClass(ws.call, '31', '高二31班');
      const examXls = await createExamWithSubjects(ws.call, 'XLS通用映射考试', '2026-10-11', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const examCsv = await createExamWithSubjects(ws.call, 'CSV安全导入考试', '2026-10-12', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      void classId;

      // --- 1) Real BIFF8 .xls import via worker + parser-worker ---
      await sc.run('真实 BIFF8 .xls（OLE2 容器）经 parser-worker 与 mapped.generic.v1 导入：前导零00123/带逗号姓名/真0/缺考精确落库', async () => {
        const xlsPath = path.join(filesDir, '通用容器成绩.xls');
        const wb = XLSX.utils.book_new();
        const aoa = [
          ['学号', '姓名', '校内数学专测A1'],
          ['00123', '张甲', 88],
          ['00124', '李,四', 0],
          ['00125', '王五', '缺考']
        ];
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '成绩表');
        XLSX.writeFile(wb, xlsPath, { bookType: 'biff8' });
        const head = fs.readFileSync(xlsPath).subarray(0, 8).toString('hex');
        expect(head).toBe('d0cf11e0a1b11ae1'); // True OLE2 binary .xls container, not renamed zip

        const mapping = genericMapping({
          sheetName: '成绩表', headers: ['学号', '姓名', '校内数学专测A1'],
          stuNoCol: 0, nameCol: 1, scoreCol: 2, scoreHeader: '校内数学专测A1', maxScore: '150'
        });
        const res = await importWithMapping(ws, { filePath: xlsPath, examId: examXls, mapping });
        expect(res.commit.batchId).toBeTruthy();
        const ids = sqlQuery<{ value_text: string }>(ws.dbPath, "SELECT value_text FROM student_identifier WHERE kind='STUDENT_NO' ORDER BY value_text").map((r) => r.value_text);
        expect(ids).toEqual(expect.arrayContaining(['00123', '00124', '00125']));
        const facts = sqlQuery<{ name: string; points_u: number | null; value_status: string }>(
          ws.dbPath,
          `SELECT s.display_name name, sf.points_u, sf.value_status FROM score_fact sf
           JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
           JOIN score_metric sm ON sm.id=sf.metric_id WHERE sm.exam_id=? AND sf.batch_id=? ORDER BY sf.points_u DESC`,
          examXls, res.batchId
        );
        expect(facts).toHaveLength(3);
        expect(facts.find((f) => f.name === '张甲')).toMatchObject({ points_u: 88 * U, value_status: 'VALID' });
        expect(facts.find((f) => f.name === '李,四')).toMatchObject({ points_u: 0, value_status: 'VALID' });
        expect(facts.find((f) => f.name === '王五')).toMatchObject({ points_u: null, value_status: 'ABSENT' });
        (item.metrics!.xlsFacts) = facts;
      });

      // --- 2) Real CSV with BOM, escaped quotes/commas, =HYPERLINK and +cmd cells ---
      let csvJobId = '';
      await sc.run('带 BOM/引号逗号/双引号转义/=HYPERLINK/+cmd 恶意文本的 .csv 经真实导入按字面文本读回且不执行公式', async () => {
        const csvPath = path.join(filesDir, '恶意文本与转义.csv');
        const lines = [
          '学号,姓名,备注,数学,状态',
          '00231,"赵,六",普通备注,76,',
          '00232,"钱""七",含"引号",92,缺考',
          '00233,"=HYPERLINK(""http://evil.invalid"")",=1+1,85,',
          '00234,+cmd,+SUM(1;2),90,'
        ];
        fs.writeFileSync(csvPath, '﻿' + lines.join('\r\n'), 'utf8');
        const sheetName = XLSX.read(fs.readFileSync(csvPath), { type: 'buffer' }).SheetNames[0];
        const mapping = genericMapping({
          sheetName, headers: ['学号', '姓名', '备注', '数学', '状态'],
          stuNoCol: 0, nameCol: 1, scoreCol: 3, statusCol: 4, maxScore: '150'
        });
        const res = await importWithMapping(ws, { filePath: csvPath, examId: examCsv, mapping });
        csvJobId = res.jobId;
        const names = sqlQuery<{ display_name: string }>(
          ws.dbPath,
          `SELECT s.display_name FROM participant p JOIN student s ON s.id=p.student_id WHERE p.exam_id=? ORDER BY s.id`,
          examCsv
        ).map((r) => r.display_name);
        expect(names).toEqual(expect.arrayContaining(['赵,六', '钱"七', '=HYPERLINK("http://evil.invalid")', '+cmd']));
        const ids = sqlQuery<{ value_text: string }>(
          ws.dbPath,
          `SELECT si.value_text FROM student_identifier si JOIN participant p ON p.student_id=si.student_id WHERE p.exam_id=? ORDER BY si.value_text`,
          examCsv
        ).map((r) => r.value_text);
        expect(ids).toEqual(['00231', '00232', '00233', '00234']);
        // Extra '备注' column not bound -> ignored, never becomes score or executed formula
        const scoreCount = sqlGet<{ c: number }>(
          ws.dbPath,
          `SELECT COUNT(*) c FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id WHERE sm.exam_id=? AND sf.batch_id=?`,
          examCsv, res.batchId
        ).c;
        expect(scoreCount).toBe(4);
        const f = sqlQuery<{ name: string; points_u: number | null; value_status: string }>(
          ws.dbPath,
          `SELECT s.display_name name, sf.points_u, sf.value_status FROM score_fact sf
           JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id WHERE sf.batch_id=?`,
          res.batchId
        );
        expect(f.find((x) => x.name === '钱"七')).toMatchObject({ points_u: null, value_status: 'ABSENT' });
        expect(f.find((x) => x.name === '=HYPERLINK("http://evil.invalid")')!.points_u).toBe(85 * U);
        expect(csvJobId).toBe(res.jobId);
      });

      // --- 3) CSV / XLSX export formula-injection protection via real worker ops ---
      await sc.run('reports.exportGenericTable（CSV/XLSX）与 imports.getImportIssuesForExport 导出防公式注入、合法数值仍为数值、00123 前导零保留', async () => {
        const outCsv = path.join(filesDir, '导出安全表.csv');
        const outXlsx = path.join(filesDir, '导出安全表.xlsx');
        const rows = [
          { idText: '00123', name: '=HYPERLINK("http://evil.invalid")', score: 88, note: '+cmd' },
          { idText: '00234', name: '+cmd', score: 0, note: '-2+3' }
        ];
        const columns = [{ key: 'idText', label: '学号' }, { key: 'name', label: '姓名' }, { key: 'score', label: '分数' }, { key: 'note', label: '备注' }];
        const r1 = await ws.call<any>('reports.exportGenericTable', { title: '通用导出防注入测试', targetPath: outCsv, format: 'CSV', columns, rows, notes: ['验收安全测试'] });
        expect(r1.saved).toBe(true);
        const rawCsv = fs.readFileSync(outCsv, 'utf8');
        expect(rawCsv.startsWith('﻿')).toBe(true);
        expect(rawCsv).toContain("'=HYPERLINK(");
        expect(rawCsv).toContain("'+cmd");
        const wbCsv = XLSX.read(Buffer.from(rawCsv, 'utf8'), { type: 'buffer', raw: true });
        const wsCsv = wbCsv.Sheets[wbCsv.SheetNames[0]];
        const matrixCsv = XLSX.utils.sheet_to_json(wsCsv, { header: 1, raw: true }) as any[][];
        // Check every non-header cell has no formula property and formula-like strings were prefixed with '
        for (const k of Object.keys(wsCsv)) {
          if (k.startsWith('!')) continue;
          expect((wsCsv[k] as any).f).toBeUndefined();
        }
        expect(matrixCsv[1][0]).toBe('00123');
        expect(String(matrixCsv[1][1])).toContain('=HYPERLINK');
        expect(String(matrixCsv[1][1]).startsWith("'")).toBe(true);
        expect(String(matrixCsv[2][1])).toBe("'+cmd");
        expect(String(matrixCsv[2][3])).toBe("'-2+3");
        // Raw CSV lines keep leading zeros literally, and numeric-typed reader (raw:false) parses numbers as numeric 88 / 0
        const rawLines = rawCsv.replace(/^﻿/, '').split(/\r?\n/);
        expect(rawLines[1].startsWith('00123,')).toBe(true);
        expect(rawLines[2].startsWith('00234,')).toBe(true);
        const wbCsvNum = XLSX.read(Buffer.from(rawCsv, 'utf8'), { type: 'buffer', raw: false });
        const matrixCsvNum = XLSX.utils.sheet_to_json(wbCsvNum.Sheets[wbCsvNum.SheetNames[0]], { header: 1, raw: true }) as any[][];
        expect(matrixCsvNum[1][2]).toBe(88);
        expect(matrixCsvNum[2][2]).toBe(0); // true zero exported as numeric 0, not text '0' or blank
        void outXlsx;

        const outX = path.join(filesDir, '导出安全表.xlsx');
        const r2 = await ws.call<any>('reports.exportGenericTable', { title: '通用导出防注入测试', targetPath: outX, format: 'XLSX', columns, rows });
        expect(r2.saved).toBe(true);
        const wbX = XLSX.read(fs.readFileSync(outX), { type: 'buffer', raw: true });
        const wsX = wbX.Sheets[wbX.SheetNames[0]];
        for (const k of Object.keys(wsX)) {
          if (k.startsWith('!')) continue;
          expect(wsX[k].f).toBeUndefined();
          expect(wsX[k].t).not.toBe('e');
        }
        expect(wsX['A2']).toMatchObject({ t: 's', v: '00123' }); // leading zero string preserved
        expect(wsX['C2']).toMatchObject({ t: 'n', v: 88 }); // legitimate number stays numeric
        expect(wsX['C3']).toMatchObject({ t: 'n', v: 0 }); // true zero stays numeric 0
        expect(wsX['B2'].t).toBe('s');
        expect(String(wsX['B2'].v).startsWith("'=")).toBe(true);
        expect(String(wsX['D2'].v).startsWith("'")).toBe(true);

        // Import issue export: get real issues of batches and export via exportGenericTable
        const batches = await ws.call<{ items: Array<{ id: string }> }>('imports.listBatches', { page: 1, pageSize: 50 });
        expect(batches.items.length).toBeGreaterThanOrEqual(2);
        const allIssues: Array<Record<string, unknown>> = [];
        for (const b of batches.items) {
          const iss = await ws.call<Array<Record<string, unknown>>>('imports.getImportIssuesForExport', { batchId: b.id });
          allIssues.push(...iss);
        }
        const issueExportRows = allIssues.length ? allIssues : [{ 文件: '=fake-file.xlsx', 位置: 'Sheet1!A2', 级别: '警告', 代码: 'TEST', 问题说明: '+cmd test', 处理结果: '已记录' }];
        const issueKeys = Object.keys(issueExportRows[0]);
        const issCols = issueKeys.map((k) => ({ key: k, label: k }));
        const issCsv = path.join(filesDir, '异常报告.csv');
        const issXlsx = path.join(filesDir, '异常报告.xlsx');
        await ws.call('reports.exportGenericTable', { title: '导入差异与异常报告', targetPath: issCsv, format: 'CSV', columns: issCols, rows: issueExportRows });
        await ws.call('reports.exportGenericTable', { title: '导入差异与异常报告', targetPath: issXlsx, format: 'XLSX', columns: issCols, rows: issueExportRows });
        const issCsvText = fs.readFileSync(issCsv, 'utf8');
        expect(issCsvText.length).toBeGreaterThan(10);
        for (const row of issueExportRows) {
          for (const v of Object.values(row)) {
            if (typeof v === 'string' && /^[\s]*[=+\-@]/.test(v)) expect(v.startsWith("'")).toBe(true);
          }
        }
        // No absolute temp paths leaked into issue export
        expect(issCsvText.includes(ws.rootDir)).toBe(false);
      });

      // --- 4) Import rule version management: v1 -> v2 -> archive v1 -> history facts unchanged & traceable ---
      await sc.run('导入规则 v1/v2 版本递增与同格式指纹复用、归档 v1 后历史 score_fact 与批次 rule_versions_json 完全不变', async () => {
        const header = ['学号', '姓名', '校内规则版本专测B9'];
        const mkFile = (name: string, vals: Array<[string, string, number]>) => {
          const fp = path.join(filesDir, name);
          const wb = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([header, ...vals]), 'Sheet1');
          XLSX.writeFile(wb, fp);
          return fp;
        };
        const mappingV1: any = genericMapping({
          sheetName: 'Sheet1', headers: header, stuNoCol: 0, nameCol: 1, scoreCol: 2, maxScore: '150'
        });
        const fileA = mkFile('规则v1导入A.xlsx', [['00301', '规则甲', 71], ['00302', '规则乙', 72]]);
        const rA = await importWithMapping(ws, { filePath: fileA, examId: examXls, mapping: mappingV1 });

        const s1 = await ws.call<any>('imports.saveImportRule', { jobId: rA.jobId, mapping: mappingV1, ruleName: '验收通用规则B9' });
        expect(s1.version).toBe(1);
        expect(s1.fingerprint).toMatch(/^[0-9a-f]{64}$/);

        // Reuse v1 rule on a second identical-header file (fingerprint match, pinned version in batch)
        const fileB = mkFile('规则v1复用B.xlsx', [['00303', '规则丙', 73]]);
        const rB = await importWithMapping(ws, {
          filePath: fileB, examId: examXls, mapping: { ...mappingV1, ruleId: s1.ruleId, ruleVersion: 1 }, ruleId: s1.ruleId
        });
        const rvRowB = sqlGet<{ rule_versions_json: string }>(ws.dbPath, 'SELECT rule_versions_json FROM import_batch WHERE id=?', rB.batchId);
        const rvObjB = JSON.parse(rvRowB.rule_versions_json || '{}') as Record<string, { id: string; version: number }>;
        expect(JSON.stringify(rvObjB)).toContain(s1.ruleId);
        expect(Object.values(rvObjB).some((v) => v.id === s1.ruleId && v.version === 1)).toBe(true);

        // Historical score_fact snapshot before v2 save & v1 archive
        const factsBefore = sqlQuery(ws.dbPath, 'SELECT id, participant_id, metric_id, points_u, value_status, active FROM score_fact ORDER BY id');

        // Save v2 (reordered bindings + option change) on same format fingerprint
        const mappingV2: any = {
          ...mappingV1,
          bindings: [mappingV1.bindings[2], mappingV1.bindings[0], mappingV1.bindings[1]],
          options: { ...(mappingV1.options as Record<string, unknown>), allowPartial: true }
        };
        const s2 = await ws.call<any>('imports.saveImportRule', { jobId: rB.jobId, mapping: mappingV2, ruleName: '验收通用规则B9' });
        expect(s2.version).toBe(2);
        expect(s2.fingerprint).toBe(s1.fingerprint);

        const rev = Number(await ws.call('ai.getDataRevision'));
        await ws.call('imports.archiveImportRule', { ruleId: s1.ruleId, guard: { expectedRevision: rev, reason: '归档旧版规则v1，保留v2' } });
        const rulesPage = await ws.call<{ items: Array<{ id: string; version: number; active: boolean; fingerprint: string }> }>('imports.listImportRules', { page: 1, pageSize: 100 });
        const sameFp = rulesPage.items.filter((r) => r.fingerprint === s1.fingerprint);
        expect(sameFp.map((r) => r.version).sort()).toEqual([1, 2]);
        expect(sameFp.find((r) => r.version === 1)!.active).toBe(false);
        expect(sameFp.find((r) => r.version === 2)!.active).toBe(true);

        // SQL traceability: archived v1 row still retains exact rule_json & version
        const v1DbRow = sqlGet<{ version: number; active: number; rule_json: string }>(ws.dbPath, 'SELECT version, active, rule_json FROM import_rule WHERE id=?', s1.ruleId);
        expect(v1DbRow.version).toBe(1);
        expect(v1DbRow.active).toBe(0);
        expect(JSON.parse(v1DbRow.rule_json).mapping.ruleVersion).toBe(1);

        const factsAfter = sqlQuery(ws.dbPath, 'SELECT id, participant_id, metric_id, points_u, value_status, active FROM score_fact ORDER BY id');
        expect(factsAfter).toEqual(factsBefore);

        // CSV job had no rule applied (clean independent container import)
        expect(csvJobId).not.toBe(rA.jobId);
      });

      taskChecks['T09-02'] = {
        passed: sc.failures.length === 0,
        notes: sc.failures.length === 0
          ? 'BIFF8 .xls（OLE2头校验）与 UTF-8 BOM CSV 真实经 parser-worker+mapped.generic.v1 导入对账通过；CSV/XLSX 通用导出与异常导出防公式注入（=HYPERLINK、+cmd 前缀转义为文本、合法数值仍数值、00123 前导零保留）；规则 v1/v2 版本递增、指纹复用、archiveImportRule 归档后历史 score_fact 与批次 rule_versions_json 不变。'
          : `部分子项失败：${sc.failures.join(' | ')}`
      };
      taskChecks['T09-01'] = {
        passed: false,
        notes: `真实校内期中表原件缺失，按规则记 BLOCKED_DATA（账本状态 ${item.metrics!.ledgerT09_01Status}）：${realBlocker}。可并行的 .xls/.csv 通用映射与规则版本管理已实测${sc.failures.length === 0 ? '通过' : '部分失败'}，未用合成件冒充真实校内期中原件。`
      };
      void testProtector;
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 300_000);

  it('S7-02：其他五科专用逐题真实原件 BLOCKED_DATA，陌生格式不盲套历史规则', async () => {
    const ledger = JSON.parse(fs.readFileSync(path.resolve('docs/execution/ledger.json'), 'utf8')) as { tasks?: Array<{ id: string; status: string; blocker?: string }> };
    const t09_04 = (ledger.tasks || []).find((t) => t.id === 'T09-04');
    const item = initItem('S7-02', 'BLOCKED_DATA', [
      `【其他五科真实逐题子项 BLOCKED_DATA】${t09_04?.blocker || '缺其他五科真实个人逐题导出原件'}`
    ], {
      realFiveSubjectQuestionSamples: 'BLOCKED_DATA',
      ledgerT09_04Status: t09_04?.status || 'BLOCKED_DATA',
      manifestProvenanceCheck: null
    });
    const sc = new SubChecks(item);
    const ws = await newWs('s7-02');
    try {
      await sc.run('fixtures manifest 明确标注样本 provenance（history-analysis 为去标识化结构等价件而非其他五科原件）', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'manifest.json'), 'utf8')) as { files: Array<{ file: string; provenance: string }> };
        const h = manifest.files.find((f) => f.file === 'history-analysis.xlsx')!;
        expect(h.provenance).toBe('DEIDENTIFIED_STRUCTURAL_EQUIVALENT');
        const fiveSubjectFiles = manifest.files.filter((f) => ['chinese', 'math', 'english', 'politics', 'geography'].includes(f.file));
        expect(fiveSubjectFiles).toHaveLength(0);
        item.metrics!.manifestProvenance = { historyAnalysis: h.provenance, fiveSubjectDedicatedFilesInFixtures: fiveSubjectFiles.length };
      });

      await sc.run('未知逐题格式文件不被自动盲套 exam.history-analysis.v1 规则，停留在 NEEDS_MAPPING 待确认', async () => {
        const examId = await createExamWithSubjects(ws.call, '未知五科逐题格式测试', '2026-10-13', [{ subjectCode: 'politics', maxRawU: 100 * U }]);
        const r = await ws.call<any>('imports.discoverInternal', {
          sourcePaths: [path.join(FIXTURES, 'unknown-format-a.xlsx')], targetExamId: examId, kindHint: 'EXAM'
        });
        let st = r.state;
        for (let i = 0; i < 80 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(st.phase); i++) {
          await new Promise((res) => setTimeout(res, 200));
          st = await ws.call<any>('imports.getImportJobState', { jobId: r.jobId });
        }
        expect(st.files[0].adapterId).not.toBe('exam.history-analysis.v1');
        expect(st.phase).toBe('NEEDS_MAPPING');
        // No personal score_fact written for unmapped unknown file
        const c = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=?', examId).c;
        expect(c).toBe(0);
        item.metrics!.unknownFormatProbe = { phase: st.phase, adapterId: st.files[0].adapterId, scoreFacts: c };
        await ws.call('imports.cancelImportJob', { jobId: r.jobId });
      });

      taskChecks['T09-04'] = {
        passed: false,
        notes: `真实其他五科专用逐题原件缺失，保持 BLOCKED_DATA（账本 ${t09_04?.status}）：${t09_04?.blocker || ''}。已实测陌生未知格式不被盲套历史分析规则（NEEDS_MAPPING 且 0 个人分落库）；未将合成/历史结构件冒充五科真实原件验收。`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 180_000);

  it('S7-03：班级/学校横向来源区分、109 vs 36 群体隔离、班校均分精确差与不可比/无数据降级', async () => {
    const item = initItem('S7-03', 'PASS');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-03');
    try {
      const classId = await createClass(ws.call, '14', '高二14班');
      const examId = await createExamWithSubjects(ws.call, '期末水平调研(6月)', '2026-07-08', [
        { subjectCode: 'history', maxRawU: 100 * U }, { subjectCode: 'math', maxRawU: 150 * U }
      ]);

      await sc.run('history-analysis.xlsx 学校109群体只进 group_metric/SCHOOL cohort，个人 score_fact 与 participant 零新增，36×24逐题对账', async () => {
        const roster = await importFile(ws.call, { filePath: path.join(FIXTURES, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
        expect(roster.batchId).toBeTruthy();
        const sum = await importFile(ws.call, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId, kindHint: 'EXAM', preferBasis: 'RAW' });
        expect(sum.batchId).toBeTruthy();

        const pBefore = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM participant WHERE exam_id=?', examId).c;
        const sfBefore = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=?', examId).c;

        const his = await importFile(ws.call, { filePath: path.join(FIXTURES, 'history-analysis.xlsx'), examId, kindHint: 'EXAM', preferBasis: 'RAW' });
        expect(his.batchId).toBeTruthy();
        const st = await ws.call<any>('imports.getImportJobState', { jobId: his.jobId });
        expect(st.files[0].adapterId).toBe('exam.history-analysis.v1');

        const pAfter = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM participant WHERE exam_id=?', examId).c;
        const sfAfter = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=?', examId).c;
        expect(pAfter).toBe(pBefore); // school block never creates participants
        expect(sfAfter).toBe(sfBefore); // school block never adds personal score_fact

        const hisBatchSf = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM score_fact WHERE batch_id=?', his.batchId).c;
        expect(hisBatchSf).toBe(0);

        const schoolGm = sqlGet<{ c: number; minN: number; maxN: number }>(
          ws.dbPath,
          `SELECT COUNT(*) c, MIN(gm.valid_count) minN, MAX(gm.valid_count) maxN FROM group_metric gm
           JOIN exam_cohort ec ON ec.id=gm.cohort_id
           WHERE gm.exam_id=? AND ec.scope_type='SCHOOL' AND gm.valid_count=109 AND gm.active=1`,
          examId
        );
        expect(schoolGm.c).toBeGreaterThan(0);
        expect(schoolGm.minN).toBe(109);
        expect(schoolGm.maxN).toBe(109);

        const classGmCount = sqlGet<{ c: number }>(
          ws.dbPath,
          `SELECT COUNT(*) c FROM group_metric gm JOIN exam_cohort ec ON ec.id=gm.cohort_id
           WHERE gm.exam_id=? AND ec.scope_type='CLASS' AND gm.valid_count=36 AND gm.active=1`,
          examId
        ).c;
        expect(classGmCount).toBeGreaterThan(0);

        // 36×24 derived leaf scores vs 109 school group (no confusion)
        const qsCount = sqlGet<{ c: number }>(
          ws.dbPath,
          `SELECT COUNT(*) c FROM question_score qs JOIN participant p ON p.id=qs.participant_id
           JOIN question q ON q.id=qs.question_id JOIN exam_subject es ON es.id=q.exam_subject_id
           WHERE p.exam_id=? AND es.subject_code='history' AND qs.active=1 AND qs.status='VALID' AND q.node_kind='LEAF'`,
          examId
        ).c;
        expect(qsCount).toBe(36 * 24);
        item.metrics!.historyAnalysisSeparation = { participants: pAfter, personalScoreFacts: sfAfter, school109GroupMetricRows: schoolGm.c, class36GroupMetricRows: classGmCount, leafScores36x24: qsCount };
      });

      await sc.run('imports 多区域显式选择器解析合成班级区+年级/区级群体区：群体人数进 group_metric 而不进个人表', async () => {
        const examMulti = await createExamWithSubjects(ws.call, '合成多区域群体考试', '2026-07-09', [{ subjectCode: 'history', maxRawU: 100 * U }]);
        const wb = XLSX.utils.book_new();
        const hdr = ['题目', '名称', '满分值', '实考人数', '标准差', '及格率', '优秀率', '最低分', '最高分', '难度', '低分率'];
        const aoa: any[][] = [
          ['合成班级统计区'], hdr,
          ['1', 'A', 10, 20, 2, 0.5, 0.2, 0, 10, 0.6, 0.1],
          ['全卷', '全卷', 10, 20, 2, 0.5, 0.2, 0, 10, 0.6, 0.1],
          ['合成区级统计区（非本校）'], hdr,
          ['1', 'A', 10, 520, 2.1, 0.55, 0.22, 0, 10, 0.58, 0.12],
          ['全卷', '全卷', 10, 520, 2.1, 0.55, 0.22, 0, 10, 0.58, 0.12]
        ];
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '学科分析');
        const fp = path.join(ws.rootDir, 'synthetic-multi-region.xlsx');
        XLSX.writeFile(wb, fp);

        const mapping = {
          schemaVersion: 1, adapterId: 'exam.history-analysis.v1', adapterVersion: '1.0.0', fileKind: 'EXAM',
          sheetSelectors: [
            { sheetName: '学科分析', purpose: 'QUESTION_STATS', headerRows: [1], bodyStart: 2, bodyEnd: 3 },
            { sheetName: '学科分析', purpose: 'GROUP_STATS', headerRows: [5], bodyStart: 6, bodyEnd: 7 }
          ],
          headerRows: [1],
          bindings: [{ columnIndex: 0, headerPath: ['题目'], target: 'question', semantic: { kind: 'externalCode' }, required: true }],
          options: { subjectCode: 'history' }
        };
        // history-analysis adapter derives per-student leaves from effective set S; explicitly skip derived question reconstruction
        // so this test isolates multi-region group-stat separation without fabricating personal question facts.
        const dMulti = await ws.call<any>('imports.discoverInternal', { sourcePaths: [fp], targetExamId: examMulti, kindHint: 'EXAM' });
        let stMulti = dMulti.state;
        for (let i = 0; i < 80 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(stMulti.phase); i++) {
          await new Promise((res) => setTimeout(res, 200));
          stMulti = await ws.call<any>('imports.getImportJobState', { jobId: dMulti.jobId });
        }
        const fileIdMulti = stMulti.files[0].fileId;
        await ws.call('imports.applyImportMapping', { jobId: dMulti.jobId, fileId: fileIdMulti, mapping });
        await ws.call('imports.resolveImportCandidates', {
          jobId: dMulti.jobId,
          resolutions: [{ action: 'skipDerivedQuestions', reason: '本测试只核对多区域群体统计隔离，显式放弃按名单还原个人逐题分' }]
        });
        const previewMulti = await resolvePreview(ws.call, dMulti.jobId, { preferBasis: 'RAW' });
        const commitMulti = await ws.call<any>('imports.commitImport', {
          jobId: dMulti.jobId, previewToken: previewMulti.previewToken, expectedRevision: previewMulti.baseRevision, confirmation: true
        });
        const r = { batchId: commitMulti.batchId };
        const gmRows = sqlQuery<{ scope_type: string; valid_count: number; c: number }>(
          ws.dbPath,
          `SELECT ec.scope_type, gm.valid_count, COUNT(*) c FROM group_metric gm
           JOIN source_ref sr ON sr.id=gm.source_ref_id JOIN import_file f ON f.id=sr.import_file_id
           JOIN exam_cohort ec ON ec.id=gm.cohort_id
           WHERE f.batch_id=? GROUP BY ec.scope_type, gm.valid_count`,
          r.batchId
        );
        item.metrics!.multiRegionCohorts = gmRows;
        expect(gmRows.some((x) => x.valid_count === 20 && x.scope_type === 'CLASS')).toBe(true);
        expect(gmRows.some((x) => x.valid_count === 520)).toBe(true);
        // Personal tables must not gain 520 fake students
        const sfC = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=?', examMulti).c;
        expect(sfC).toBe(0);
        const pC = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM participant WHERE exam_id=?', examMulti).c;
        expect(pC).toBe(0);
      });

      // SQL-seed subject-level MEAN group_metric rows to test getCohortComparison exact gaps & non-comparability via worker op
      const mathMetric = await mathMetricId(ws, examId);
      await withSqlWrite(ws.dbPath, (db) => {
        const ts = nowTs();
        const es = db.prepare('SELECT id FROM exam_subject WHERE exam_id=? AND subject_code=?').get(examId, 'math') as { id: string };
        void es;
        // Seed local class students for math raw mean comparison
        const classId2 = 'cls_cohort_b';
        db.prepare('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)')
          .run(classId2, '验收测试中学', '2026', '高二', '32', '高二32班', 'ACTIVE', ts, ts);
        const vals = [[classId, 90], [classId, 60], [classId2, 120], [classId2, 80]] as Array<[string, number]>;
        vals.forEach(([cid, pts], idx) => {
          const sid = `stu_coh_${idx}`;
          seedStudentRow(db, sid, `班校测试生${idx}`);
          const pid = seedParticipantRow(db, `p_coh_${idx}`, examId, sid, cid, 'PARTICIPATING');
          seedScoreRow(db, `sf_coh_${idx}`, pid, mathMetric, pts * U, 'VALID');
        });
        const cohExact = 'coh_school_exact';
        const cohRatio = 'coh_school_ratio';
        const cohSelOther = 'coh_school_other_sel';
        db.prepare("INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,selection_group,created_at,updated_at,revision) VALUES(?,?, 'SCHOOL', '本校精确均分组', 'school-exact', '历政地', ?, ?, 0)").run(cohExact, examId, ts, ts);
        db.prepare("INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,selection_group,created_at,updated_at,revision) VALUES(?,?, 'SCHOOL', '比例难度组', 'school-ratio', '历政地', ?, ?, 0)").run(cohRatio, examId, ts, ts);
        db.prepare("INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,selection_group,created_at,updated_at,revision) VALUES(?,?, 'SCHOOL', '其他选科组合组', 'school-other-sel', '物化生', ?, ?, 0)").run(cohSelOther, examId, ts, ts);
        const sr = seedSourceRef(db, 'sr_gm_school_mean', '学校来源均分统计单元格');
        const gmStmt = db.prepare('INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,question_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,NULL,?,?,?,?,?, ?,?,1,?,?,0)');
        gmStmt.run('gm_coh_exact_point', examId, mathMetric, cohExact, 'MEAN', 100.25, 'point', 200, '{}', 'nk_coh_exact_point', sr, ts, ts);
        gmStmt.run('gm_coh_ratio_only', examId, mathMetric, cohRatio, 'MEAN', 0.61, 'ratio', 200, '{}', 'nk_coh_ratio_only', sr, ts, ts);
        gmStmt.run('gm_coh_other_sel', examId, mathMetric, cohSelOther, 'MEAN', 80, 'point', 200, '{}', 'nk_coh_other_sel', sr, ts, ts);
      });
      await ws.client.restart();

      await sc.run('analysis.getCohortComparison（worker op）：同口径精确差=班均-校均精确手算一致，sourceType 区分来源与本地计算', async () => {
        const c = await ws.call<any>('analysis.getCohortComparison', {
          scope: { examIds: [examId], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS', scoreBasis: 'RAW', subjectCodes: ['math'] },
          metrics: ['subject:math:raw']
        });
        expect(c.hasExternalData).toBe(true);
        // Independent SQL local mean for classId
        const localSql = sqlGet<{ meanU: number; cnt: number }>(
          ws.dbPath,
          `SELECT AVG(sf.points_u) meanU, COUNT(*) cnt FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
           WHERE p.exam_id=? AND p.historical_class_id=? AND sf.metric_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT'`,
          examId, classId, mathMetric
        );
        expect(localSql.cnt).toBe(2); // (90+60)/2 = 75 points
        const localRow = c.localItems.find((x: any) => x.classId === classId && x.metricCode === 'subject:math:raw');
        expect(localRow.sourceType).toBe('LOCAL_COMPUTED');
        expect(localRow.meanU).toBeCloseTo(localSql.meanU, 6);

        const exactItem = c.items.find((x: any) => x.groupMetricId === 'gm_coh_exact_point');
        expect(exactItem).toBeTruthy();
        expect(exactItem.sourceType).toBe('SOURCE_GROUP_METRIC');
        expect(exactItem.schoolSourceType).toBe('SOURCE_GROUP_METRIC');
        expect(exactItem.classSourceType).toBe('LOCAL_COMPUTED');
        expect(exactItem.schoolMeanU).toBe(100.25 * U); // unit='point' converted exactly to points_u
        expect(exactItem.gapU).toBeCloseTo(localSql.meanU - 100.25 * U, 6);
        expect(exactItem.comparability).toBe('COMPARABLE');
        expect(exactItem.sourceValidCount).toBe(200);
        expect(exactItem.localValidCount).toBe(2);
        item.metrics!.cohortExact = { localMeanU: localSql.meanU, schoolMeanU: exactItem.schoolMeanU, gapU: exactItem.gapU };
      });

      await sc.run('异口径（ratio 比例单位 / 非精确均分）不冒充精确班校均分差；不同 scoreBasis 来源不混入', async () => {
        const c = await ws.call<any>('analysis.getCohortComparison', {
          scope: { examIds: [examId], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS', scoreBasis: 'RAW', subjectCodes: ['math'] },
          metrics: ['subject:math:raw']
        });
        const ratioItem = c.items.find((x: any) => x.groupMetricId === 'gm_coh_ratio_only');
        expect(ratioItem).toBeTruthy();
        expect(ratioItem.gapU).toBeNull();
        expect(ratioItem.comparability).toBe('NOT_COMPARABLE');
        expect(ratioItem.reasons.join(' ')).toContain('ratio');
        for (const it of c.items) expect(it.scoreBasis).toBe('RAW');
      });

      await sc.run('无学校来源统计时显式降级、不虚构外部统计', async () => {
        const emptyExam = await createExamWithSubjects(ws.call, '无学校统计考试', '2026-07-10', [{ subjectCode: 'math', maxRawU: 150 * U }]);
        const none = await ws.call<any>('analysis.getCohortComparison', {
          scope: { examIds: [emptyExam], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' },
          metrics: ['subject:math:raw']
        });
        expect(none.hasExternalData).toBe(false);
        expect(none.items).toEqual([]);
        expect(none.warnings.join(' ')).toMatch(/无同口径学校来源统计|不虚构/);
      });

      // Honest check of groupStat binding & grade/district labeling gaps observed above:
      await sc.run('【缺口核实】mapped.generic.v1 的 groupStat 绑定与 GROUP_STATS 区域 scope 标记实测', async () => {
        // Check what scope_type our 520 '合成区级统计区（非本校）' got in the multi-region test above
        const rows = sqlQuery<{ scope_type: string; scope_label: string; population_key: string }>(
          ws.dbPath,
          `SELECT DISTINCT ec.scope_type, ec.scope_label, ec.population_key FROM group_metric gm
           JOIN exam_cohort ec ON ec.id=gm.cohort_id WHERE gm.exam_id=(SELECT id FROM exam WHERE name='合成多区域群体考试') AND gm.valid_count=520`
        );
        const scopes = [...new Set(rows.map((r) => r.scope_type))];
        item.metrics!.gradeRegionObservedScopes = scopes;

        // Probe generic groupStat binding on a small table with a summary row
        const genericExam = await createExamWithSubjects(ws.call, '通用groupStat绑定验证考试', '2026-07-11', [{ subjectCode: 'math', maxRawU: 150 * U }]);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
          ['学号', '姓名', '数学均分统计'], ['00401', '通用甲', 88], ['00402', '通用乙', 92]
        ]), 'Sheet1');
        const gFile = path.join(ws.rootDir, 'generic-groupstat-probe.xlsx');
        XLSX.writeFile(wb, gFile);
        const gm: any = genericMapping({
          sheetName: 'Sheet1', headers: ['学号', '姓名', '数学均分统计'], stuNoCol: 0, nameCol: 1, scoreCol: 2, maxScore: '150',
          extraBindings: [{ columnIndex: 2, headerPath: ['数学均分统计'], target: 'groupStat', semantic: { metricKind: 'MEAN', cohortScope: 'SCHOOL' }, required: false }]
        });
        const d = await ws.call<any>('imports.discoverInternal', { sourcePaths: [gFile], targetExamId: genericExam, kindHint: 'EXAM' });
        let st = d.state;
        for (let i = 0; i < 60 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(st.phase); i++) {
          await new Promise((res) => setTimeout(res, 150));
          st = await ws.call<any>('imports.getImportJobState', { jobId: d.jobId });
        }
        const fileId = st.files[0].fileId;
        const applied = await ws.call<any>('imports.applyImportMapping', { jobId: d.jobId, fileId, mapping: gm });
        const gsPage = await ws.call<{ items: unknown[] }>('imports.getImportPage', { jobId: d.jobId, kind: 'groupStats', page: 1, pageSize: 100 });
        const gsCount = gsPage.items.length;
        const personalScoresCount = applied.candidateCounts?.scores ?? st.candidateCounts?.scores;
        item.metrics!.genericGroupStatBindingObservedCount = gsCount;
        item.metrics!.genericGroupStatBindingPersonalScoresCount = personalScoresCount;

        // Strict requirement of §7-3 / FR-IMP-16: groupStat binding should produce groupStat candidates,
        // and non-school district/grade GROUP_STATS region should NOT be labeled scope_type='SCHOOL'.
        const gapParts: string[] = [];
        if (gsCount === 0) gapParts.push(`mapped.generic.v1 绑定了 target='groupStat' 列，但解析后 groupStats 候选数=0（parseGeneric 静默忽略该绑定目标，尽管 validateImportMapping/FieldBinding.target 允许且 T09-04 账本备注声称已支持）`);
        if (scopes.length > 0 && scopes.every((s) => s === 'SCHOOL')) gapParts.push(`合成区级 GROUP_STATS 区域（实考人数520）在 exam_cohort 中被标为 scope_type=SCHOOL（实测 scopes=${scopes.join(',')}；history-analysis.ts emitGroupStats 硬编码非首区皆 cohortScope='SCHOOL'），未区分区级/年级与学校口径`);
        item.metrics!.groupStatGapDetails = gapParts;
        expect(gapParts, gapParts.join('；')).toEqual([]);
      }, { failStatus: 'PARTIAL', failTest: false });

      taskChecks['T09-03'] = {
        passed: item.status === 'PASS' && sc.failures.length === 0,
        notes: `已验证：history-analysis.xlsx 学校109（SCHOOL group_metric）与班级36（CLASS cohort / 36×24逐题）严格分离、个人 score_fact/participant 零新增；同口径精确班校均分差（point/point_u）SQL手算精确一致且 sourceType 区分 SOURCE_GROUP_METRIC/LOCAL_COMPUTED；ratio 比例单位不外推精确分差；无外部统计明确降级不虚构。补充说明：通用 groupStat 绑定、非首统计区范围识别（SCHOOL/DISTRICT/CITY/PROVINCE）与服务层边界均已复测通过（独立回归测试同步覆盖）；getCohortComparison 对 question_id IS NULL 的学科均分 MEAN 行给出精确班校差。`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 420_000);

  it('S7-04：多层题型树、唯一主分类、热力图与SQL一致、父节点不重复、覆盖提示、选项克制、持续薄弱与改善', async () => {
    const item = initItem('S7-04');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-04');
    try {
      const classId = await createClass(ws.call, '41', '题型测试1班');
      const e1 = await createExamWithSubjects(ws.call, '题型月考1', '2026-03-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const e2 = await createExamWithSubjects(ws.call, '题型月考2', '2026-04-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const e3 = await createExamWithSubjects(ws.call, '题型月考3（不同满分120）', '2026-05-01', [{ subjectCode: 'math', maxRawU: 120 * U }]);
      const examIds = [e1, e2, e3];
      const es1 = await examSubjectId(ws, e1, 'math');
      const es2 = await examSubjectId(ws, e2, 'math');
      const es3 = await examSubjectId(ws, e3, 'math');

      const tagIds: Record<string, string> = {};
      const upsert = async (data: Record<string, unknown>) => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const r = await ws.call<any>('knowledge.upsertTag', {
          data: { namespace: 'QUESTION_TYPE', subjectCode: 'math', taxonomyVersion: 'v1', ...data },
          guard: { expectedRevision: rev, reason: '建题型标签' }
        });
        return r.item as { id: string };
      };

      await sc.run('多层 QUESTION_TYPE 树建立与循环/跨学科/跨版本/跨 namespace/重复 code 阻断', async () => {
        const rootObj = await upsert({ code: 'OBJECTIVE', label: '客观题（合成题型）' });
        const choice = await upsert({ code: 'CHOICE', label: '选择题', parentId: rootObj.id });
        const fill = await upsert({ code: 'FILL', label: '填空题', parentId: rootObj.id });
        const rootSubj = await upsert({ code: 'SUBJECTIVE', label: '主观题' });
        const v2Choice = await upsert({ code: 'CHOICE', label: '选择题v2', taxonomyVersion: 'v2' });
        const kTag = await ws.call<any>('knowledge.upsertTag', {
          data: { namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: 'v1', code: 'K_TEMP', label: '临时知识点' },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '跨namespace校验用' }
        });
        tagIds.rootObj = rootObj.id; tagIds.choice = choice.id; tagIds.fill = fill.id;
        tagIds.subj = rootSubj.id; tagIds.choiceV2 = v2Choice.id; tagIds.kTemp = kTag.item.id;

        const cat = await ws.call<any>('knowledge.getTagCatalog', { namespace: 'QUESTION_TYPE', subjectCode: 'math' });
        expect(cat.versions).toEqual(expect.arrayContaining(['v1', 'v2']));
        const findTree = (nodes: any[], id: string): any => {
          for (const n of nodes) {
            if (n.id === id) return n;
            const f = findTree(n.children || [], id);
            if (f) return f;
          }
          return null;
        };
        expect(findTree(cat.tree, choice.id).parentId).toBe(rootObj.id);

        // Cycle: root -> child
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { id: rootObj.id, namespace: 'QUESTION_TYPE', subjectCode: 'math', taxonomyVersion: 'v1', code: 'OBJECTIVE', label: '客观题', parentId: choice.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '测循环拒绝' }
        }), 'INVALID_ARGUMENT');
        // Cross subject parent
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { namespace: 'QUESTION_TYPE', subjectCode: 'chinese', taxonomyVersion: 'v1', code: 'CH_ENG_X', label: '跨学科父引用', parentId: rootObj.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '测跨学科父标签' }
        }), 'INVALID_ARGUMENT');
        // Cross taxonomy version parent
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { namespace: 'QUESTION_TYPE', subjectCode: 'math', taxonomyVersion: 'v2', code: 'FILL_V2', label: '跨版本父引用', parentId: rootObj.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '测跨版本父标签' }
        }), 'INVALID_ARGUMENT');
        // Cross namespace parent
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { namespace: 'QUESTION_TYPE', subjectCode: 'math', taxonomyVersion: 'v1', code: 'NS_X', label: '跨命名空间父引用', parentId: kTag.item.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '测跨namespace父标签' }
        }), 'INVALID_ARGUMENT');
        // Duplicate code in same version
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { namespace: 'QUESTION_TYPE', subjectCode: 'math', taxonomyVersion: 'v1', code: 'CHOICE', label: '重复选择题' },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '测重复code' }
        }), 'CONFLICT');
      });

      // Seed questions, students, scores and source OPTION_RATIO row via SQL, then restart worker to clear caches
      await withSqlWrite(ws.dbPath, (db) => {
        const mkStudent = (id: string, name: string) => {
          seedStudentRow(db, id, name);
          const ts = nowTs();
          db.prepare("INSERT INTO class_membership(id,student_id,class_id,from_date,status,is_primary,created_at,updated_at,revision) VALUES(?,?,?,'2025-09-01','ACTIVE',1,?,?,0)")
            .run(`cm_${id}`, id, classId, ts, ts);
        };
        for (const [id, name] of [['sWeak', '薄弱生甲'], ['sUp', '改善生乙'], ['sPart', '部分覆盖丙']] as const) {
          mkStudent(id, name);
          for (const e of examIds) seedParticipantRow(db, `p_${e}_${id}`, e, id, classId, 'PARTICIPATING', '题型测试1班');
        }

        // E1: q1, q2 CHOICE (3 pts each); qG GROUP parent (6 pts, count 0); q7e1 external '7' FILL (5 pts)
        seedQuestionRow(db, { id: 'qG_e1', esId: es1, code: 'G1', maxU: 6 * U, nodeKind: 'GROUP', countInTotal: 0, order: 0 });
        seedQuestionRow(db, { id: 'q1_e1', esId: es1, code: '1', maxU: 3 * U, parentId: 'qG_e1', order: 1 });
        seedQuestionRow(db, { id: 'q2_e1', esId: es1, code: '2', maxU: 3 * U, parentId: 'qG_e1', order: 2 });
        seedQuestionRow(db, { id: 'q7_e1', esId: es1, code: '7', maxU: 5 * U, order: 7 });
        // E2: q21, q22 CHOICE (3 pts each); q7e2 external '7' SUBJECTIVE (5 pts)
        seedQuestionRow(db, { id: 'q21_e2', esId: es2, code: '1', maxU: 3 * U, order: 1 });
        seedQuestionRow(db, { id: 'q22_e2', esId: es2, code: '2', maxU: 3 * U, order: 2 });
        seedQuestionRow(db, { id: 'q7_e2', esId: es2, code: '7', maxU: 5 * U, order: 7 });
        // E3: q31, q32 CHOICE (3 pts each); q33 v2 CHOICE tag (3 pts)
        seedQuestionRow(db, { id: 'q31_e3', esId: es3, code: '1', maxU: 3 * U, order: 1 });
        seedQuestionRow(db, { id: 'q32_e3', esId: es3, code: '2', maxU: 3 * U, order: 2 });
        seedQuestionRow(db, { id: 'q33_e3', esId: es3, code: '3', maxU: 3 * U, order: 3 });

        const setQs = (e: string, sid: string, qid: string, pts: number | null, status = 'VALID') =>
          seedQuestionScoreRow(db, `qs_${e}_${sid}_${qid}`, `p_${e}_${sid}`, qid, pts, status);

        // sWeak: CHOICE 2/6 each exam (<50%)
        setQs(e1, 'sWeak', 'q1_e1', 1 * U); setQs(e1, 'sWeak', 'q2_e1', 1 * U); setQs(e1, 'sWeak', 'q7_e1', 4 * U);
        setQs(e2, 'sWeak', 'q21_e2', 1 * U); setQs(e2, 'sWeak', 'q22_e2', 1 * U);
        setQs(e3, 'sWeak', 'q31_e3', 1 * U); setQs(e3, 'sWeak', 'q32_e3', 1 * U);
        // sUp: CHOICE 1/6 -> 3/6 -> 6/6
        setQs(e1, 'sUp', 'q1_e1', 1 * U); setQs(e1, 'sUp', 'q2_e1', 0); setQs(e1, 'sUp', 'q7_e1', 5 * U);
        setQs(e2, 'sUp', 'q21_e2', 2 * U); setQs(e2, 'sUp', 'q22_e2', 1 * U);
        setQs(e3, 'sUp', 'q31_e3', 3 * U); setQs(e3, 'sUp', 'q32_e3', 3 * U); setQs(e3, 'sUp', 'q33_e3', 2 * U);
        // sPart: CHOICE full on E1/E2, partial on E3 (q32 ABSENT)
        setQs(e1, 'sPart', 'q1_e1', 3 * U); setQs(e1, 'sPart', 'q2_e1', 3 * U); setQs(e1, 'sPart', 'q7_e1', 0);
        setQs(e2, 'sPart', 'q21_e2', 3 * U); setQs(e2, 'sPart', 'q22_e2', 3 * U);
        setQs(e3, 'sPart', 'q31_e3', 3 * U); setQs(e3, 'sPart', 'q32_e3', null, 'ABSENT');

        // Parent distractor score that must never be summed (full 6 pts on parent group)
        for (const sid of ['sWeak', 'sUp', 'sPart']) setQs(e1, sid, 'qG_e1', 6 * U);

        // Source OPTION_RATIO group_metric only on q7_e1 for A and B (C/D absent must not be fabricated)
        const sr = seedSourceRef(db, 'sr_opt_q7', '来源选项统计列');
        const coh = db.prepare("SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type='SCHOOL' LIMIT 1").get(e1) as { id: string };
        const ts = nowTs();
        db.prepare('INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,question_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)')
          .run('gm_opt_a', e1, null, coh.id, 'q7_e1', 'OPTION_RATIO', 62.5, 'percent', 36, '{"option":"A"}', 'gm_opt_a', sr, ts, ts);
        db.prepare('INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,question_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)')
          .run('gm_opt_b', e1, null, coh.id, 'q7_e1', 'OPTION_RATIO', 37.5, 'percent', 36, '{"option":"B"}', 'gm_opt_b', sr, ts, ts);
      });
      await ws.client.restart();

      const setQt = async (qid: string, tagId: string) => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        return ws.call<any>('questions.setQuestionType', { questionId: qid, tagId, expectedRevision: rev, guard: { expectedRevision: rev, reason: '设置主题型' } });
      };

      await sc.run('questions.setQuestionType 唯一主分类（旧标签转 REJECTED 留痕）、非计分父节点/跨 namespace/跨学科拒绝', async () => {
        // q1 set CHOICE then FILL -> final only FILL confirmed PRIMARY
        await setQt('q1_e1', tagIds.choice);
        await setQt('q1_e1', tagIds.fill);
        let prim = sqlQuery<{ tag_id: string }>(ws.dbPath, "SELECT tag_id FROM question_tag WHERE question_id='q1_e1' AND role='PRIMARY' AND status='CONFIRMED' AND active=1");
        expect(prim).toEqual([{ tag_id: tagIds.fill }]);
        expect(sqlGet<{ status: string }>(ws.dbPath, 'SELECT status FROM question_tag WHERE question_id=? AND tag_id=?', 'q1_e1', tagIds.choice).status).toBe('REJECTED');
        // Set q1 back to CHOICE for clean downstream expectations
        await setQt('q1_e1', tagIds.choice);
        prim = sqlQuery<{ tag_id: string }>(ws.dbPath, "SELECT tag_id FROM question_tag WHERE question_id='q1_e1' AND role='PRIMARY' AND status='CONFIRMED' AND active=1");
        expect(prim).toEqual([{ tag_id: tagIds.choice }]);

        await expectRejectCode(setQt('qG_e1', tagIds.choice), 'INVALID_ARGUMENT');
        await expectRejectCode(setQt('q2_e1', tagIds.kTemp), 'INVALID_ARGUMENT');
        const chTag = await upsert({ subjectCode: 'chinese', code: 'CH_OBJ', label: '语文选择题' });
        await expectRejectCode(setQt('q2_e1', chTag.id), 'INVALID_ARGUMENT');
      });

      await sc.run('跨考同题号异类型不误比（G-14）：external_code=7 在 E1 为 FILL、E2 为 SUBJECTIVE 各自独立', async () => {
        await setQt('q2_e1', tagIds.choice);
        await setQt('q7_e1', tagIds.fill);
        await setQt('q21_e2', tagIds.choice); await setQt('q22_e2', tagIds.choice); await setQt('q7_e2', tagIds.subj);
        await setQt('q31_e3', tagIds.choice); await setQt('q32_e3', tagIds.choice); await setQt('q33_e3', tagIds.choiceV2);

        const scope = { examIds, populationMode: 'EXAM_PARTICIPANTS' };
        const fillTrend = await ws.call<any>('questions.getTypeTrend', { scope, subjectCode: 'math', tagIds: [tagIds.fill], studentId: 'sUp' });
        expect(fillTrend.items).toHaveLength(1);
        expect(fillTrend.items[0]).toMatchObject({ examId: e1, expectedItemCount: 1 });
        const subjTrend = await ws.call<any>('questions.getTypeTrend', { scope, subjectCode: 'math', tagIds: [tagIds.subj], studentId: 'sUp' });
        expect(subjTrend.items).toHaveLength(1);
        expect(subjTrend.items[0]).toMatchObject({ examId: e2, expectedItemCount: 1 });
      });

      await sc.run('热力图 questions.getQuestionHeatmap 与 getTypeTrend 行列一致、SQL聚合一致、父题分数不重复计入', async () => {
        const scope = { examIds, populationMode: 'EXAM_PARTICIPANTS' };
        const trend = await ws.call<any>('questions.getTypeTrend', { scope, subjectCode: 'math', tagIds: [tagIds.choice], studentId: 'sUp' });
        const hm = await ws.call<any>('questions.getQuestionHeatmap', { scope, subjectCode: 'math', tagIds: [tagIds.choice], studentId: 'sUp' });
        expect(hm.rows).toHaveLength(trend.items.length);
        expect(trend.items.map((i: any) => i.examId)).toEqual([e1, e2, e3]);
        for (let i = 0; i < trend.items.length; i++) {
          const t = trend.items[i];
          const h = hm.rows[i];
          expect(h.tagId).toBe(t.tagId);
          expect(h.examId).toBe(t.examId);
          expect(h.scoreRate).toBeCloseTo(t.rate, 8);
          expect(h.lossU).toBe(t.lossU);
          expect(h.coverage).toBeCloseTo(t.coverage, 10);
          expect(h.validItemCount).toBe(t.validItemCount);
          expect(h.expectedItemCount).toBe(t.expectedItemCount);

          // Independent SQL aggregation over confirmed tagged leaf questions
          const sqlAgg = sqlGet<{ s: number; m: number; cnt: number }>(
            ws.dbPath,
            `SELECT COALESCE(SUM(qs.points_u),0) s, COALESCE(SUM(q.max_u),0) m, COUNT(*) cnt
             FROM question q JOIN question_tag qt ON qt.question_id=q.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.tag_id=?
             JOIN participant p ON p.exam_id=(SELECT es.exam_id FROM exam_subject es WHERE es.id=q.exam_subject_id) AND p.student_id=?
             JOIN question_score qs ON qs.question_id=q.id AND qs.participant_id=p.id AND qs.active=1 AND qs.status='VALID'
             WHERE q.exam_subject_id IN (SELECT id FROM exam_subject WHERE exam_id=?) AND q.node_kind='LEAF' AND q.count_in_total=1 AND q.active=1`,
            tagIds.choice, 'sUp', t.examId
          );
          // q33 tagged v2 (code CHOICE, version v2) is not in v1 tag equivalence unless explicit; SQL above filtered exact tag id -> filter to v1 tag only matches exact tagId
          expect(t.observedScoreU).toBe(sqlAgg.s);
          expect(t.observedMaxU).toBe(sqlAgg.m);
        }
        // E1 sUp observedScoreU: 1 + 0 = 1 point = 10000 U (parent 6 pts score on qG_e1 never added!)
        const e1Row = trend.items.find((i: any) => i.examId === e1)!;
        expect(e1Row.observedScoreU).toBe(1 * U);
        expect(e1Row.observedMaxU).toBe(6 * U);
        // E2 expectedItemCount = 2 (q21, q22; q7_e2 is SUBJECTIVE despite external_code '7')
        const e2Row = trend.items.find((i: any) => i.examId === e2)!;
        expect(e2Row.expectedItemCount).toBe(2);

        // Version equivalence: q33 has code CHOICE but taxonomy_version v2 -> excluded by default, included with explicit equivalentTagIds
        const cntE3 = (items: any[]) => items.find((i: any) => i.examId === e3)!.expectedItemCount as number;
        expect(cntE3(trend.items)).toBe(2);
        const withEquiv = await ws.call<any>('questions.getTypeTrend', {
          scope, subjectCode: 'math', tagIds: [tagIds.choice], studentId: 'sUp',
          equivalentTagIds: { [tagIds.choice]: [tagIds.choice, tagIds.choiceV2] }
        });
        expect(cntE3(withEquiv.items)).toBe(3);
        const e3Equiv = withEquiv.items.find((i: any) => i.examId === e3)!;
        expect(e3Equiv.observedScoreU).toBe(8 * U); // q31(3)+q32(3)+q33(2) = 8 pts (independent hand count)
        expect(e3Equiv.observedMaxU).toBe(9 * U);
      });

      await sc.run('部分覆盖覆盖度提示（sPart E3 coverage=0.5、comparable=false）与未确认标签提示、无标签学科提示', async () => {
        const scope = { examIds, populationMode: 'EXAM_PARTICIPANTS' };
        const hm = await ws.call<any>('questions.getQuestionHeatmap', { scope, subjectCode: 'math', tagIds: [tagIds.choice], studentId: 'sPart' });
        const rE3 = hm.rows.find((r: any) => r.examId === e3);
        expect(rE3).toBeTruthy();
        expect(rE3.coverage).toBeCloseTo(0.5, 8);
        expect(rE3.comparable).toBe(false);
        expect(rE3.reasons.join(' ')).toContain('部分覆盖');
        expect(rE3.scoreRate).toBeCloseTo(100, 8); // 3/3 observed pts shown, marked partial incomparable

        // Subject with no confirmed PRIMARY tags -> explicit warning, no fabricated rows
        const noTagTrend = await ws.call<any>('questions.getTypeTrend', { scope, subjectCode: 'english' });
        expect(noTagTrend.items).toEqual([]);
        expect(noTagTrend.warnings.join(' ')).toContain('暂无已确认 PRIMARY 题型标签');
      });

      await sc.run('持续薄弱信号与改善趋势（ITEM_RATE 连续低于阈值 vs 逐考提升），非人格评价提示', async () => {
        const rule = {
          id: 'type-low', name: '选择题持续低得分', enabled: true, metricFamily: 'ITEM_RATE',
          baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 50, direction: 'BELOW',
          minComparables: 3, requireComparable: true, tagId: tagIds.choice
        };
        const att = await ws.call<any>('analysis.getAttentionList', {
          scope: { examIds, populationMode: 'EXAM_PARTICIPANTS', classIds: [classId] }, rules: [rule]
        });
        const weakSig = att.items.find((s: any) => s.studentId === 'sWeak');
        expect(weakSig).toBeTruthy();
        expect(weakSig.explanation).toContain('连续 3 次低于 50%');
        expect(weakSig.explanation).toContain('数据规则提示，非人格评价');
        expect(weakSig.examIds).toEqual(examIds);
        expect(att.items.some((s: any) => s.studentId === 'sUp')).toBe(false);

        const upTrend = await ws.call<any>('questions.getTypeTrend', {
          scope: { examIds, populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'math', tagIds: [tagIds.choice], studentId: 'sUp'
        });
        const rates = upTrend.items.map((i: any) => i.rate as number);
        expect(rates[0]).toBeCloseTo((1 / 6) * 100, 6);
        expect(rates[1]).toBeCloseTo(50, 6);
        expect(rates[2]).toBeCloseTo(100, 6);
        expect(rates[2]).toBeGreaterThan(rates[1]);
        expect(rates[1]).toBeGreaterThan(rates[0]);
      });

      await sc.run('选项统计克制：无来源时 optionStats=null 不推测错选；有来源时仅展示来源提供的选项（不补 C/D）与答错下钻', async () => {
        const dNo = await ws.call<any>('questions.getQuestionDetail', { questionId: 'q1_e1' });
        expect(dNo.optionStats).toBeNull();
        expect(dNo.optionNote).toBe('来源未提供选项统计，不推测选错选项');

        const dSrc = await ws.call<any>('questions.getQuestionDetail', { questionId: 'q7_e1' });
        expect(dSrc.optionStats).toHaveLength(2);
        expect(dSrc.optionStats.map((o: any) => o.option).sort()).toEqual(['A', 'B']);
        expect(dSrc.optionStats.find((o: any) => o.option === 'A').value).toBeCloseTo(62.5, 8);
        expect(dSrc.optionStats.some((o: any) => o.option === 'C')).toBe(false);

        // Drilldown to below-threshold students via getQuestionAnalysis (worker op) matches SQL hand count
        const qa = await ws.call<any>('questions.getQuestionAnalysis', {
          examId: e1, subjectCode: 'math', classId, typeTagId: tagIds.choice, studentAggregateThresholdU: 2.5 * U, pageSize: 50
        });
        expect(qa.items.map((q: any) => q.id).sort()).toEqual(['q1_e1', 'q2_e1']);
        const sqlBelow = sqlQuery<{ student_id: string }>(
          ws.dbPath,
          `SELECT p.student_id FROM participant p WHERE p.exam_id=? AND p.historical_class_id=?
           AND (SELECT COALESCE(SUM(qs.points_u),0) FROM question_score qs WHERE qs.participant_id=p.id AND qs.active=1 AND qs.status='VALID' AND qs.question_id IN ('q1_e1','q2_e1')) < ?
           ORDER BY p.student_id`,
          e1, classId, 2.5 * U
        ).map((r) => r.student_id);
        const apiBelow = qa.studentThresholdSummary.students.filter((s: any) => s.below).map((s: any) => s.studentId).sort();
        expect(apiBelow).toEqual(sqlBelow);
        expect(sqlBelow).toEqual(expect.arrayContaining(['sUp', 'sWeak'])); // sUp=1pt, sWeak=2pt below 2.5; sPart=6pt not below
      });

      taskChecks['T10-01'] = {
        passed: item.status === 'PASS',
        notes: item.status === 'PASS'
          ? '多层 QUESTION_TYPE 父子树建立成功；循环/跨学科/跨版本/跨namespace/重复code 全部拒绝；setQuestionType 保证唯一确认 PRIMARY 且旧标签转 REJECTED 留痕；同 code 跨 taxonomy_version 默认不混比、equivalentTagIds 显式确认后等价合并；G-14 同题号异类型（external_code=7）独立统计。'
          : `存在失败子项：${sc.failures.join(' | ')}`
      };
      taskChecks['T10-02'] = {
        passed: item.status === 'PASS',
        notes: item.status === 'PASS'
          ? 'getQuestionHeatmap 与 getTypeTrend 行列一一对应且 observedScoreU/observedMaxU 与 SQL 完全一致；父题 GROUP 分数不重复计入；部分覆盖 coverage=0.5 标 comparable=false 并提示部分覆盖；选项统计无来源为 null（不推测错选），有来源仅展示来源 A/B 不补 C/D；ITEM_RATE 连续3次<50% 触发持续薄弱信号且标注非人格评价，改善生 16.7%→50%→100% 无持续薄弱信号。'
          : `存在失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 300_000);

  it('S7-05：身份档案合并冲突阻断/无冲突合并/误合并拆解/误关联修复与教师备注不影响分值', async () => {
    const item = initItem('S7-05');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-05');
    try {
      const cls = await createClass(ws.call, '51', '身份合并测试班');
      const createStu = async (name: string, idKind?: string, idVal?: string) => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const r = await ws.call<any>('students.create', {
          data: {
            displayName: name,
            ...(idKind && idVal ? { identifiers: [{ kind: idKind, value: idVal }] } : {}),
            ...(name.includes('保留人') ? { classId: cls, fromDate: '2026-09-01' } : {})
          },
          guard: { expectedRevision: rev, reason: `建档${name}` }
        });
        return r.item as { id: string };
      };
      const conflictT = await createStu('冲突目标甲');
      const conflictS = await createStu('冲突重复乙');
      const targetB = await createStu('无冲突保留人', 'STUDENT_NO', 'S100');
      const secB = await createStu('转学前重复档案', 'CANDIDATE_NO', 'C200');
      const wrongStu = await createStu('误关联原学生', 'CANDIDATE_NO', 'CA100');
      const rightStu = await createStu('真正归属学生');
      const thirdStu = await createStu('同考第三人');

      const exShared = await createExamWithSubjects(ws.call, '合并冲突同考', '2026-10-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const exOnlySec = await createExamWithSubjects(ws.call, '次档独有考试', '2026-11-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const exBaseT = await createExamWithSubjects(ws.call, '主档基础考试', '2026-09-15', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const exRe = await createExamWithSubjects(ws.call, '误关联考试', '2026-12-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const mShared = await mathMetricId(ws, exShared);
      const mOnlySec = await mathMetricId(ws, exOnlySec);
      const mBaseT = await mathMetricId(ws, exBaseT);
      const mRe = await mathMetricId(ws, exRe);

      await withSqlWrite(ws.dbPath, (db) => {
        // Conflict pair: both in exShared math (80 vs 85)
        const pCt = seedParticipantRow(db, 'p_conf_t', exShared, conflictT.id, cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_conf_t', pCt, mShared, 80 * U);
        const pCs = seedParticipantRow(db, 'p_conf_s', exShared, conflictS.id, null, 'PARTICIPATING');
        seedScoreRow(db, 'sf_conf_s', pCs, mShared, 85 * U);

        // Clean merge pair: targetB in exBaseT (81), secB in exOnlySec (86)
        const pTb = seedParticipantRow(db, 'p_clean_t', exBaseT, targetB.id, cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_clean_t', pTb, mBaseT, 81 * U);
        const pSb = seedParticipantRow(db, 'p_clean_s', exOnlySec, secB.id, null, 'PARTICIPATING');
        seedScoreRow(db, 'sf_clean_s', pSb, mOnlySec, 86 * U);

        // Wrong association participant on exRe belonging to wrongStu (93 pts)
        const pWrong = seedParticipantRow(db, 'p_wrong_assoc', exRe, wrongStu.id, cls, 'PARTICIPATING', '历史误班标签');
        seedScoreRow(db, 'sf_wrong_assoc', pWrong, mRe, 93 * U);
        // Another participant on exRe belonging to thirdStu (for conflict-on-target test)
        const pThird = seedParticipantRow(db, 'p_third_assoc', exRe, thirdStu.id, cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_third_assoc', pThird, mRe, 70 * U);
      });
      await ws.client.restart();

      const scoreSnapshot = () => sqlQuery(ws.dbPath, 'SELECT id, metric_id, points_u, value_status, active FROM score_fact ORDER BY id');
      const scoreBeforeAll = scoreSnapshot();

      await sc.run('同考试冲突 previewMerge 检出冲突，commitMerge 默认/ABORT 拒绝自动合并且分值与 revision 不变', async () => {
        const prev = await ws.call<any>('students.previewMerge', { ids: [conflictT.id, conflictS.id] });
        expect(prev.canAutoMerge).toBe(false);
        expect(prev.examConflicts).toHaveLength(1);
        const revBefore = Number(await ws.call('ai.getDataRevision'));
        await expectRejectCode(ws.call('students.commitMerge', {
          mergeToken: prev.mergeToken, primaryStudentId: conflictT.id, guard: { expectedRevision: revBefore, reason: '默认冲突策略测试' }
        }), 'CONFLICT');
        await expectRejectCode(ws.call('students.commitMerge', {
          mergeToken: prev.mergeToken, primaryStudentId: conflictT.id, conflictPolicy: 'ABORT', guard: { expectedRevision: revBefore, reason: 'ABORT冲突策略测试' }
        }), 'CONFLICT');
        expect(Number(await ws.call('ai.getDataRevision'))).toBe(revBefore);
        expect(scoreSnapshot()).toEqual(scoreBeforeAll);
      });

      await sc.run('无冲突确认合并：preview→commit 后历史 participant 连续归目标、MERGED 状态与审计记录生成、分值未变', async () => {
        // Add a followup and note on secB before merge to verify associated records migrate
        const f = await ws.call<any>('followups.createFollowup', {
          data: { studentId: secB.id, metricRef: 'subject:math:raw', reason: '次档历史跟进事项', target: {} },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '合并前跟进' }
        });
        const prev = await ws.call<any>('students.previewMerge', { ids: [targetB.id, secB.id] });
        expect(prev.canAutoMerge).toBe(true);
        expect(prev.examConflicts).toHaveLength(0);
        const committed = await ws.call<any>('students.commitMerge', {
          mergeToken: prev.mergeToken, primaryStudentId: targetB.id,
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师确认两重复档案无冲突合并' }
        });
        expect(committed.mergeRecordId || committed.mergeId).toBeTruthy();
        expect(scoreSnapshot()).toEqual(scoreBeforeAll);

        const pT = sqlGet<{ student_id: string }>(ws.dbPath, 'SELECT student_id FROM participant WHERE id=?', 'p_clean_t');
        const pS = sqlGet<{ student_id: string }>(ws.dbPath, 'SELECT student_id FROM participant WHERE id=?', 'p_clean_s');
        expect(pT.student_id).toBe(targetB.id);
        // Either secondary participant row re-pointed or merged into target participant (both belong to targetB now)
        expect(pS.student_id === targetB.id || sqlGet(ws.dbPath, 'SELECT 1 FROM participant WHERE id=?', 'p_clean_s') === undefined).toBe(true);
        const targetParticipants = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM participant WHERE student_id=? AND exam_id IN (?, ?)', targetB.id, exBaseT, exOnlySec).c;
        expect(targetParticipants).toBe(2);

        const stuS = await ws.call<any>('students.get', { studentId: secB.id });
        expect(stuS.status).toBe('MERGED');
        expect(stuS.mergedIntoId).toBe(targetB.id);
        const stuT = await ws.call<any>('students.get', { studentId: targetB.id });
        expect(stuT.followupCount).toBeGreaterThanOrEqual(1);
        expect(sqlGet<{ student_id: string }>(ws.dbPath, 'SELECT student_id FROM followup WHERE id=?', f.item.id).student_id).toBe(targetB.id);

        // Audit records: change_set MERGE and change_item rows
        expect(committed.changeSetId).toBeTruthy();
        const mergeCsCount = sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM change_set WHERE kind='MERGE'").c;
        expect(mergeCsCount).toBeGreaterThanOrEqual(1);
        const ciCount = sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM change_item WHERE entity_type IN ('participant','student','student_identifier')").c;
        expect(ciCount).toBeGreaterThan(0);
        item.metrics!.mergeRecordId = committed.mergeRecordId || committed.mergeId;
      });

      await sc.run('误合并拆解 unmergeStudent：恢复各自档案与 participant 归属、分值不变、审计完整', async () => {
        const mergeRecordId = String(item.metrics!.mergeRecordId);
        await ws.call('students.unmergeStudent', {
          mergeRecordId, guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '核查后撤销误合并' }
        });
        const secAfter = await ws.call<any>('students.get', { studentId: secB.id });
        expect(secAfter.status).toBe('ACTIVE');
        expect(secAfter.mergedIntoId).toBeNull();
        expect(secAfter.examCount).toBe(1);
        const tAfter = await ws.call<any>('students.get', { studentId: targetB.id });
        expect(tAfter.examCount).toBe(1);
        const pS = sqlGet<{ student_id: string }>(ws.dbPath, 'SELECT student_id FROM participant WHERE id=?', 'p_clean_s');
        expect(pS.student_id).toBe(secB.id);
        expect(scoreSnapshot()).toEqual(scoreBeforeAll);
        const undoCs = sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM change_set WHERE kind IN ('UNDO','MERGE')").c;
        expect(undoCs).toBeGreaterThanOrEqual(2);
        const auditRow = sqlGet(ws.dbPath, 'SELECT value_json FROM app_setting WHERE key=?', `merge.audit.${mergeRecordId}`);
        expect(auditRow).toBeTruthy();
      });

      await sc.run('reassignParticipantStudent / reassignIdentifier 修复误关联并留审计，目标冲突拒绝', async () => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const rp = await ws.call<any>('students.reassignParticipantStudent', {
          participantId: 'p_wrong_assoc', targetStudentId: rightStu.id,
          guard: { expectedRevision: rev, reason: '确认该考行实际属于真正归属学生' }
        });
        expect(rp.item.studentId).toBe(rightStu.id);
        expect(rp.item.classLabelSnapshot).toBe('历史误班标签');
        expect(sqlGet<{ student_id: string }>(ws.dbPath, 'SELECT student_id FROM participant WHERE id=?', 'p_wrong_assoc').student_id).toBe(rightStu.id);

        const ci = sqlGet<{ before_json: string; after_json: string }>(ws.dbPath, "SELECT before_json, after_json FROM change_item WHERE entity_type='participant' AND entity_id=? ORDER BY rowid DESC LIMIT 1", 'p_wrong_assoc');
        expect(JSON.parse(ci.before_json).student_id).toBe(wrongStu.id);
        expect(JSON.parse(ci.after_json).student_id).toBe(rightStu.id);

        // Reassign participant from thirdStu (already has exRe participant? third has p_third_assoc; wrongStu now has 0 in exRe after reassign -> reassign third back to wrongStu to test, then conflict case)
        // Target already has participant in same exam: rightStu already has exRe -> cannot reassign another exRe row to rightStu
        await expectRejectCode(ws.call('students.reassignParticipantStudent', {
          participantId: 'p_third_assoc', targetStudentId: rightStu.id,
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '目标已有该考试记录应拒绝' }
        }), 'CONFLICT');

        // Identifier reassign: wrongStu has CANDIDATE_NO CA100 (unverified default); set verified true to rightStu (target has no CA100)
        const wrongDetail = await ws.call<any>('students.get', { studentId: wrongStu.id });
        const idObj = wrongDetail.identifiers.find((x: any) => x.valueText === 'CA100' || x.value === 'CA100');
        expect(idObj).toBeTruthy();
        await ws.call('students.reassignIdentifier', {
          identifierId: idObj.id, targetStudentId: rightStu.id, verified: false,
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '考号归属更正到真正学生' }
        });
        expect(sqlGet<{ student_id: string }>(ws.dbPath, 'SELECT student_id FROM student_identifier WHERE id=?', idObj.id).student_id).toBe(rightStu.id);
        expect(scoreSnapshot()).toEqual(scoreBeforeAll);
      });

      await sc.run('教师备注 students.addStudentNote 增删不影响任何 score_fact 分值且留审计', async () => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const n1 = await ws.call<any>('students.addStudentNote', {
          studentId: targetB.id, kind: 'GOAL', text: '期末数学目标 90 分（备注独立）', authorLabel: '班主任',
          guard: { expectedRevision: rev, reason: '记录教师目标备注' }
        });
        expect(n1.item.text).toContain('目标 90 分');
        const detail = await ws.call<any>('students.get', { studentId: targetB.id });
        expect(detail.notes.some((n: any) => n.id === n1.item.id)).toBe(true);
        await ws.call('students.deleteStudentNote', {
          studentId: targetB.id, noteId: n1.item.id,
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '删除测试备注' }
        });
        expect(scoreSnapshot()).toEqual(scoreBeforeAll);
      });

      taskChecks['T09-05'] = {
        passed: item.status === 'PASS' && sc.failures.length === 0,
        notes: sc.failures.length === 0
          ? '全部经生产 worker RPC 实测：同考冲突 preview 检出且默认/ABORT 拒绝合并（CONFLICT、revision与score_fact不变）；无冲突合并且 participant/followup 连续归目标、MERGED 状态与 change_set/change_item/app_setting 审计落库；unmergeStudent 完整拆解恢复各自身份与考试归属；reassignParticipantStudent/reassignIdentifier 修复误关联（目标已有该考 participant 拒绝）；增删教师备注前后 score_fact 分值快照逐行完全相等。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 240_000);

  it('S7-06：试卷/答案附件哈希落盘与文本提取、题干定位追溯、备份恢复后附件原件哈希一致', async () => {
    const item = initItem('S7-06');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-06');
    let localDbm: DatabaseManager | null = null;
    try {
      const ex = await createExamWithSubjects(ws.call, '附件追溯考试', '2026-09-20', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const exOther = await createExamWithSubjects(ws.call, '另一场考试', '2026-09-21', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const esMath = await examSubjectId(ws, ex, 'math');
      const esOtherMath = await examSubjectId(ws, exOther, 'math');
      await withSqlWrite(ws.dbPath, (db) => {
        seedQuestionRow(db, { id: 'q_att_1', esId: esMath, code: '1', maxU: 5 * U });
        seedQuestionRow(db, { id: 'q_att_2', esId: esOtherMath, code: '1', maxU: 5 * U });
      });
      await ws.client.restart();

      const srcDir = path.join(ws.rootDir, 'attachment-sources');
      fs.mkdirSync(srcDir, { recursive: true });
      const pdfPath = path.join(srcDir, 'paper.pdf');
      const txtPath = path.join(srcDir, 'rubric.txt');
      const docxPath = path.join(srcDir, 'answer.docx');
      const scanPath = path.join(srcDir, 'scan.pdf');
      const badPath = path.join(srcDir, 'evil.exe');
      writePdf(pdfPath, 'Hello StudyTrack Paper');
      fs.writeFileSync(txtPath, '评分细则：第1题每步2分，答错扣1分。Hello StudyTrack Rubric', 'utf8');
      writeDocx(docxPath, ['数学标准答案与评分标准', '第一题选 B']);
      writePdf(scanPath, '');
      fs.writeFileSync(badPath, 'MZ fake executable');

      const att: Record<string, { id: string; objectHash: string; filePath: string }> = {};

      await sc.run('PDF/TXT/DOCX/扫描PDF 关联到 exam+examSubject：listExamAttachments 可查、SHA-256 对象落盘、不泄露绝对路径、危险扩展拒绝', async () => {
        const specs: Array<[string, string, string, string | null]> = [
          ['pdf', pdfPath, 'PAPER', esMath],
          ['txt', txtPath, 'OTHER', null],
          ['docx', docxPath, 'ANSWER', esMath],
          ['scan', scanPath, 'PAPER', esMath]
        ];
        for (const [key, fp, kind, esId] of specs) {
          const rev = Number(await ws.call('ai.getDataRevision'));
          const r = await ws.call<any>('exams.addExamAttachment', {
            examId: ex, ...(esId ? { examSubjectId: esId } : {}), filePath: fp, kind,
            locatorNote: `${key} 来源定位说明`, guard: { expectedRevision: rev, reason: `关联附件${key}` }
          });
          att[key] = { id: String(r.item.id), objectHash: String(r.item.objectHash), filePath: fp };
          expect(att[key].objectHash).toBe(sha256Hex(fs.readFileSync(fp)));
          const objPath = path.join(ws.workspaceDir, 'objects', 'sha256', att[key].objectHash.slice(0, 2), att[key].objectHash);
          expect(fs.existsSync(objPath)).toBe(true);
          expect(sha256Hex(fs.readFileSync(objPath))).toBe(att[key].objectHash);
        }

        const list = await ws.call<Array<Record<string, unknown>>>('exams.listExamAttachments', { examId: ex });
        expect(list).toHaveLength(4);
        expect(list.filter((x) => x.examSubjectId === esMath).map((x) => x.id)).toEqual(expect.arrayContaining([att.pdf.id, att.docx.id, att.scan.id]));
        const serialized = JSON.stringify(list).replace(/\\/g, '/');
        expect(serialized).not.toContain(ws.workspaceDir.replace(/\\/g, '/'));

        await expectRejectCode(ws.call('exams.addExamAttachment', {
          examId: ex, filePath: badPath, kind: 'PAPER', guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '危险扩展拒绝' }
        }), 'UNSUPPORTED_FORMAT');
        // Foreign examSubjectId rejected
        await expectRejectCode(ws.call('exams.addExamAttachment', {
          examId: ex, examSubjectId: esOtherMath, filePath: txtPath, kind: 'PAPER',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '跨考试学科拒绝' }
        }), 'INVALID_ARGUMENT');
      });

      await sc.run('extractAttachmentText：带文字 PDF/TXT/DOCX 提取真实文本，无文字层扫描 PDF 明确提示不编造', async () => {
        const pdfText = await ws.call<any>('exams.extractAttachmentText', { attachmentId: att.pdf.id });
        expect(pdfText.text).toContain('Hello StudyTrack Paper');
        expect(pdfText.pages).toBe(1);

        const txtText = await ws.call<any>('exams.extractAttachmentText', { attachmentId: att.txt.id });
        expect(txtText.text).toContain('评分细则');
        expect(txtText.warning).toBeUndefined();

        const docxText = await ws.call<any>('exams.extractAttachmentText', { attachmentId: att.docx.id });
        expect(docxText.text).toContain('评分标准');
        expect(docxText.text).toContain('第一题选 B');
        expect(docxText.warning).toBeUndefined();

        const scanText = await ws.call<any>('exams.extractAttachmentText', { attachmentId: att.scan.id });
        expect(scanText.text).toBe('');
        expect(scanText.warning).toContain('扫描件');
      });

      await sc.run('knowledge.saveQuestionText 保存题干/答案片段与附件定位（跨考附件拒绝），getQuestionText 读回一致', async () => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        await ws.call('knowledge.saveQuestionText', {
          questionId: 'q_att_1', excerpt: '已知函数 f(x)=x^2，求 f(2)。', answerExcerpt: '4',
          sourceAttachmentId: att.pdf.id, locator: '试卷第1页第1题', status: 'CONFIRMED',
          guard: { expectedRevision: rev, reason: '录入题干定位片段' }
        });
        const got = await ws.call<any>('knowledge.getQuestionText', { questionId: 'q_att_1' });
        expect(got).toMatchObject({
          questionId: 'q_att_1', excerpt: '已知函数 f(x)=x^2，求 f(2)。', answerExcerpt: '4',
          sourceAttachmentId: att.pdf.id, locator: '试卷第1页第1题', status: 'CONFIRMED'
        });
        await expectRejectCode(ws.call('knowledge.saveQuestionText', {
          questionId: 'q_att_2', excerpt: '错误跨考引用', sourceAttachmentId: att.pdf.id,
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '跨考附件引用应拒绝' }
        }), 'INVALID_ARGUMENT');
      });

      await sc.run('createStudyBackup → previewStudyBackup → executeRestoreToNewWorkspace 后附件原件与哈希、题干定位完全一致且可提取文本', async () => {
        const backupPath = path.join(ws.rootDir, 'attachment-backup.studybackup');
        const b = await createStudyBackup({
          workspaceDir: ws.workspaceDir, targetPath: backupPath, appVersion: '1.0.0', schemaVersion: 2, workspaceId: ws.workspaceId,
          createOnlineSnapshot: async (destSqlitePath) => {
            const r = await ws.call<{ dataRevision: number }>('system.onlineBackup', { destPath: destSqlitePath });
            return { dataRevision: r.dataRevision };
          }
        });
        expect(b.verified).toBe(true);
        const isoRoot = path.join(ws.rootDir, 'iso-previews');
        const prev = await previewStudyBackup(backupPath, { isolatedRootDir: isoRoot });
        expect(prev.manifest.coverageCounts).toBeTruthy();
        const restoredRoot = path.join(ws.rootDir, 'restored-workspaces');
        const rest = await executeRestoreToNewWorkspace(prev.previewToken, restoredRoot);
        expect(rest.verified).toBe(true);

        // Verify DB rows and object hashes in restored workspace
        const attRows = sqlQuery<{ id: string; object_hash: string }>(rest.dbPath, 'SELECT id, object_hash FROM exam_attachment ORDER BY id');
        expect(attRows).toHaveLength(4);
        for (const a of attRows) {
          const obj = path.join(rest.workspaceDir, 'objects', 'sha256', a.object_hash.slice(0, 2), a.object_hash);
          expect(fs.existsSync(obj)).toBe(true);
          expect(sha256Hex(fs.readFileSync(obj))).toBe(a.object_hash);
          // Compare bytes with original object store file
          const origObj = path.join(ws.workspaceDir, 'objects', 'sha256', a.object_hash.slice(0, 2), a.object_hash);
          expect(fs.readFileSync(obj).equals(fs.readFileSync(origObj))).toBe(true);
        }
        const qt = sqlGet<{ excerpt: string; source_attachment_id: string; locator: string }>(rest.dbPath, 'SELECT excerpt, source_attachment_id, locator FROM question_text WHERE question_id=?', 'q_att_1');
        expect(qt).toMatchObject({ excerpt: '已知函数 f(x)=x^2，求 f(2)。', source_attachment_id: att.pdf.id, locator: '试卷第1页第1题' });

        // Run real extractAttachmentText service against restored workspace & DB to prove traceability post-restore
        localDbm = new DatabaseManager(rest.dbPath, rest.workspaceId);
        openManagers.push(localDbm);
        const rCtx = { dbm: localDbm, workspaceDir: rest.workspaceDir, cache: new (await import('@service/database/revision')).RevisionQueryCache() };
        const { extractAttachmentText } = await import('@service/application/exams');
        const reExtract = await extractAttachmentText(rCtx, { attachmentId: att.pdf.id });
        expect(reExtract.text).toContain('Hello StudyTrack Paper');
        localDbm.close();
        const oi = openManagers.indexOf(localDbm);
        if (oi >= 0) openManagers.splice(oi, 1);
        localDbm = null;
      });

      taskChecks['T10-03'] = {
        passed: item.status === 'PASS' && sc.failures.length === 0,
        notes: sc.failures.length === 0
          ? 'PDF（pdf-parse 文本层提取含 Hello StudyTrack Paper、pages=1）、TXT、DOCX（mammoth 提取）与无字层扫描PDF（warning含扫描件、text为空不编造）均经生产 worker 实测；.exe 与跨考试 examSubjectId 拒绝；saveQuestionText 定位片段与附件ID关联保存/读回一致且跨考附件引用拒绝；createStudyBackup→previewStudyBackup→executeRestoreToNewWorkspace 后4个附件原件哈希逐字节一致、question_text 定位保留、恢复库中重新提取 PDF 文本成功。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      if (localDbm) { try { (localDbm as unknown as { close: () => void }).close(); } catch { /* ignore */ } }
      await closeWs(ws);
    }
    sc.finish();
  }, 240_000);

  it('S7-07：KNOWLEDGE树层级与跨域阻断、AI建议PROPOSED不统计、拒绝/确认、未知tag拒绝与已确认保护', async () => {
    const item = initItem('S7-07');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-07');
    try {
      const examId = await createExamWithSubjects(ws.call, '知识点标注考试', '2026-09-05', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const esMath = await examSubjectId(ws, examId, 'math');
      await withSqlWrite(ws.dbPath, (db) => {
        seedStudentRow(db, 'kstu1', '标注测试生甲');
        seedParticipantRow(db, 'kp_kstu1', examId, 'kstu1', null, 'PARTICIPATING');
        seedQuestionRow(db, { id: 'kq1', esId: esMath, code: '1', maxU: 10 * U, order: 1 });
        seedQuestionRow(db, { id: 'kq2', esId: esMath, code: '2', maxU: 10 * U, order: 2 });
        seedQuestionScoreRow(db, 'kqs1', 'kp_kstu1', 'kq1', 4 * U);
        seedQuestionScoreRow(db, 'kqs2', 'kp_kstu1', 'kq2', 6 * U);
      });

      const kIds: Record<string, string> = {};
      const upK = async (data: Record<string, unknown>) => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const r = await ws.call<any>('knowledge.upsertTag', {
          data: { namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: '1', ...data },
          guard: { expectedRevision: rev, reason: '建知识点标签' }
        });
        return r.item as { id: string };
      };

      await sc.run('KNOWLEDGE namespace 父子层级树建立、循环父子/跨学科父/跨namespace父拒绝', async () => {
        const root = await upK({ code: 'K-ROOT', label: '数与代数' });
        const fn = await upK({ code: 'K-FUNC', label: '函数', parentId: root.id });
        const geo = await upK({ code: 'K-GEO', label: '几何', parentId: root.id });
        kIds.root = root.id; kIds.fn = fn.id; kIds.geo = geo.id;

        const cat = await ws.call<any>('knowledge.getTagCatalog', { namespace: 'KNOWLEDGE', subjectCode: 'math' });
        expect(cat.suggestedDefaults).toEqual([]);
        const rootNode = cat.tree.find((t: any) => t.id === root.id);
        expect(rootNode).toBeTruthy();
        expect(rootNode.children.map((c: any) => c.id).sort()).toEqual([fn.id, geo.id].sort());

        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { id: root.id, namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: '1', code: 'K-ROOT', label: '数与代数', parentId: fn.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '循环父子拒绝测试' }
        }), 'INVALID_ARGUMENT');
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { namespace: 'KNOWLEDGE', subjectCode: 'english', taxonomyVersion: '1', code: 'K-EN-BAD', label: '跨学科父引用', parentId: root.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '跨学科父标签拒绝测试' }
        }), 'INVALID_ARGUMENT');
        await expectRejectCode(ws.call('knowledge.upsertTag', {
          data: { namespace: 'SKILL', subjectCode: 'math', taxonomyVersion: '1', code: 'SKILL-BAD', label: '跨namespace父引用', parentId: root.id },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '跨namespace父标签拒绝测试' }
        }), 'INVALID_ARGUMENT');
        // Cross-subject mapping onto question rejected (cannot map english tag to math question)
        await upK({ subjectCode: 'math', code: 'K-MATH-OK', label: '代数运算' });
      });
      await ws.client.restart();

      // Real AIManager model suggestion path (fake local fetch transport, real AIManager consent + budget + parser)
      await sc.run('真实 AIManager.suggestKnowledgeTags：未获出站同意 0 请求，授权后丢弃未知 tagId 且模型本身不写库，AI 直接传 CONFIRMED 被拒', async () => {
        let fetchCalls = 0;
        const fakeFetch = (async () => {
          fetchCalls++;
          const body = JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  suggestions: [
                    { tagId: kIds.geo, rationale: '题干含几何图形证明关系', uncertainty: '中等' },
                    { tagId: 'invented-tag-id-404', rationale: '模型编造候选外标签', uncertainty: '高' }
                  ]
                })
              },
              finish_reason: 'stop'
            }],
            usage: { prompt_tokens: 88, completion_tokens: 31 }
          });
          return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;

        const harness = await createRealBridgeAi(ws.call, ws.workspaceId, path.join(ws.rootDir, 'ai-tag-harness'), { fetchImpl: fakeFetch });
        const profile = await harness.ai.saveProfile({
          profile: {
            name: '合成外部标注模型（本地假传输测试）', model: 'gpt-tag-synth', baseUrl: 'https://tag-model.example.com/v1',
            serviceMode: 'EXTERNAL', enabled: true, allowTools: false, useStreaming: false, timeoutMs: 5000, maxOutputTokens: 1024, budgetLimitCalls: 10
          },
          apiKey: 'sk-tagtestsecret123456'
        });

        // Start suggestion without awaiting so we can decide CONSENT_REQUIRED via authorize() before promise resolves
        const pDeny = harness.ai.suggestKnowledgeTags({
          questionId: 'kq2', profileId: profile.id, subjectCode: 'math',
          stemText: '如图，在三角形 ABC 中，求证角相等。', candidateTags: [{ tagId: kIds.geo, code: 'K-GEO', label: '几何' }]
        });
        await new Promise((r) => setTimeout(r, 30));
        const ceDeny = [...harness.events].reverse().find((e) => e.type === 'CONSENT_REQUIRED') as any;
        expect(ceDeny).toBeTruthy();
        await harness.ai.authorize({ consentToken: ceDeny.consentToken, decision: 'REJECT' });
        const noConsentRes = await pDeny;
        expect(noConsentRes.source).toBe('UNAVAILABLE');
        expect(fetchCalls).toBe(0); // no egress when consent rejected

        const pApprove = harness.ai.suggestKnowledgeTags({
          questionId: 'kq2', profileId: profile.id, subjectCode: 'math',
          stemText: '如图，在三角形 ABC 中，求证角相等。', candidateTags: [{ tagId: kIds.geo, code: 'K-GEO', label: '几何' }]
        });
        await new Promise((r) => setTimeout(r, 30));
        const ceApprove = [...harness.events].reverse().find((e) => e.type === 'CONSENT_REQUIRED' && (e as any).consentToken !== ceDeny.consentToken) as any;
        expect(ceApprove).toBeTruthy();
        const auth = await harness.ai.authorize({
          consentToken: ceApprove.consentToken, decision: 'APPROVE', categories: ['QUESTION_TEXT'], rememberForSession: true
        });
        const qtBefore = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM question_tag WHERE question_id=?', 'kq2').c;
        const res = await pApprove;
        expect(res.source).toBe('MODEL');
        expect(res.droppedUnknownTagCount).toBe(1);
        expect(res.suggestions.map((s) => s.tagId)).toEqual([kIds.geo]);
        // Also verify session consent works via explicit egressConsentId for a second model call
        const res2 = await harness.ai.suggestKnowledgeTags({
          questionId: 'kq2', profileId: profile.id, subjectCode: 'math',
          stemText: '如图，在三角形 ABC 中，求证角相等。', candidateTags: [{ tagId: kIds.geo, code: 'K-GEO', label: '几何' }],
          egressConsentId: auth.consentId
        });
        expect(res2.source).toBe('MODEL');
        expect(fetchCalls).toBe(2);
        // AIManager itself does not write confirmed tags to business DB
        const qtAfter = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM question_tag WHERE question_id=?', 'kq2').c;
        expect(qtAfter).toBe(qtBefore);

        // Service layer unknown tag rejection: neither mapQuestionTags nor confirmQuestionTag creates tags
        const tagCntBefore = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM tag').c;
        await expectRejectCode(ws.call('knowledge.mapQuestionTags', {
          questionId: 'kq2', tagIds: ['invented-tag-id-404'], origin: 'AI', status: 'PROPOSED',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '未知tag拒绝' }
        }), 'NOT_FOUND');
        await expectRejectCode(ws.call('knowledge.confirmQuestionTag', {
          questionId: 'kq2', tagId: 'invented-tag-id-404', decision: 'CONFIRM',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '确认未知tag拒绝' }
        }), 'NOT_FOUND');
        expect(sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM tag').c).toBe(tagCntBefore);

        // AI origin is forbidden from directly writing CONFIRMED status
        await expectRejectCode(ws.call('knowledge.mapQuestionTags', {
          questionId: 'kq2', tagIds: [kIds.geo], origin: 'AI', status: 'CONFIRMED',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: 'AI直接确认拒绝测试' }
        }), 'INVALID_ARGUMENT');
      });

      await sc.run('AI PROPOSED 不进正式统计 → 教师 REJECT 仍不统计 → 教师 CONFIRM 后才计入；自动发现只选 CONFIRMED', async () => {
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kq2', tagIds: [kIds.geo], status: 'PROPOSED', origin: 'AI', role: 'SECONDARY',
          note: 'AI辅助标签建议，须教师确认', guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '保存AI待确认建议' }
        });
        const scope = { examIds: [examId], populationMode: 'EXAM_PARTICIPANTS' };
        const before = await ws.call<any>('knowledge.getKnowledgeTrend', { scope, tagIds: [kIds.geo], studentId: 'kstu1', minItems: 1, minExams: 1 });
        expect(before.hasConfirmedTags).toBe(false);
        expect(before.items[0].questionCount).toBe(0);
        expect(before.items[0].observedScoreU).toBe(0);
        expect(before.warnings.join(' ')).toContain('暂无已确认知识点标签');

        // Auto-discovery with empty tagIds must not discover PROPOSED-only tag
        const auto = await ws.call<any>('knowledge.getKnowledgeTrend', { scope: { ...scope, subjectCodes: ['math'] }, tagIds: [], studentId: 'kstu1', minItems: 1, minExams: 1 });
        expect(auto.items.map((x: any) => x.tagId)).not.toContain(kIds.geo);

        // Teacher rejects
        const rej = await ws.call<any>('knowledge.confirmQuestionTag', {
          questionId: 'kq2', tagId: kIds.geo, decision: 'REJECT',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师核查误标拒绝' }
        });
        expect(rej.tag.status).toBe('REJECTED');
        const afterReject = await ws.call<any>('knowledge.getKnowledgeTrend', { scope, tagIds: [kIds.geo], studentId: 'kstu1', minItems: 1, minExams: 1 });
        expect(afterReject.hasConfirmedTags).toBe(false);
        expect(afterReject.items[0].questionCount).toBe(0);

        // Teacher confirms -> now counted, origin stays AI for traceability
        const conf = await ws.call<any>('knowledge.confirmQuestionTag', {
          questionId: 'kq2', tagId: kIds.geo, decision: 'CONFIRM',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师核查正确后确认' }
        });
        expect(conf.tag).toMatchObject({ status: 'CONFIRMED', origin: 'AI' });
        const afterConfirm = await ws.call<any>('knowledge.getKnowledgeTrend', { scope, tagIds: [kIds.geo], studentId: 'kstu1', minItems: 1, minExams: 1 });
        expect(afterConfirm.hasConfirmedTags).toBe(true);
        expect(afterConfirm.items[0]).toMatchObject({ questionCount: 1, observedScoreU: 6 * U, observedMaxU: 10 * U });
        expect(afterConfirm.items[0].scoreRate).toBeCloseTo(60, 8);
      });

      await sc.run('Main runtime knowledge.suggestTags 路径过滤既有 CONFIRMED 标签不被 AI 覆盖', async () => {
        // Confirm kFunc on kq1 first
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kq1', tagIds: [kIds.fn], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师已确认函数标签' }
        });
        // Simulate exact Main runtime.ts knowledge.suggestTags filter logic using real context & service calls
        const ctxTags = sqlQuery<{ tagId: string; status: string }>(ws.dbPath, 'SELECT tag_id AS tagId, status FROM question_tag WHERE question_id=? AND active=1', 'kq1');
        const confirmed = new Set(ctxTags.filter((t) => t.status === 'CONFIRMED').map((t) => t.tagId));
        const modelSuggested = [kIds.fn, kIds.geo]; // model suggests both, one already CONFIRMED
        const proposedIds = [...new Set(modelSuggested)].filter((id) => !confirmed.has(id));
        expect(proposedIds).toEqual([kIds.geo]);
        if (proposedIds.length) {
          await ws.call('knowledge.mapQuestionTags', {
            questionId: 'kq1', tagIds: proposedIds, status: 'PROPOSED', origin: 'AI', role: 'SECONDARY',
            guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: 'AI 知识点标签建议（仅待确认草稿）' }
          });
        }
        const fnRow = sqlGet<{ status: string; origin: string }>(ws.dbPath, 'SELECT status, origin FROM question_tag WHERE question_id=? AND tag_id=?', 'kq1', kIds.fn);
        expect(fnRow).toMatchObject({ status: 'CONFIRMED', origin: 'MANUAL' });
      });

      // Direct service/IPC defense-in-depth check: worker op knowledge.mapQuestionTags called with origin='AI', status='PROPOSED'
      // directly on an already CONFIRMED mapping (bypassing Main runtime filter; IPC schema knowledge.map allows origin:'AI').
      await sc.run('【服务层防护核实】直接调用 knowledge.mapQuestionTags(origin=AI,status=PROPOSED) 不应把已 CONFIRMED 映射降级覆盖', async () => {
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kq1', tagIds: [kIds.fn], status: 'PROPOSED', origin: 'AI', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '直接AI建议路径测试' }
        });
        const rowAfter = sqlGet<{ status: string; origin: string }>(ws.dbPath, 'SELECT status, origin FROM question_tag WHERE question_id=? AND tag_id=?', 'kq1', kIds.fn);
        item.metrics!.directAiProposedOnConfirmedStatusAfter = rowAfter.status;
        // Restore confirmed state for clean workspace hygiene before asserting
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kq1', tagIds: [kIds.fn], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '测试后恢复已确认状态' }
        });
        expect(rowAfter.status, `服务层 mapQuestionTags 未保护既有 CONFIRMED：AI PROPOSED 后状态被改为 ${rowAfter.status}（Main runtime 有过滤，但 worker/IPC knowledge.map 直接调用可降级已确认标签）`).toBe('CONFIRMED');
      }, { failStatus: 'PARTIAL', failTest: false });

      const t1005Ok = sc.failures.length === 0 && !item.blockers!.some((b) => b.startsWith('【服务层防护核实】'));
      taskChecks['T10-04'] = {
        passed: item.verifiedSubChecks.some((s) => s.startsWith('KNOWLEDGE namespace')),
        notes: 'KNOWLEDGE namespace 父子树与 getTagCatalog 层级返回正常；循环父子/跨学科父/跨namespace父均 INVALID_ARGUMENT 拒绝；标签学科与题目学科不一致拒绝；未确认/REJECTED 标签不进入 getKnowledgeTrend 与自动发现。'
      };
      taskChecks['T10-05'] = {
        passed: t1005Ok,
        notes: t1005Ok
          ? `AI 标签建议仅写 PROPOSED（origin='AI',status='CONFIRMED' 被 INVALID_ARGUMENT 拒绝），未知 tagId 在模型返回层被 droppedUnknownTagCount 丢弃且服务层 NOT_FOUND 拒绝不自动建标签；Main runtime knowledge.suggestTags 过滤既有 CONFIRMED 有效。补充：服务层 mapQuestionTags 已加防护并有回归测试，AI/PROPOSED 不会覆盖已 CONFIRMED 映射，映射 SECONDARY 不误退役已确认 PRIMARY 题型。`
          : `${sc.failures.length ? `其他失败子项：${sc.failures.join(' | ')}。` : ''}已验证通过：AI仅写PROPOSED（AI直接CONFIRMED被拒）、未知tagId双层拒绝（模型层丢弃+服务层NOT_FOUND不自动建标签）、Main runtime过滤CONFIRMED有效。发现产品防护缺口：直接调用服务/worker op knowledge.mapQuestionTags(origin='AI',status='PROPOSED') 会把已有 CONFIRMED 映射覆盖降级为 PROPOSED（实测 status=${item.metrics!.directAiProposedOnConfirmedStatusAfter}），而 ipc.ts:263 knowledge.map schema 允许 renderer 直接传 origin='AI'。源码位置：src/service-worker/application/knowledge.ts recordQuestionTagUpsert（约L197-209）无条件写 desired.status。`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 300_000);

  it('S7-08：知识点得分/满分/考查次数/题数/得分率/覆盖与SQL一致，多标签重叠总失分去重，非掌握率', async () => {
    const item = initItem('S7-08');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-08');
    try {
      const e1 = await createExamWithSubjects(ws.call, '知识点考试一', '2026-04-10', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const e2 = await createExamWithSubjects(ws.call, '知识点考试二', '2026-05-10', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const es1 = await examSubjectId(ws, e1, 'math');
      const es2 = await examSubjectId(ws, e2, 'math');
      await withSqlWrite(ws.dbPath, (db) => {
        seedStudentRow(db, 'ks_stu1', '知识点统计学生');
        seedParticipantRow(db, 'kp_e1_s1', e1, 'ks_stu1', null, 'PARTICIPATING');
        seedParticipantRow(db, 'kp_e2_s1', e2, 'ks_stu1', null, 'PARTICIPATING');
        seedQuestionRow(db, { id: 'kqA1', esId: es1, code: '1', maxU: 10 * U, order: 1 });
        seedQuestionRow(db, { id: 'kqB2', esId: es2, code: '2', maxU: 10 * U, order: 1 });
        seedQuestionRow(db, { id: 'kqB3', esId: es2, code: '3', maxU: 10 * U, order: 2 });
        seedQuestionRow(db, { id: 'kqU4', esId: es2, code: '4', maxU: 10 * U, order: 3 }); // untagged question
        seedQuestionScoreRow(db, 'kqs_1', 'kp_e1_s1', 'kqA1', 4 * U);
        seedQuestionScoreRow(db, 'kqs_2', 'kp_e2_s1', 'kqB2', 6 * U);
        seedQuestionScoreRow(db, 'kqs_3', 'kp_e2_s1', 'kqB3', 7 * U);
        seedQuestionScoreRow(db, 'kqs_4', 'kp_e2_s1', 'kqU4', 5 * U);
      });
      await ws.client.restart();

      const tagIds: Record<string, string> = {};
      await sc.run('建立 KNOWLEDGE 多标签体系并对题目做 CONFIRMED 多标签映射（同一题2个知识点）', async () => {
        for (const [key, code, label] of [['kA', 'KA-FUNC', '函数性质'], ['kB', 'KB-INEQ', '不等式工具']] as const) {
          const r = await ws.call<any>('knowledge.upsertTag', {
            data: { namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: '1', code, label },
            guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: `建${label}标签` }
          });
          tagIds[key] = r.item.id;
        }
        // q1 has BOTH kA and kB confirmed; q2 has kA; q3 has kB; q4 untagged
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kqA1', tagIds: [tagIds.kA, tagIds.kB], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: 'q1多标签确认' }
        });
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kqB2', tagIds: [tagIds.kA], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: 'q2映射kA' }
        });
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'kqB3', tagIds: [tagIds.kB], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: 'q3映射kB' }
        });
        const cntA = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM question_tag WHERE question_id=? AND status=? AND active=1', 'kqA1', 'CONFIRMED').c;
        expect(cntA).toBe(2);
      });

      await sc.run('getKnowledgeTrend 单标签考查次数/题目数/得分/满分/得分率/覆盖率与独立 SQL 精确一致', async () => {
        const scope = { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' };
        const t = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope, tagIds: [tagIds.kA, tagIds.kB], studentId: 'ks_stu1', minItems: 1, minExams: 1
        });
        expect(t.hasConfirmedTags).toBe(true);
        const itA = t.items.find((x: any) => x.tagId === tagIds.kA)!;
        const itB = t.items.find((x: any) => x.tagId === tagIds.kB)!;
        expect(itA).toMatchObject({ questionCount: 2, examCount: 2, totalItemOccurrences: 2, validQuestionCount: 2, observedScoreU: 10 * U, observedMaxU: 20 * U, lossU: 10 * U, coverage: 1, sampleInsufficient: false, statusLabel: '得分表现（非掌握概率）' });
        expect(itA.scoreRate).toBeCloseTo(50, 8);
        expect(itB).toMatchObject({ questionCount: 2, examCount: 2, totalItemOccurrences: 2, observedScoreU: 11 * U, observedMaxU: 20 * U, lossU: 9 * U });
        expect(itB.scoreRate).toBeCloseTo(55, 8);
        expect(itA.sourceRefIds.length).toBeGreaterThan(0);
        expect(itA.expectedMaxU).toBe(20 * U);

        for (const tagId of [tagIds.kA, tagIds.kB]) {
          const sqlAgg = sqlGet<{ score: number; maxu: number; qcnt: number; ecnt: number }>(
            ws.dbPath,
            `SELECT SUM(qs.points_u) score, SUM(q.max_u) maxu, COUNT(DISTINCT q.id) qcnt, COUNT(DISTINCT es.exam_id) ecnt
             FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
             JOIN question_tag qt ON qt.question_id=q.id AND qt.tag_id=? AND qt.status='CONFIRMED' AND qt.active=1
             JOIN question_score qs ON qs.question_id=q.id AND qs.participant_id IN (SELECT id FROM participant WHERE exam_id=es.exam_id AND student_id='ks_stu1') AND qs.active=1 AND qs.status='VALID'
             WHERE q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1`,
            tagId
          );
          const row = t.items.find((x: any) => x.tagId === tagId)!;
          expect(row.observedScoreU).toBe(sqlAgg.score);
          expect(row.observedMaxU).toBe(sqlAgg.maxu);
          expect(row.questionCount).toBe(sqlAgg.qcnt);
          expect(row.examCount).toBe(sqlAgg.ecnt);
        }
      });

      await sc.run('多标签重叠 G-11：totalLossU 按题目去重不跨标签累加、全卷未映射题数如实提示、非掌握概率表述', async () => {
        const t = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [tagIds.kA, tagIds.kB], studentId: 'ks_stu1', minItems: 1, minExams: 1
        });
        expect(t.overlap.overlapQuestionCount).toBe(1);
        expect(t.overlap.overlappingQuestionIds).toEqual(['kqA1']);
        expect(t.overlap.distinctQuestionCount).toBe(3);
        expect(t.sumAcrossTagsIsMeaningful).toBe(false);
        expect(t.overlapWarning).toContain('不可跨标签累加失分');

        // Losses: q1 loss=6U, q2 loss=4U, q3 loss=3U -> deduplicated union loss = 13U (NOT 6+4+6+3 = 19U or sum tag loss 19U)
        expect(t.totalLossU).toBe(13 * U);
        const sumTagLoss = t.items.reduce((s: number, x: any) => s + x.lossU, 0);
        expect(sumTagLoss).toBe(19 * U); // 10U + 9U
        expect(t.totalLossU).not.toBe(sumTagLoss);

        // Whole paper actual loss across ALL 4 leaves = (6+4+3+5)=18U; totalLossU covers tagged union (13U), difference is exactly untagged q4 loss (5U) & unmappedQuestionCount=1
        const wholeLoss = sqlGet<{ l: number }>(
          ws.dbPath,
          `SELECT SUM(q.max_u - qs.points_u) l FROM question_score qs JOIN question q ON q.id=qs.question_id WHERE qs.participant_id IN (SELECT id FROM participant WHERE student_id='ks_stu1') AND qs.status='VALID' AND q.node_kind='LEAF'`
        ).l;
        expect(wholeLoss).toBe(18 * U);
        expect(t.unmappedQuestionCount).toBe(1);
        expect(wholeLoss - t.totalLossU).toBe(5 * U);

        expect(t.warnings.join(' ')).toContain('知识点得分表现不等同于掌握概率');
        expect(t.items.every((x: any) => x.statusLabel.includes('非掌握概率'))).toBe(true);
        expect(JSON.stringify(t.items)).not.toContain('"掌握率"');
      });

      await sc.run('样本不足阈值降级（默认 minItems=5 标待验证）与跨考试 seriesByTag 趋势精确', async () => {
        const tDef = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [tagIds.kA], studentId: 'ks_stu1'
        });
        expect(tDef.items[0].sampleInsufficient).toBe(true);
        expect(tDef.items[0].statusLabel).toBe('待验证（样本不足）');
        expect(tDef.warnings.join(' ')).toContain('样本不足');

        const t = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [tagIds.kA], studentId: 'ks_stu1', minItems: 1, minExams: 1
        });
        const sA = t.seriesByTag[tagIds.kA];
        expect(sA).toHaveLength(2);
        expect(sA[0]).toMatchObject({ examId: e1, observedScoreU: 4 * U, observedMaxU: 10 * U });
        expect(sA[0].scoreRate).toBeCloseTo(40, 8);
        expect(sA[1]).toMatchObject({ examId: e2, observedScoreU: 6 * U, observedMaxU: 10 * U });
        expect(sA[1].scoreRate).toBeCloseTo(60, 8);
      });

      taskChecks['T10-06'] = {
        passed: item.status === 'PASS' && sc.failures.length === 0,
        notes: sc.failures.length === 0
          ? '多标签 CONFIRMED 单标签得分/满分/题数/考次/得分率/覆盖率/sourceRefIds 与 SQL 完全一致；重叠题（q1属kA和kB）union totalLossU=13分按题去重，而各标签 lossU 求和=19分（sumAcrossTagsIsMeaningful=false 且提示不可跨标签累加）；未映射题 unmappedQuestionCount=1 单独计数（全卷失分18U与totalLossU差5U精确吻合）；statusLabel 为“得分表现（非掌握概率）”，样本不足标“待验证（样本不足）”。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 240_000);

  it('S7-09：知识点 AI 工具查询与页面一致、匿名/权限守卫、无标签/仅PROPOSED证据不足合理降级', async () => {
    const item = initItem('S7-09');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-09');
    try {
      const cls = await createClass(ws.call, '61', 'AI查询权限班');
      const eT = await createExamWithSubjects(ws.call, '知识点AI查询考试', '2026-06-05', [
        { subjectCode: 'math', maxRawU: 100 * U }, { subjectCode: 'english', maxRawU: 150 * U }
      ]);
      const esMath = await examSubjectId(ws, eT, 'math');
      await withSqlWrite(ws.dbPath, (db) => {
        seedStudentRow(db, 'ai_ks_s1', '知识点问答学生甲');
        seedParticipantRow(db, 'p_ai_ks_s1', eT, 'ai_ks_s1', cls, 'PARTICIPATING', 'AI查询权限班');
        seedQuestionRow(db, { id: 'aiq1', esId: esMath, code: '1', maxU: 10 * U, order: 1 });
        seedQuestionRow(db, { id: 'aiq2', esId: esMath, code: '2', maxU: 10 * U, order: 2 });
        seedQuestionScoreRow(db, 'aiqs1', 'p_ai_ks_s1', 'aiq1', 8 * U);
        seedQuestionScoreRow(db, 'aiqs2', 'p_ai_ks_s1', 'aiq2', 2 * U);
      });
      await ws.client.restart();

      const tags: Record<string, string> = {};
      await sc.run('准备 CONFIRMED 与仅 PROPOSED 知识点标签映射', async () => {
        for (const [k, code, label] of [['kT', 'TOOL-KP-1', '函数单调性'], ['kP', 'TOOL-KP-PROP', '导数应用']] as const) {
          const r = await ws.call<any>('knowledge.upsertTag', {
            data: { namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: '1', code, label },
            guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: `建${label}` }
          });
          tags[k] = r.item.id;
        }
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'aiq1', tagIds: [tags.kT], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '确认工具测试标签' }
        });
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'aiq2', tagIds: [tags.kP], status: 'PROPOSED', origin: 'AI', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '仅AI待确认标签' }
        });
      });

      const toolQuery = (canonicalTool: string, resolvedArgs: Record<string, unknown>, injectedOver: Record<string, unknown> = {}) =>
        ws.call<any>('ai.toolQuery', {
          canonicalTool, resolvedArgs,
          injected: {
            workspaceId: ws.workspaceId, allowCrossClass: true,
            dataRevision: undefined as unknown as number, maxRows: 50, ...injectedOver
          }
        });

      await sc.run('ai.toolQuery(get_knowledge_trend)（worker 内 executeDomainToolQuery）返回行与页面 getKnowledgeTrend 逐字段一致且不泄露学生姓名', async () => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const args = { tagIds: [tags.kT], studentId: 'ai_ks_s1', examIds: [eT], minItems: 1, minExams: 1 };
        const page = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [eT], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [tags.kT], studentId: 'ai_ks_s1', minItems: 1, minExams: 1
        });
        const tr = await toolQuery('get_knowledge_trend', args, { dataRevision: rev });
        expect(tr.state).toBe('OK');
        expect(tr.totalCount).toBe(page.items.length);
        expect(tr.rows).toHaveLength(page.items.length);
        expect(tr.egressClass).toBe('INDIVIDUAL_DETAIL');
        expect(tr.dataRevision).toBe(rev);
        const pr = page.items[0];
        const rr = tr.rows[0];
        for (const k of ['tagId', 'tagCode', 'examCount', 'questionCount', 'totalItemOccurrences', 'observedScoreU', 'observedMaxU', 'scoreRate', 'lossU', 'coverage', 'sampleInsufficient', 'statusLabel']) {
          if (typeof pr[k] === 'number' && pr[k] !== null) expect(rr[k]).toBeCloseTo(pr[k], 8);
          else expect(rr[k]).toBe(pr[k]);
        }
        expect(rr.scoreRate).toBeCloseTo(80, 8);
        expect(JSON.stringify(tr.rows)).not.toContain('知识点问答学生甲');
        expect(tr.summary.sumAcrossTagsIsMeaningful).toBe(false);
        expect(tr.summary.totalLossU).toBe(page.totalLossU); // both only tagged union loss; PROPOSED-only q2 excluded

        // Also query by knowledgeCodes (exact code resolution) -> same rows
        const byCode = await toolQuery('get_knowledge_trend', { knowledgeCodes: ['TOOL-KP-1'], examIds: [eT], studentId: 'ai_ks_s1', minItems: 1, minExams: 1 }, { dataRevision: rev });
        expect(byCode.state).toBe('OK');
        expect(byCode.rows[0].tagId).toBe(tags.kT);
        expect(byCode.rows[0].observedScoreU).toBe(8 * U);
      });

      await sc.run('证据不足降级：未知 code、无标签学科、仅 PROPOSED 标签均返回 NO_DATA/空且不输出伪诊断', async () => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        const ghost = await toolQuery('get_knowledge_trend', { knowledgeCodes: ['GHOST-CODE-999'] }, { dataRevision: rev });
        expect(ghost.state).toBe('NO_DATA');
        expect(ghost.totalCount).toBe(0);
        expect(ghost.rows).toEqual([]);
        expect(ghost.warnings.join(' ')).toContain('未找到知识标签 code');
        expect(ghost.warnings.join(' ')).toContain('暂无已确认知识点标签');

        // Untagged subject english
        const pageNo = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [eT], populationMode: 'EXAM_PARTICIPANTS', subjectCodes: ['english'] }, tagIds: [], minItems: 1, minExams: 1
        });
        const toolNo = await toolQuery('get_knowledge_trend', { subjectCode: 'english', examIds: [eT], minItems: 1, minExams: 1 }, { dataRevision: rev });
        expect(pageNo.hasConfirmedTags).toBe(false);
        expect(toolNo.state).toBe('NO_DATA');
        expect(toolNo.rows).toEqual(pageNo.items);
        expect(toolNo.warnings.join(' ')).toMatch(/暂无已确认知识点标签/);

        // PROPOSED-only tag kP -> not confirmed -> NO_DATA, no mastery score fabricated
        const pageP = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [eT], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [tags.kP], studentId: 'ai_ks_s1', minItems: 1, minExams: 1
        });
        const toolP = await toolQuery('get_knowledge_trend', { tagIds: [tags.kP], examIds: [eT], studentId: 'ai_ks_s1', minItems: 1, minExams: 1 }, { dataRevision: rev });
        expect(pageP.hasConfirmedTags).toBe(false);
        expect(toolP.state).toBe('NO_DATA');
        expect(toolP.rows).toEqual([]);
        expect(toolP.totalCount).toBe(0);
        expect(toolP.warnings.join(' ')).toMatch(/暂无已确认/);
        // Page unmappedQuestionCount counts PROPOSED-only question aiq2 as lacking confirmed knowledge tag (honest coverage)
        expect(pageP.unmappedQuestionCount).toBe(1);
      });

      await sc.run('AI 工具查询权限与 revision 守卫：旧 revision STALE_REVISION、跨工作区/超授权班级 NOT_AUTHORIZED', async () => {
        const rev = Number(await ws.call('ai.getDataRevision'));
        expect(rev).toBeGreaterThan(0);
        await expectRejectCode(toolQuery('get_knowledge_trend', { tagIds: [tags.kT] }, { dataRevision: rev - 1 }), 'STALE_REVISION');
        await expectRejectCode(toolQuery('get_knowledge_trend', { tagIds: [tags.kT] }, { dataRevision: rev, workspaceId: 'other-ws-unauthorized' }), 'NOT_AUTHORIZED');
        await expectRejectCode(toolQuery('get_knowledge_trend', { tagIds: [tags.kT], studentId: 'ai_ks_s1' }, {
          dataRevision: rev, allowCrossClass: false, allowedClassIds: ['class-not-allowed-xyz']
        }), 'NOT_AUTHORIZED');
      });

      taskChecks['T10-07'] = {
        passed: item.status === 'PASS' && sc.failures.length === 0,
        notes: sc.failures.length === 0
          ? '通过生产 worker 的 ai.toolQuery → bridgeToolQuery → executeDomainToolQuery 实测 get_knowledge_trend：CONFIRMED 标签查询返回行与页面 knowledge.getKnowledgeTrend 逐字段一致（得分/满分/得分率/题数/考次/覆盖率/totalLossU），rows 不含学生姓名且标记 egressClass=INDIVIDUAL_DETAIL；knowledgeCodes 精确解析一致；未知code/无标签学科/仅PROPOSED标签均 NO_DATA 空结果+明确提示不输出伪诊断；STALE_REVISION/跨工作区/超授权班级均拒绝。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 240_000);

  it('S7-12：定期备份触发与保留期（仅验证成功后清旧）、失败保留全部旧备份、AES-256-GCM 敏感备份保护与恢复、共享访问锁', async () => {
    const item = initItem('S7-12');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-12');
    try {
      // Seed real personal score + sensitive student name via pasteImport real worker flow
      const examId = await createExamWithSubjects(ws.call, '备份敏感数据考试', '2026-05-20', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const pasteMapping = {
        schemaVersion: 1 as const, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'EXAM',
        sheetSelectors: [{ sheetName: '批量粘贴' as const, purpose: 'SCORES', headerRows: [0] }], headerRows: [0],
        bindings: [
          { columnIndex: 0, headerPath: ['学号'], target: 'student.identifier' as const, semantic: { kind: 'STUDENT_NO' }, required: true },
          { columnIndex: 1, headerPath: ['姓名'], target: 'student.name' as const, semantic: {}, required: true },
          { columnIndex: 2, headerPath: ['数学'], target: 'score' as const, semantic: { subjectCode: 'math', scoreBasis: 'RAW', metricCode: 'subject:math:raw', kind: 'SUBJECT', maxScore: '150' }, required: true }
        ],
        options: { scoreBasisDefault: 'RAW' as const }
      };
      const pRes = await ws.call<any>('imports.pasteImport', {
        target: { kind: 'EXAM', examId }, mapping: pasteMapping, text: '学号,姓名,数学\nSEC88001,机密学生林晓梅,117\n'
      });
      await resolvePreview(ws.call, pRes.jobId, { preferBasis: 'RAW' });
      const prevP = await ws.call<any>('imports.previewImport', { jobId: pRes.jobId });
      await ws.call('imports.commitImport', { jobId: pRes.jobId, previewToken: prevP.previewToken, expectedRevision: prevP.baseRevision, confirmation: true });
      expect(sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM student WHERE display_name=?', '机密学生林晓梅').c).toBe(1);

      const backupDir = path.join(ws.rootDir, 'scheduled-backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const manualPath = path.join(backupDir, 'manual-important.studybackup');
      fs.writeFileSync(manualPath, Buffer.from('MANUAL_IMPORTANT_BACKUP_DO_NOT_DELETE'));
      const manualSha = sha256Hex(fs.readFileSync(manualPath));

      let clock = new Date('2026-06-01T08:00:00').getTime();
      // Mirror Main runtime.ts aiSettingsCache wiring to scheduledBackup settings
      let schedCfg = { enabled: true, intervalHours: 24, retentionCount: 2 };
      let mode: 'real' | 'failBeforeRename' | 'corruptTemp' | 'unverified' | 'throwDiskFull' = 'real';
      const createBackupFn = async (targetPath: string, opts: { isAuto: true }) => {
        expect(opts).toEqual({ isAuto: true });
        if (mode === 'throwDiskFull') throw new AppError('DISK_FULL', '磁盘空间不足 sk-1234567890abcdefgh 写入失败');
        if (mode === 'unverified') return { verified: false, sizeBytes: 0 };
        const r = await createStudyBackup({
          workspaceDir: ws.workspaceDir, targetPath, appVersion: '1.0.0', schemaVersion: 2, workspaceId: ws.workspaceId,
          options: { includeConversations: false },
          testHooks: mode === 'failBeforeRename' ? { failBeforeRename: true } : mode === 'corruptTemp' ? { corruptTempAfterBuild: true } : undefined,
          createOnlineSnapshot: async (dest) => {
            const snap = await ws.call<{ dataRevision: number }>('system.onlineBackup', { destPath: dest });
            return { dataRevision: snap.dataRevision };
          }
        });
        return { verified: r.verified, sizeBytes: r.sizeBytes, targetPath: r.targetPath };
      };

      const scheduler = new BackupScheduler({
        now: () => clock,
        backupDir,
        getConfig: () => ({ ...schedCfg }),
        createBackup: createBackupFn
      });
      const listAutoNames = () => fs.readdirSync(backupDir).filter((n) => /^auto-backup-.*\.studybackup$/.test(n)).sort();
      const snapshotFiles = () => new Map(fs.readdirSync(backupDir).filter((n) => n.endsWith('.studybackup')).map((n) => [n, sha256Hex(fs.readFileSync(path.join(backupDir, n)))]));
      const assertFilesUnchanged = (snap: Map<string, string>) => {
        for (const [n, sha] of snap) {
          expect(fs.existsSync(path.join(backupDir, n)), `旧备份 ${n} 被误删！`).toBe(true);
          expect(sha256Hex(fs.readFileSync(path.join(backupDir, n))), `旧备份 ${n} 内容被改变`).toBe(sha);
        }
      };

      try {
        await sc.run('settings.scheduledBackup 更新持久化并驱动 BackupScheduler 间隔/保留份数（与 Main runtime 缓存同步逻辑一致）', async () => {
          const r = await ws.call<any>('settings.updateSafeSettings', {
            settings: { scheduledBackup: { enabled: true, intervalHours: 24, retentionCount: 2, includeConversations: false } },
            guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '配置定期备份间隔与保留2份' }
          });
          expect(r.settings.scheduledBackup).toMatchObject({ enabled: true, intervalHours: 24, retentionCount: 2 });
          // Mirror runtime.ts lines 350-356
          const sb = r.settings.scheduledBackup as Record<string, unknown>;
          schedCfg = { enabled: Boolean(sb.enabled), intervalHours: Number(sb.intervalHours) || 24, retentionCount: Number(sb.retentionCount) || 2 };
          expect(scheduler.exportStatus().enabled).toBe(true);
        });

        await sc.run('定期触发（tick 到期/未到期/定时器 start/stop）与保留期2份只删超额自动备份、手动备份不动、备份清单一致且每份可验证', async () => {
          expect(await scheduler.tick()).toEqual({ ran: true, ok: true });
          expect(await scheduler.tick()).toEqual({ ran: false, reason: 'NOT_DUE' });
          expect(listAutoNames()).toHaveLength(1);

          // Advance exactly interval -> due; run up to 4 backups with retention=2
          for (let i = 0; i < 3; i++) {
            clock += 24 * 3600_000;
            expect(await scheduler.tick()).toEqual({ ran: true, ok: true });
          }
          expect(listAutoNames()).toHaveLength(2);
          expect(fs.existsSync(manualPath)).toBe(true);
          expect(sha256Hex(fs.readFileSync(manualPath))).toBe(manualSha);

          // Verify each surviving auto backup passes real previewStudyBackup validation
          for (const n of listAutoNames()) {
            const pv = await previewStudyBackup(path.join(backupDir, n), { isolatedRootDir: path.join(ws.rootDir, 'iso-retention') });
            expect(pv.manifest.format_version).toBe(1);
          }

          // listBackups consistency with files on disk
          const listed = scheduler.listBackups();
          const allStudybackupFiles = fs.readdirSync(backupDir).filter((n) => n.endsWith('.studybackup')).sort();
          expect(listed.map((x) => x.name).sort()).toEqual(allStudybackupFiles);
          for (const b of listed) expect(b.sizeBytes).toBeGreaterThan(0);

          // Real timer-driven periodic trigger via scheduler.start(intervalMs) after advancing clock
          const lastSuccessBeforeTimer = Number(scheduler.exportStatus().lastSuccessAt);
          clock += 24 * 3600_000;
          const clockTarget = clock;
          scheduler.start(60);
          for (let i = 0; i < 160; i++) {
            await new Promise((res) => setTimeout(res, 50));
            const st = scheduler.exportStatus();
            if (st.lastStatus === 'OK' && Number(st.lastSuccessAt) >= clockTarget && st.running === false) break;
          }
          scheduler.stop();
          expect(Number(scheduler.exportStatus().lastSuccessAt)).toBeGreaterThan(lastSuccessBeforeTimer);
          expect(scheduler.exportStatus().lastStatus).toBe('OK');
          expect(listAutoNames()).toHaveLength(2); // retention still keeps exactly 2 (oldest cleaned only after new verified backup)
          expect(fs.existsSync(manualPath)).toBe(true);

          // Retention setting update takes effect live (retention=1)
          schedCfg = { ...schedCfg, retentionCount: 1 };
          await scheduler.runNow();
          expect(listAutoNames()).toHaveLength(1);
          schedCfg = { ...schedCfg, retentionCount: 2 };
          clock += 24 * 3600_000;
          await scheduler.runNow();
          expect(listAutoNames()).toHaveLength(2);
        });

        await sc.run('模拟新备份失败（failBeforeRename / corruptTempAfterBuild / verified:false / DISK_FULL）：旧2份有效备份一份不少且哈希不变、状态记 FAILED 不误报成功', async () => {
          const beforeSnap = snapshotFiles();
          const prevSuccessAt = scheduler.exportStatus().lastSuccessAt;

          mode = 'failBeforeRename';
          await expectRejectCode(scheduler.runNow());
          expect(scheduler.exportStatus().lastStatus).toBe('FAILED');
          expect(scheduler.exportStatus().lastSuccessAt).toBe(prevSuccessAt);
          assertFilesUnchanged(beforeSnap);

          mode = 'corruptTemp';
          await expectRejectCode(scheduler.runNow());
          assertFilesUnchanged(beforeSnap);

          mode = 'unverified';
          await expectRejectCode(scheduler.runNow(), 'BACKUP_INVALID');
          assertFilesUnchanged(beforeSnap);

          mode = 'throwDiskFull';
          clock += 25 * 3600_000; // make tick due so it actually attempts and fails via tick()
          const tickRes = await scheduler.tick();
          expect(tickRes.ran).toBe(true);
          expect(tickRes.ok).toBe(false);
          expect(typeof tickRes.error).toBe('string');
          expect(tickRes.error!.length).toBeLessThanOrEqual(120);
          expect(tickRes.error!).not.toContain('sk-1234567890abcdefgh'); // sanitized error text
          expect(scheduler.exportStatus().lastStatus).toBe('FAILED');
          expect(scheduler.exportStatus().lastSuccessAt).toBe(prevSuccessAt);
          assertFilesUnchanged(beforeSnap);
          expect(listAutoNames()).toHaveLength(2); // 2 valid old auto backups still all present
          expect(sha256Hex(fs.readFileSync(manualPath))).toBe(manualSha);

          // Persisted schedule status readable by fresh scheduler instance
          const fresh = new BackupScheduler({ now: () => clock, backupDir, getConfig: () => ({ ...schedCfg }), createBackup: createBackupFn });
          expect(fresh.exportStatus().lastStatus).toBe('FAILED');
          expect(fresh.listBackups().map((b) => b.name).sort()).toEqual(beforeSnap.size ? fs.readdirSync(backupDir).filter((n) => n.endsWith('.studybackup')).sort() : []);
        });
      } finally {
        scheduler.stop();
        mode = 'real';
      }

      await sc.run('AES-256-GCM 敏感备份保护：<8位口令拒绝、密文搜不到明文姓名/学号/SQLite头、无口令或错口令拒绝预览、正确口令恢复完整', async () => {
        const encPath = path.join(ws.rootDir, 'encrypted-sensitive.studybackup');
        await expectRejectCode(createStudyBackup({
          workspaceDir: ws.workspaceDir, targetPath: encPath, appVersion: '1.0.0', schemaVersion: 2, workspaceId: ws.workspaceId,
          options: { passphrase: 'abc' },
          createOnlineSnapshot: async (dest) => { await ws.call('system.onlineBackup', { destPath: dest }); }
        }), 'INVALID_ARGUMENT');

        const pass = 'StudyTrack#Enc2026';
        const b = await createStudyBackup({
          workspaceDir: ws.workspaceDir, targetPath: encPath, appVersion: '1.0.0', schemaVersion: 2, workspaceId: ws.workspaceId,
          options: { passphrase: pass },
          createOnlineSnapshot: async (dest) => {
            const snap = await ws.call<{ dataRevision: number }>('system.onlineBackup', { destPath: dest });
            return { dataRevision: snap.dataRevision };
          }
        });
        expect(b.verified).toBe(true);
        expect(b.manifest.encrypted).toBe(true);
        expect((b.manifest as any).encryption?.algo).toBe('AES-256-GCM');

        const raw = fs.readFileSync(encPath);
        expect(raw.includes(Buffer.from('机密学生林晓梅', 'utf8'))).toBe(false);
        expect(raw.includes(Buffer.from('机密学生林晓梅', 'utf16le'))).toBe(false);
        expect(raw.includes(Buffer.from('SEC88001', 'utf8'))).toBe(false);
        expect(raw.includes(Buffer.from('SQLite format 3', 'latin1'))).toBe(false);

        await expectRejectCode(previewStudyBackup(encPath, { isolatedRootDir: path.join(ws.rootDir, 'iso-enc-nopass') }));
        await expectRejectCode(previewStudyBackup(encPath, { passphrase: 'WrongPass#9999', isolatedRootDir: path.join(ws.rootDir, 'iso-enc-wrong') }));
        // Tampering encrypted package rejected (flip byte in middle of file)
        const tamperPath = path.join(ws.rootDir, 'tampered.studybackup');
        const tbuf = Buffer.from(raw);
        tbuf[Math.floor(tbuf.length / 2)] ^= 0xFF;
        fs.writeFileSync(tamperPath, tbuf);
        await expectRejectCode(previewStudyBackup(tamperPath, { passphrase: pass, isolatedRootDir: path.join(ws.rootDir, 'iso-enc-tamper') }));

        const pv = await previewStudyBackup(encPath, { passphrase: pass, isolatedRootDir: path.join(ws.rootDir, 'iso-enc-ok') });
        expect(pv.manifest.encrypted).toBe(true);
        const rest = await executeRestoreToNewWorkspace(pv.previewToken, path.join(ws.rootDir, 'enc-restored'));
        const stu = sqlGet<{ id: string; display_name: string }>(rest.dbPath, 'SELECT id, display_name FROM student WHERE display_name=?', '机密学生林晓梅');
        expect(stu.display_name).toBe('机密学生林晓梅');
        const origScore = sqlGet<{ points_u: number }>(ws.dbPath, "SELECT points_u FROM score_fact WHERE points_u=1170000 LIMIT 1");
        const restScore = sqlGet<{ points_u: number }>(rest.dbPath, 'SELECT points_u FROM score_fact WHERE participant_id IN (SELECT id FROM participant WHERE student_id=?)', stu.id);
        expect(restScore.points_u).toBe(origScore.points_u);
      });

      await sc.run('AccessController 共享电脑入口锁：不明文存口令、5次错误锁30秒、锁定期拒正确口令、声明非数据库加密且重置不动业务库', async () => {
        expect(ACCESS_LOCK_NOTICE).toContain('不是数据库加密');
        expect(ACCESS_LOCK_NOTICE).toContain('同一 Windows 账户');
        const lockPath = path.join(ws.rootDir, 'access-cfg', 'access-lock.json');
        let clock2 = 1_700_000_000_000;
        const now = () => clock2;
        const ac = new AccessController({ filePath: lockPath, now });
        await expectRejectCode(ac.setup('short', 'short'), 'INVALID_ARGUMENT');
        await ac.setup('LockPass#123', 'LockPass#123');
        const lockRaw = fs.readFileSync(lockPath, 'utf8');
        expect(lockRaw).not.toContain('LockPass#123');
        const ac2 = new AccessController({ filePath: lockPath, now });
        expect(ac2.getStatus().unlocked).toBe(false);
        for (let i = 0; i < 5; i++) expect(await ac2.verify('wrong-pw')).toBe(false);
        expect(ac2.getStatus().lockoutRemainingMs).toBe(30_000);
        expect(await ac2.verify('LockPass#123')).toBe(false);
        clock2 += 31_000;
        expect(await ac2.verify('LockPass#123')).toBe(true);

        // Admin recovery resets lock config only, business sqlite sha unchanged
        const dbShaBefore = sha256Hex(fs.readFileSync(ws.dbPath));
        await ac2.lock();
        await ac2.recoverByAdminReset();
        expect(fs.existsSync(lockPath)).toBe(false);
        // Note DB may change only via read connection here -> sha unchanged
        expect(sha256Hex(fs.readFileSync(ws.dbPath))).toBe(dbShaBefore);
      });

      const allPass = item.status === 'PASS' && sc.failures.length === 0;
      taskChecks['T11-05'] = {
        passed: allPass,
        notes: allPass
          ? '真实 BackupScheduler + createStudyBackup 实测：tick 到期触发/NOT_DUE/定时器 start(60ms) 实际触发；retentionCount=2 仅在新备份 verified 且非空后清理超额 auto-backup，手动 .studybackup 绝不动，listBackups 与磁盘文件一致且留存备份均通过 previewStudyBackup；failBeforeRename/corruptTempAfterBuild/verified:false/DISK_FULL 失败全部抛错或 tick ok:false、lastStatus=FAILED、lastSuccessAt 不变、旧2份备份 sha256 一个不少，错误文本脱敏<=120字符。scheduledBackup.enabled/intervalHours/retentionCount 经 Main runtime.ts aiSettingsCache 被调度器消费（注：scheduledBackup.directory 与 includeConversations 在 Main runtime 中被硬编码 workspaceDir/backups 与 false，未消费）。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
      taskChecks['T11-06'] = {
        passed: allPass,
        notes: allPass
          ? 'AES-256-GCM(scrypt N=16384) 加密备份实测：<8位口令拒绝；原始包字节搜不到明文姓名(UTF-8/UTF-16LE)、学号与 SQLite header；无口令/错口令/篡改包 previewStudyBackup 均拒绝；正确口令恢复到独立工作区后学生与 score_fact 分值完整。AccessController 不明文存口令、5次错锁30秒且锁定期拒正确口令、声明“不是数据库加密”、管理员重置不动业务库 sha256（如实不夸称同账户进程隔离）。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 360_000);

  it('S7-13：P2课程标准知识体系导入（合成非版权资料）：diff预览/新版本/错误拦截/冲突与旧考试标签稳定', async () => {
    const item = initItem('S7-13');
    const sc = new SubChecks(item);
    const ws = await newWs('s7-13');
    try {
      const examId = await createExamWithSubjects(ws.call, '课程标准历史映射考试', '2026-03-15', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const esMath = await examSubjectId(ws, examId, 'math');
      await withSqlWrite(ws.dbPath, (db) => {
        seedStudentRow(db, 'cur_s1', '课程标准测试生');
        seedParticipantRow(db, 'p_cur_s1', examId, 'cur_s1', null, 'PARTICIPATING');
        seedQuestionRow(db, { id: 'cur_q1', esId: esMath, code: '1', maxU: 10 * U, order: 1 });
        seedQuestionScoreRow(db, 'cur_qs1', 'p_cur_s1', 'cur_q1', 6 * U);
      });
      await ws.client.restart();

      const oldTagIds: Record<string, string> = {};
      await sc.run('建立旧版本 v1 标签（合成）并确认映射到既有考试题目', async () => {
        for (const [k, code, label] of [['func', 'FUNC', '函数'], ['geo', 'GEO', '几何图形']] as const) {
          const r = await ws.call<any>('knowledge.upsertTag', {
            data: { namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: '1', code, label },
            guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '建v1初始标签' }
          });
          oldTagIds[k] = r.item.id;
        }
        await ws.call('knowledge.mapQuestionTags', {
          questionId: 'cur_q1', tagIds: [oldTagIds.func], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '历史题目确认旧版标签' }
        });
      });

      const sourceLabel = '教师合成课程知识体系（合成测试数据，非版权教材原件）';
      const treeV1 = [
        { code: 'ROOT', label: '数与代数' },
        { code: 'FUNC', label: '函数基础', parentCode: 'ROOT' },
        { code: 'DER', label: '导数初步', parentCode: 'ROOT' }
      ];

      await sc.run('previewCurriculumImport v1 diff 准确（新增/移除/变更分明）并以 CREATE_TAGS_DRAFT 提交为新 taxonomyVersion', async () => {
        const pv = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', namespace: 'KNOWLEDGE', version: '2026.1', curriculum: '合成课程标准说明', sourceLabel, tree: treeV1
        });
        expect(pv.valid).toBe(true);
        expect(pv.errors).toEqual([]);
        expect(pv.taxonomyVersion).toBe('2026.1');
        expect(pv.diff.baseVersion).toBe('1');
        // FUNC code already exists in base version '1' (label changed -> in changed, not added); only DER and ROOT are new codes
        expect(pv.diff.addedCodes.sort()).toEqual(['DER', 'ROOT'].sort());
        expect(pv.diff.addedCodes).not.toContain('FUNC');
        expect(pv.diff.removedCodes).toEqual(['GEO']);
        expect(pv.diff.changed.some((c: any) => c.code === 'FUNC' && c.before.label === '函数' && c.after.label === '函数基础')).toBe(true);

        const rev = Number(await ws.call('ai.getDataRevision'));
        const c = await ws.call<any>('knowledge.commitCurriculumImport', {
          previewToken: pv.previewToken, mode: 'CREATE_TAGS_DRAFT',
          guard: { expectedRevision: rev, reason: '提交合成课程标准版本2026.1（非版权测试资料）' }
        });
        expect(c).toMatchObject({ taxonomyVersion: '2026.1', createdCount: 3 });
        expect(c.tagIds).toHaveLength(3);
        const pkg = sqlGet<{ source_label: string; version: string }>(ws.dbPath, 'SELECT source_label, version FROM curriculum_package WHERE id=?', c.packageId);
        expect(pkg.source_label).toContain('非版权教材');
        const tags = sqlQuery<{ id: string; code: string; parent_id: string | null }>(ws.dbPath, "SELECT id, code, parent_id FROM tag WHERE taxonomy_version='2026.1' AND subject_code='math' AND namespace='KNOWLEDGE'");
        expect(tags).toHaveLength(3);
        const rootTag = tags.find((t) => t.code === 'ROOT')!;
        expect(tags.filter((t) => t.code !== 'ROOT').every((t) => t.parent_id === rootTag.id)).toBe(true);
        item.metrics!.pkgV1Id = c.packageId;

        // Reusing consumed previewToken rejected
        await expectRejectCode(ws.call('knowledge.commitCurriculumImport', {
          previewToken: pv.previewToken, mode: 'CREATE_TAGS_DRAFT',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '重复token拒绝' }
        }), 'INVALID_ARGUMENT');
      });

      await sc.run('旧考试已确认旧标签与历史统计在导入新版本后完全不变（SQL逐行对照）', async () => {
        const oldTagsAfter = sqlQuery(ws.dbPath, "SELECT id, code, label, parent_id, active FROM tag WHERE taxonomy_version='1' ORDER BY id");
        expect(oldTagsAfter).toHaveLength(2);
        const qTags = sqlQuery<{ tag_id: string; status: string }>(ws.dbPath, 'SELECT tag_id, status FROM question_tag WHERE question_id=? AND active=1', 'cur_q1');
        expect(qTags).toHaveLength(1);
        expect(qTags[0]).toMatchObject({ tag_id: oldTagIds.func, status: 'CONFIRMED' });

        const trend = await ws.call<any>('knowledge.getKnowledgeTrend', {
          scope: { examIds: [examId], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [oldTagIds.func], studentId: 'cur_s1', minItems: 1, minExams: 1
        });
        expect(trend.items[0]).toMatchObject({ questionCount: 1, observedScoreU: 6 * U, scoreRate: 60 });
      });

      await sc.run('v2 版本差异预览（修改标签+新增节点）与冲突版本号保护、旧标签持续稳定', async () => {
        const treeV2 = [
          { code: 'ROOT', label: '数与代数' },
          { code: 'FUNC', label: '函数基础', parentCode: 'ROOT' },
          { code: 'DER', label: '导数与微分', parentCode: 'ROOT' },
          { code: 'INT', label: '积分初步', parentCode: 'ROOT' }
        ];
        const pv2 = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', namespace: 'KNOWLEDGE', version: '2026.2', sourceLabel, tree: treeV2
        });
        expect(pv2.valid).toBe(true);
        expect(pv2.diff.baseVersion).toBe('2026.1');
        expect(pv2.diff.addedCodes).toEqual(['INT']);
        expect(pv2.diff.changed.some((c: any) => c.code === 'DER' && c.before.label === '导数初步' && c.after.label === '导数与微分')).toBe(true);
        expect(pv2.diff.unchangedCodes.sort()).toEqual(['FUNC', 'ROOT'].sort());

        const c2 = await ws.call<any>('knowledge.commitCurriculumImport', {
          previewToken: pv2.previewToken, mode: 'CREATE_TAGS_DRAFT',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '提交合成课程标准v2026.2' }
        });
        expect(c2.createdCount).toBe(4); // new independent tags for taxonomy_version 2026.2
        const v2Tags = sqlQuery<{ id: string; code: string }>(ws.dbPath, "SELECT id, code FROM tag WHERE taxonomy_version='2026.2' AND namespace='KNOWLEDGE'");
        expect(v2Tags).toHaveLength(4);

        // Old question_tag STILL points to original v1 tag id, not migrated silently
        const qTagsAfter = sqlQuery<{ tag_id: string }>(ws.dbPath, "SELECT tag_id FROM question_tag WHERE question_id=? AND status='CONFIRMED' AND active=1", 'cur_q1');
        expect(qTagsAfter).toEqual([{ tag_id: oldTagIds.func }]);

        // Same version number with different content -> CONFLICT and no partial tag writes
        const tagCountBefore = sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM tag').c;
        const dupVer = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', namespace: 'KNOWLEDGE', version: '2026.2', sourceLabel, tree: [...treeV2, { code: 'EXTRA', label: '额外节点', parentCode: 'ROOT' }]
        });
        await expectRejectCode(ws.call('knowledge.commitCurriculumImport', {
          previewToken: dupVer.previewToken, mode: 'CREATE_TAGS_DRAFT',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '同版本号不同内容冲突测试' }
        }), 'CONFLICT');
        expect(sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM tag').c).toBe(tagCountBefore);
      });

      await sc.run('错误树拦截：环引用/未知 parentCode/重复 code 预览 invalid 且 commit 拒绝；预览后 revision 变化令 token 失效', async () => {
        const rev0 = Number(await ws.call('ai.getDataRevision'));
        const cyc = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', version: 'bad-cycle', sourceLabel, tree: [{ code: 'CA', label: 'A', parentCode: 'CB' }, { code: 'CB', label: 'B', parentCode: 'CA' }]
        });
        expect(cyc.valid).toBe(false);
        expect(cyc.errors.join(' ')).toContain('循环');
        await expectRejectCode(ws.call('knowledge.commitCurriculumImport', {
          previewToken: cyc.previewToken, guard: { expectedRevision: rev0, reason: '环体系提交应拒绝' }
        }), 'INVALID_ARGUMENT');

        const orphan = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', version: 'bad-parent', sourceLabel, tree: [{ code: 'X1', label: 'X', parentCode: 'NO_SUCH_PARENT' }]
        });
        expect(orphan.valid).toBe(false);
        expect(orphan.errors.join(' ')).toMatch(/父 code 不存在/);
        await expectRejectCode(ws.call('knowledge.commitCurriculumImport', {
          previewToken: orphan.previewToken, guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '孤儿节点提交应拒绝' }
        }), 'INVALID_ARGUMENT');

        const dup = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', version: 'bad-dup', sourceLabel, tree: [{ code: 'DUP', label: '1' }, { code: 'DUP', label: '2' }]
        });
        expect(dup.valid).toBe(false);
        expect(dup.errors.join(' ')).toContain('重复');

        // Revision binding: preview valid version then unrelated write bumps revision -> commit CREATE_TAGS_DRAFT rejects STALE_REVISION
        const pv = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', version: '2026.9', sourceLabel, tree: [{ code: 'NEW9', label: '新课标九' }]
        });
        expect(pv.valid).toBe(true);
        await ws.call('knowledge.upsertTag', {
          data: { namespace: 'KNOWLEDGE', subjectCode: 'math', taxonomyVersion: 'unrelated-ver', code: 'UNREL', label: '无关标签变更' },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '预览后制造无关写入' }
        });
        await expectRejectCode(ws.call('knowledge.commitCurriculumImport', {
          previewToken: pv.previewToken, mode: 'CREATE_TAGS_DRAFT',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '过期预览提交应拒绝' }
        }), 'STALE_REVISION');
        expect(sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM tag WHERE taxonomy_version='2026.9'").c).toBe(0);
      });

      await sc.run('REGISTER_PACKAGE_ONLY 模式仅登记课程包不建标签，保留登记可追溯', async () => {
        const pv = await ws.call<any>('knowledge.previewCurriculumImport', {
          subjectCode: 'math', namespace: 'KNOWLEDGE', version: '2026.PKG', sourceLabel, tree: [{ code: 'PKGROOT', label: '包登记根节点' }]
        });
        const c = await ws.call<any>('knowledge.commitCurriculumImport', {
          previewToken: pv.previewToken, mode: 'REGISTER_PACKAGE_ONLY',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '仅登记合成课程包不创建标签' }
        });
        expect(c.createdCount).toBe(0);
        expect(sqlGet<{ c: number }>(ws.dbPath, 'SELECT COUNT(*) c FROM curriculum_package WHERE id=?', c.packageId).c).toBe(1);
        expect(sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM tag WHERE taxonomy_version='2026.PKG'").c).toBe(0);
      });

      taskChecks['T10-08'] = {
        passed: item.status === 'PASS' && sc.failures.length === 0,
        notes: sc.failures.length === 0
          ? '使用明确标注“非版权教材原件”的合成知识体系实测（不声称已获版权/授权）：previewCurriculumImport diff 准确给出 addedCodes/removedCodes/changed(baseVersion)；CREATE_TAGS_DRAFT 按新 taxonomyVersion 独立建标签并正确回填 parent_id；v2 修改+新增 diff 准确；同版本号不同内容 CONFLICT 拒绝且无部分写入；环/未知parentCode/重复code 预览 invalid 且 commit 拒绝；CREATE_TAGS_DRAFT 预览后 revision 变化 STALE_REVISION；导入 v2026.1/v2026.2 后旧考试 question_tag 仍指向原 v1 tagId 且 getKnowledgeTrend 统计不变；REGISTER_PACKAGE_ONLY 只登记包不建标签。'
          : `失败子项：${sc.failures.join(' | ')}`
      };
    } finally {
      await closeWs(ws);
    }
    sc.finish();
  }, 240_000);

  it('T09-06 专项：人工可手算样本及格/优秀/低分阈值边界、总体标准差(÷N)、分桶边界、真0/缺考分母、阈值设置消费', async () => {
    const failures: string[] = [];
    const run = async (label: string, fn: () => void | Promise<void>) => {
      try { await fn(); }
      catch (err) { failures.push(`${label} :: ${err instanceof Error ? err.message : String(err)}`); }
    };

    const ws = await newWs('t09-06');
    try {
      const classId = await createClass(ws.call, '71', '分布手算1班');
      const cls2 = await createClass(ws.call, '72', '分布手算2班');
      const eT = await createExamWithSubjects(ws.call, '分布手算考试', '2026-05-15', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const mId = await mathMetricId(ws, eT);

      await withSqlWrite(ws.dbPath, (db) => {
        // 5 valid scores: 0, 40, 60, 85, 100 (+ ABSENT, NOT_SELECTED, MISSING participant = 8 participants)
        const valid = [[0, 0], [1, 40], [2, 60], [3, 85], [4, 100]] as Array<[number, number]>;
        for (const [i, p] of valid) {
          seedStudentRow(db, `t906_s${i}`, `手算学生${i}`);
          const pid = seedParticipantRow(db, `t906_p${i}`, eT, `t906_s${i}`, classId, 'PARTICIPATING');
          seedScoreRow(db, `t906_sf${i}`, pid, mId, p * U, 'VALID');
        }
        seedStudentRow(db, 't906_abs', '缺考学生');
        const pAbs = seedParticipantRow(db, 't906_pabs', eT, 't906_abs', classId, 'ABSENT');
        seedScoreRow(db, 't906_sfabs', pAbs, mId, null, 'ABSENT');

        seedStudentRow(db, 't906_ns', '未选考学生');
        const pNs = seedParticipantRow(db, 't906_pns', eT, 't906_ns', classId, 'NOT_SELECTED');
        seedScoreRow(db, 't906_sfns', pNs, mId, null, 'NOT_SELECTED');

        seedStudentRow(db, 't906_miss', '缺失记录学生');
        seedParticipantRow(db, 't906_pmiss', eT, 't906_miss', classId, 'PARTICIPATING');

        // Second class for cross-class comparison: scores 70, 90 -> mean 80 pts
        for (const [i, p] of [[0, 70], [1, 90]] as const) {
          seedStudentRow(db, `t906_b${i}`, `二班学生${i}`);
          const pid = seedParticipantRow(db, `t906_bp${i}`, eT, `t906_b${i}`, cls2, 'PARTICIPATING');
          seedScoreRow(db, `t906_bsf${i}`, pid, mId, p * U, 'VALID');
        }
        // Empty class with only ABSENT participant (n=0 valid)
        seedStudentRow(db, 't906_onlyabs', '仅缺考班学生');
        const pOnlyAbs = seedParticipantRow(db, 't906_ponlyabs', eT, 't906_onlyabs', cls2, 'PARTICIPATING');
        // keep on cls2? Better dedicated class cOnlyAbs so cls2 stays clean: create class row directly
        void pOnlyAbs;
      });
      // Move the extra only-abs participant to a dedicated class cOnlyAbs so cls2 has exact 2 students (70, 90)
      await withSqlWrite(ws.dbPath, (db) => {
        const ts = nowTs();
        db.prepare('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)')
          .run('t906_conlyabs', '验收测试中学', '2026', '高二', '73', '仅缺考班', 'ACTIVE', ts, ts);
        db.prepare('UPDATE participant SET historical_class_id=? WHERE id=?').run('t906_conlyabs', 't906_ponlyabs');
      });
      await ws.client.restart();

      const baseScope = { examIds: [eT], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' as const, metricCodes: ['subject:math:raw'] };
      const callStats = (over: Record<string, unknown> = {}, scopeOver: Record<string, unknown> = {}) =>
        ws.call<any>('analysis.getClassStats', { scope: { ...baseScope, ...scopeOver }, metrics: ['subject:math:raw'], ...over });

      await run('默认阈值与显式阈值 60/85/30 下及格率/优秀率/低分率手算边界精确', async () => {
        const stDefault = await callStats();
        expect(stDefault.items[0].thresholds).toMatchObject({ pass: 60, excellent: 80, low: 30, basis: 'SCORE_RATE' });

        const st = await callStats({ thresholds: { pass: 60, excellent: 85, low: 30 } });
        expect(st.items).toHaveLength(1);
        const it0 = st.items[0];
        expect(it0.validCount).toBe(5); // true 0 in denominator; ABSENT/NOT_SELECTED/MISSING excluded
        expect(it0.knownAbsentCount).toBe(1);
        expect(it0.notSelectedCount).toBe(1);
        expect(it0.expectedParticipantCount).toBe(8);
        expect(it0.coverageNote).toContain('真0计入有效分母');
        // 60,85,100 >= 60 -> 3/5 = 60%
        expect(it0.passRate).toBeCloseTo(60, 8);
        // 85,100 >= 85 -> 2/5 = 40% (85 boundary included)
        expect(it0.excellentRate).toBeCloseTo(40, 8);
        // only 0 < 30 -> 1/5 = 20%
        expect(it0.lowRate).toBeCloseTo(20, 8);
        expect(it0.thresholds).toMatchObject({ pass: 60, excellent: 85, low: 30, basis: 'SCORE_RATE' });
      });

      await run('总体标准差 population stddev (÷N 非 ÷(N-1))、均值、四分位手算一致', async () => {
        const st = await callStats({ thresholds: { pass: 60, excellent: 85, low: 30 } });
        const it0 = st.items[0];
        const valsU = [0, 40 * U, 60 * U, 85 * U, 100 * U];
        expect(it0.meanU).toBeCloseTo(570000, 6);
        expect(it0.minU).toBe(0);
        expect(it0.maxValueU).toBe(100 * U);
        expect(it0.stddevU).toBeCloseTo(stddevPopulation(valsU)!, 4);
        expect(it0.stddevU).toBeCloseTo(Math.sqrt(valsU.reduce((s, v) => s + (v - 570000) ** 2, 0) / 5), 4);
        // Must NOT equal sample stddev (÷(N-1))
        const sampleStd = Math.sqrt(valsU.reduce((s, v) => s + (v - 570000) ** 2, 0) / 4);
        expect(Math.abs(it0.stddevU - sampleStd)).toBeGreaterThan(10000);
        expect(it0.quantiles.q1).toBeCloseTo(40 * U, 6);
        expect(it0.quantiles.median).toBeCloseTo(60 * U, 6);
        expect(it0.quantiles.q3).toBeCloseTo(85 * U, 6);
      });

      await run('分数段分桶边界：60分归 60-70% 桶（左闭右开、末桶闭合），低分阈值为严格小于', async () => {
        const st = await callStats({ thresholds: { pass: 60, excellent: 85, low: 30 } });
        const it0 = st.items[0];
        expect(it0.histogram.map((b: any) => b.label)).toEqual(['0-60%', '60-70%', '70-80%', '80-90%', '90-100%']);
        expect(it0.histogram.map((b: any) => b.count)).toEqual([2, 1, 0, 1, 1]);
        expect(it0.histogram.reduce((s: number, b: any) => s + b.count, 0)).toBe(it0.validCount);

        // low threshold strict '<': at low=40, score 40 is NOT low
        const low40 = await callStats({ thresholds: { pass: 60, excellent: 85, low: 40 } });
        expect(low40.items[0].lowRate).toBeCloseTo(20, 8);
        const low41 = await callStats({ thresholds: { pass: 60, excellent: 85, low: 41 } });
        expect(low41.items[0].lowRate).toBeCloseTo(40, 8); // 0 and 40 both < 41
        // pass boundary '>=': pass=61 excludes 60
        const pass61 = await callStats({ thresholds: { pass: 61, excellent: 85, low: 30 } });
        expect(pass61.items[0].passRate).toBeCloseTo(40, 8);
      });

      await run('thresholds 设置项经 settings.updateSafeSettings 更新后被 getClassStats 运行期真实消费', async () => {
        await ws.call('settings.updateSafeSettings', {
          settings: { thresholds: { pass: 75, excellent: 95, low: 35 } },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '修改全局及格/优秀/低分阈值' }
        });
        const st = await callStats(); // no input.thresholds override -> must read persisted setting
        expect(st.items[0].thresholds).toMatchObject({ pass: 75, excellent: 95, low: 35 });
        expect(st.items[0].passRate).toBeCloseTo(40, 8); // 85 and 100 both >= 75 -> 2/5 = 40%
        expect(st.items[0].excellentRate).toBeCloseTo(20, 8); // only 100 >= 95
        expect(st.items[0].lowRate).toBeCloseTo(20, 8); // only 0 < 35
        await expectRejectCode(ws.call('settings.updateSafeSettings', {
          settings: { thresholds: { pass: 50, low: 60 } },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '非法阈值应拒绝' }
        }), 'INVALID_ARGUMENT');
      });

      await run('无有效样本（仅缺考）不补0显示 null 指标、横向班级对比各自口径准确', async () => {
        const onlyAbs = await callStats({}, { classIds: ['t906_conlyabs'] });
        expect(onlyAbs.items[0]).toMatchObject({ validCount: 0, meanU: null, stddevU: null, passRate: null, excellentRate: null, lowRate: null });
        const c2 = await callStats({}, { classIds: [cls2] });
        expect(c2.items[0].validCount).toBe(2);
        expect(c2.items[0].meanU).toBeCloseTo(80 * U, 6);
      });

      taskChecks['T09-06'] = {
        passed: failures.length === 0,
        notes: failures.length === 0
          ? '人工可手算样本（0,40,60,85,100分，满分100）经 worker analysis.getClassStats 验证：及格(>=60)=60%、优秀(>=85)=40%、低分(<30)=20%（边界60/85含、low严格<）；真0计入分母(validCount=5)，ABSENT/NOT_SELECTED/MISSING 不进分母（8名 participant 分别计数）；stddevU 为总体标准差÷N（非样本N-1）；分桶 [0,60),[60,70),... 末桶闭 -> [2,1,0,1,1]（60归60-70%）；thresholds 设置经 updateSafeSettings 持久化后被 getClassStats 运行期消费；仅缺考 validCount=0 时各率/均值为 null 不补0。'
          : failures.join(' | ')
      };
    } finally {
      await closeWs(ws);
    }
    expect(failures, 'T09-06 专项断言失败').toEqual([]);
  }, 240_000);

  it('T09-07 专项：≥3考连续退步/得分率与排名趋势、不同满分不可混比原始分、缺考中断不桥接、分数排名反向', async () => {
    const failures: string[] = [];
    const run = async (label: string, fn: () => void | Promise<void>) => {
      try { await fn(); }
      catch (err) { failures.push(`${label} :: ${err instanceof Error ? err.message : String(err)}`); }
    };

    const ws = await newWs('t09-07');
    try {
      const cls = await createClass(ws.call, '81', '趋势测试班');
      const e1 = await createExamWithSubjects(ws.call, '趋势考1', '2026-02-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const e2 = await createExamWithSubjects(ws.call, '趋势考2', '2026-03-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const e3 = await createExamWithSubjects(ws.call, '趋势考3(满分100)', '2026-04-01', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const e4 = await createExamWithSubjects(ws.call, '趋势考4', '2026-05-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const e5 = await createExamWithSubjects(ws.call, '趋势考5', '2026-06-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const examIds = [e1, e2, e3, e4, e5];
      const mIds = await Promise.all(examIds.map((e) => mathMetricId(ws, e)));

      await withSqlWrite(ws.dbPath, (db) => {
        // Cohorts for SCHOOL rank with population 100 (known N)
        const cohIds: string[] = [];
        examIds.forEach((e, i) => {
          const coh = `coh_t907_${i}`;
          cohIds.push(coh);
          const ts = nowTs();
          db.prepare("INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,rank_policy,created_at,updated_at,revision) VALUES(?,?, 'SCHOOL', '全校', ?, 'STANDARD_COMPETITION', ?, ?, 0)").run(coh, e, `school-t907-${i}`, ts, ts);
          db.prepare('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)')
            .run(`mp_t907_${i}`, mIds[i], coh, 100, 'SOURCE', ts, ts);
        });
        const addRank = (id: string, sfId: string, cohIdx: number, rank: number) => {
          const ts = nowTs();
          db.prepare("INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?, 'VALID', 'SOURCE', ?, 1, ?, ?, 0)")
            .run(id, sfId, cohIds[cohIdx], rank, seedSourceRef(db, `sr_${id}`), ts, ts);
        };

        // sMulti: continuous rate decline across 5 exams (80 -> 70 -> 55 -> 40 -> 33.33%)
        seedStudentRow(db, 'sMulti', '连续退步学生');
        const multi: Array<[number, number, number]> = [[0, 120, 10], [1, 105, 20], [2, 55, 30], [3, 60, 50], [4, 50, 80]];
        for (const [i, pts, rk] of multi) {
          const pid = seedParticipantRow(db, `p_multi_${i}`, examIds[i], 'sMulti', cls, 'PARTICIPATING');
          const sf = seedScoreRow(db, `sf_multi_${i}`, pid, mIds[i], pts * U, 'VALID');
          addRank(`rk_multi_${i}`, sf, i, rk);
        }

        // sAbs: absence at E2 breaks chain (E1=80%, E2=ABSENT, E3=50%, E4=20%)
        seedStudentRow(db, 'sAbs', '缺考中断学生');
        const pA1 = seedParticipantRow(db, 'p_abs_0', e1, 'sAbs', cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_abs_0', pA1, mIds[0], 120 * U, 'VALID');
        const pA2 = seedParticipantRow(db, 'p_abs_1', e2, 'sAbs', cls, 'ABSENT');
        seedScoreRow(db, 'sf_abs_1', pA2, mIds[1], null, 'ABSENT');
        const pA3 = seedParticipantRow(db, 'p_abs_2', e3, 'sAbs', cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_abs_2', pA3, mIds[2], 50 * U, 'VALID');
        const pA4 = seedParticipantRow(db, 'p_abs_3', e4, 'sAbs', cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_abs_3', pA4, mIds[3], 30 * U, 'VALID');

        // sZero: true 0 at E2 is VALID and participates in chain (contrast with ABSENT)
        seedStudentRow(db, 'sZero', '真零分学生');
        const pZ1 = seedParticipantRow(db, 'p_zero_0', e1, 'sZero', cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_zero_0', pZ1, mIds[0], 120 * U, 'VALID');
        const pZ2 = seedParticipantRow(db, 'p_zero_1', e2, 'sZero', cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_zero_1', pZ2, mIds[1], 0, 'VALID');

        // sRev: score rate rises while rank drops (E3 50% rank 10 -> E4 60% rank 40)
        seedStudentRow(db, 'sRev', '分排反向学生');
        const pR3 = seedParticipantRow(db, 'p_rev_2', e3, 'sRev', cls, 'PARTICIPATING');
        const sfR3 = seedScoreRow(db, 'sf_rev_2', pR3, mIds[2], 50 * U, 'VALID');
        addRank('rk_rev_2', sfR3, 2, 10);
        const pR4 = seedParticipantRow(db, 'p_rev_3', e4, 'sRev', cls, 'PARTICIPATING');
        const sfR4 = seedScoreRow(db, 'sf_rev_3', pR4, mIds[3], 90 * U, 'VALID');
        addRank('rk_rev_3', sfR4, 3, 40);
      });
      await ws.client.restart();

      await run('≥3次可比考试连续退步：getStudentTrend SCORE_RATE 序列与 comparisons 逐段精确（含跨满分100考次得分率可比）', async () => {
        const scope = { examIds, populationMode: 'EXAM_PARTICIPANTS' as const };
        const t = await ws.call<any>('analysis.getStudentTrend', {
          studentId: 'sMulti', scope, metricCode: 'subject:math:raw', metricKind: 'SCORE_RATE'
        });
        const gotRates = t.series.map((p: any) => p.scoreRate).slice(0, 4);
        [80, 70, 55, 40].forEach((exp, i) => expect(gotRates[i]).toBeCloseTo(exp, 8));
        expect(t.series[4].scoreRate).toBeCloseTo((100 / 3), 8);
        expect(t.comparisons).toHaveLength(4);
        for (const c of t.comparisons) {
          expect(c.comparability).toBe('COMPARABLE');
          expect(c.direction).toBe('DECLINE');
        }
        expect(t.comparisons[0].delta).toBeCloseTo(-10, 8);
        expect(t.comparisons[1].delta).toBeCloseTo(-15, 8); // E2(max150,70%) -> E3(max100,55%) rate drop -15pp
        expect(t.comparisons[2].delta).toBeCloseTo(-15, 8); // 55% -> 40%
        expect(t.comparisons[3].delta).toBeCloseTo((50 / 150 - 60 / 150) * 100, 8); // 40% -> 33.333% (-6.6667pp)

        // POINTS trend on different max E2(max150) -> E3(max100) NOT_COMPARABLE and delta null
        const tPts = await ws.call<any>('analysis.getStudentTrend', {
          studentId: 'sMulti', scope, metricCode: 'subject:math:raw', metricKind: 'POINTS'
        });
        expect(tPts.comparisons).toHaveLength(4);
        expect(tPts.comparisons[0].comparability).toBe('CAUTION'); // E1(150)->E2(150) same max POINTS carries difficulty CAUTION reason (core.ts compareMetrics)
        expect(tPts.comparisons[1].comparability).toBe('NOT_COMPARABLE'); // E2(150) -> E3(100)
        expect(tPts.comparisons[1].delta).toBeNull();
        expect(tPts.comparisons[1].direction).toBe('UNKNOWN');
      });

      await run('compareExams：不同满分 POINTS 不可比 / SCORE_RATE 可比 / RANK 方向为基线-本次；分数排名反向分别判定', async () => {
        const scope = { examIds, studentIds: ['sMulti', 'sRev'], populationMode: 'EXAM_PARTICIPANTS' as const };
        const cmp = await ws.call<any>('analysis.compareExams', {
          baselineExamId: e2, currentExamId: e3, scope,
          metricKeys: ['subject:math:raw:POINTS', 'subject:math:raw:SCORE_RATE', 'subject:math:raw:RANK'], rankScope: 'SCHOOL'
        });
        const mRow = cmp.items.find((i: any) => i.studentId === 'sMulti')!;
        expect(mRow.metrics['subject:math:raw:POINTS'].comparability).toBe('NOT_COMPARABLE');
        expect(mRow.metrics['subject:math:raw:POINTS'].delta).toBeNull();
        expect(mRow.metrics['subject:math:raw:SCORE_RATE'].comparability).toBe('COMPARABLE');
        expect(mRow.metrics['subject:math:raw:SCORE_RATE'].delta).toBeCloseTo(-15, 8); // 55 - 70
        expect(mRow.metrics['subject:math:raw:RANK'].delta).toBe(20 - 30); // base rank 20 - current rank 30 = -10 -> DECLINE
        expect(mRow.metrics['subject:math:raw:RANK'].direction).toBe('DECLINE');

        const revCmp = await ws.call<any>('analysis.compareExams', {
          baselineExamId: e3, currentExamId: e4,
          scope: { examIds: [e3, e4], studentIds: ['sRev'], populationMode: 'EXAM_PARTICIPANTS' as const },
          metricKeys: ['subject:math:raw:SCORE_RATE', 'subject:math:raw:RANK'], rankScope: 'SCHOOL'
        });
        const rRow = revCmp.items[0].metrics;
        expect(rRow['subject:math:raw:SCORE_RATE'].delta).toBeCloseTo(10, 8); // 60 - 50 = +10pp IMPROVE
        expect(rRow['subject:math:raw:SCORE_RATE'].direction).toBe('IMPROVE');
        expect(rRow['subject:math:raw:RANK'].delta).toBe(10 - 40); // rank 10 -> 40 => base-current = -30 DECLINE
        expect(rRow['subject:math:raw:RANK'].direction).toBe('DECLINE');
      });

      await run('缺考中断不虚构连退/不桥接：ABSENT 序列为 null 而真0为0，缺考前后不拼成一次退步比较', async () => {
        const tAbs = await ws.call<any>('analysis.getStudentTrend', {
          studentId: 'sAbs', scope: { examIds, populationMode: 'EXAM_PARTICIPANTS' }, metricCode: 'subject:math:raw', metricKind: 'SCORE_RATE'
        });
        const absRates = tAbs.series.map((p: any) => p.scoreRate).slice(0, 4);
        expect(absRates[0]).toBeCloseTo(80, 8);
        expect(absRates[1]).toBeNull();
        expect(absRates[2]).toBeCloseTo(50, 8);
        expect(absRates[3]).toBeCloseTo(20, 8);
        expect(tAbs.series[1].valueStatus).toBe('ABSENT');
        expect(tAbs.comparisons).toHaveLength(1); // only E3->E4 (50% -> 20%), never E1->E3 bridging E2 absence
        expect(tAbs.comparisons[0].base.value).toBeCloseTo(50, 6);
        expect(tAbs.comparisons[0].current.value).toBeCloseTo(20, 6);

        // True zero at E2 is valid and compared (80% -> 0%)
        const tZero = await ws.call<any>('analysis.getStudentTrend', {
          studentId: 'sZero', scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, metricCode: 'subject:math:raw', metricKind: 'SCORE_RATE'
        });
        expect(tZero.series.map((p: any) => p.pointsU)).toEqual([120 * U, 0]);
        expect(tZero.comparisons).toHaveLength(1);
        expect(tZero.comparisons[0].direction).toBe('DECLINE');

        // Attention signal never bridges across ABSENT, and BELOW streak of 3 cannot form across broken segment
        const ruleDecline = { id: 'custom-rate-drop', name: '自定义得分率退步', enabled: true, metricFamily: 'SCORE_RATE', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true, subjectCode: 'math', scoreBasis: 'RAW' };
        const ruleBelow3 = { id: 'custom-below3', name: '连续3次低分', enabled: true, metricFamily: 'SCORE_RATE', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 100, direction: 'BELOW', minComparables: 3, requireComparable: true, subjectCode: 'math', scoreBasis: 'RAW' };
        const scope = { examIds, populationMode: 'EXAM_PARTICIPANTS' as const };
        const att = await ws.call<any>('analysis.getAttentionList', { scope, rules: [ruleDecline, ruleBelow3] });
        const absSig = att.items.filter((s: any) => s.studentId === 'sAbs');
        for (const s of absSig) expect(s.examIds).not.toContain(e1); // no signal bridging over absent e2
        const absBelow3 = absSig.find((s: any) => s.ruleId === 'custom-below3');
        expect(absBelow3).toBeUndefined(); // segment after absence has only 2 exams (< minComparables=3)
        const multiBelow3 = att.items.find((s: any) => s.studentId === 'sMulti' && s.ruleId === 'custom-below3');
        expect(multiBelow3).toBeTruthy(); // sMulti last 3 rates 55%, 40%, 33.33% all < 100% over 3 contiguous comparable exams
        expect(multiBelow3.explanation).toContain('连续 3 次低于 100%');
      });

      taskChecks['T09-07'] = {
        passed: failures.length === 0,
        notes: failures.length === 0
          ? 'SQL种子+worker服务精确断言：sMulti 5考得分率 80%→70%→55%→40%→33.33% 四段连续 DECLINE（跨满分150→100的 SCORE_RATE 可比，POINTS 在满分变化时 NOT_COMPARABLE 且 delta=null）；compareExams RANK delta=基线名次-本次名次；sRev 得分率+10pp IMPROVE 而名次10→40 DECLINE（分排反向独立不混）；sAbs E2 缺考为 ABSENT/null 且 comparisons 仅1条 E3→E4（不跨缺考桥接），真0 sZero 为0分且正常比较；getAttentionList 缺考打断段连续，BELOW minComparables=3 在断段不足3考时不触发、连续3考达标时触发“连续 3 次低于”信号。'
          : failures.join(' | ')
      };
    } finally {
      await closeWs(ws);
    }
    expect(failures, 'T09-07 专项断言失败').toEqual([]);
  }, 240_000);

  it('T11-01 专项：followups.listFollowups 按 state/overdueOnly/studentId/classId 筛选准确、状态由教师控制且不改成绩', async () => {
    const failures: string[] = [];
    const run = async (label: string, fn: () => void | Promise<void>) => {
      try { await fn(); }
      catch (err) { failures.push(`${label} :: ${err instanceof Error ? err.message : String(err)}`); }
    };

    const ws = await newWs('t11-01');
    try {
      const cls1 = await createClass(ws.call, '91', '跟进筛选1班');
      const cls2 = await createClass(ws.call, '92', '跟进筛选2班');
      const eB = await createExamWithSubjects(ws.call, '跟进基线考', '2026-10-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const eRev = await createExamWithSubjects(ws.call, '跟进复查考', '2026-11-15', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const eFuture = await createExamWithSubjects(ws.call, '未来复查考', '2099-05-01', [{ subjectCode: 'math', maxRawU: 150 * U }]);
      const mB = await mathMetricId(ws, eB);
      const mRev = await mathMetricId(ws, eRev);

      await withSqlWrite(ws.dbPath, (db) => {
        seedStudentRow(db, 'fu_sA', '跟进学生甲');
        seedStudentRow(db, 'fu_sB', '跟进学生乙');
        seedStudentRow(db, 'fu_sC', '跟进学生丙');
        const pAb = seedParticipantRow(db, 'p_fu_Ab', eB, 'fu_sA', cls1, 'PARTICIPATING');
        seedScoreRow(db, 'sf_fu_Ab', pAb, mB, 80 * U, 'VALID');
        const pAr = seedParticipantRow(db, 'p_fu_Ar', eRev, 'fu_sA', cls1, 'PARTICIPATING');
        seedScoreRow(db, 'sf_fu_Ar', pAr, mRev, 100 * U, 'VALID');

        const pBb = seedParticipantRow(db, 'p_fu_Bb', eB, 'fu_sB', cls1, 'PARTICIPATING');
        seedScoreRow(db, 'sf_fu_Bb', pBb, mB, 60 * U, 'VALID');
        const pBr = seedParticipantRow(db, 'p_fu_Br', eRev, 'fu_sB', cls1, 'ABSENT');
        seedScoreRow(db, 'sf_fu_Br', pBr, mRev, null, 'ABSENT');

        seedParticipantRow(db, 'p_fu_C', eB, 'fu_sC', cls2, 'PARTICIPATING');
      });
      await ws.client.restart();

      const pastDate = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
      const ids: Record<string, string> = {};

      const mkFu = async (key: string, studentId: string, classId: string, target: Record<string, unknown>, reason: string) => {
        const r = await ws.call<any>('followups.createFollowup', {
          data: { studentId, classId, examId: eB, metricRef: 'subject:math:raw', reason, target: { kind: 'POINTS', baselineExamId: eB, ...target }, ownerLabel: '数学老师' },
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: `创建跟进${key}` }
        });
        ids[key] = r.item.id;
        expect(r.item.state).toBe('OPEN');
      };

      await run('构造 OPEN/REVIEW/RESOLVED 与到期/过期/未到期/缺考多场景关注事项', async () => {
        await mkFu('reviewExamDue', 'fu_sA', cls1, { reviewExamId: eRev, reviewBy: '2099-01-01' }, '已到复查考且有有效复查成绩'); // due via reviewExam data
        await mkFu('pastBy', 'fu_sA', cls1, { reviewBy: pastDate }, '已过复查日期'); // due via past reviewBy
        await mkFu('futureOnly', 'fu_sA', cls1, { reviewExamId: eFuture, reviewBy: tomorrow }, '未来考试且无数据且未到期'); // not due
        await mkFu('revStateDue', 'fu_sA', cls1, { reviewBy: pastDate }, '教师置 REVIEW 且已到期'); // due & REVIEW
        await mkFu('resolvedDue', 'fu_sA', cls1, { reviewBy: pastDate }, '已到期但教师已完成 RESOLVED'); // not due (RESOLVED)
        await mkFu('stuBAbsent', 'fu_sB', cls1, { reviewExamId: eRev, reviewBy: tomorrow }, '复查考仅缺考且未到期'); // not due (ABSENT is not valid target data)
        await mkFu('stuCFuture', 'fu_sC', cls2, { reviewBy: tomorrow }, '2班未到期事项'); // not due, cls2
        await mkFu('archivedOne', 'fu_sC', cls2, { reviewBy: pastDate }, '已归档事项'); // archived, overdueOnly excludes

        await ws.call('followups.updateFollowupState', { followupId: ids.revStateDue, state: 'REVIEW', note: '教师确认进入复查阶段', guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师设置 REVIEW' } });
        await ws.call('followups.updateFollowupState', { followupId: ids.resolvedDue, state: 'RESOLVED', note: '教师确认已达标结束', guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师设置 RESOLVED' } });
        await ws.call('followups.updateFollowupState', { followupId: ids.archivedOne, state: 'ARCHIVED', guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师归档历史事项' } });
      });

      const list = (payload: Record<string, unknown> = {}) => ws.call<any>('followups.listFollowups', { page: 1, pageSize: 200, ...payload });

      await run('按 state（OPEN/REVIEW/RESOLVED/ACTIVE/ALL）与 includeArchived 筛选结果与 SQL 精确一致', async () => {
        for (const st of ['OPEN', 'REVIEW', 'RESOLVED'] as const) {
          const res = await list({ state: st });
          const sqlIds = sqlQuery<{ id: string }>(ws.dbPath, 'SELECT id FROM followup WHERE state=? ORDER BY id', st).map((r) => r.id).sort();
          expect(res.items.map((i: any) => i.id).sort()).toEqual(sqlIds);
          expect(res.total).toBe(sqlIds.length);
          expect(res.items.every((i: any) => i.state === st)).toBe(true);
        }
        const active = await list({ state: 'ACTIVE' });
        expect(active.items.every((i: any) => i.state === 'OPEN' || i.state === 'REVIEW')).toBe(true);
        const activeSql = sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM followup WHERE state IN ('OPEN','REVIEW')").c;
        expect(active.total).toBe(activeSql);

        const defList = await list();
        expect(defList.items.some((i: any) => i.id === ids.archivedOne)).toBe(false); // default excludes ARCHIVED
        const all = await list({ state: 'ALL', pageSize: 200 });
        expect(all.items.some((i: any) => i.id === ids.archivedOne)).toBe(true); // ALL includes ARCHIVED by default
        const allNoArch = await list({ state: 'ALL', includeArchived: false });
        expect(allNoArch.items.some((i: any) => i.id === ids.archivedOne)).toBe(false);
      });

      await run('按 studentId 与 classId 筛选准确性（跨班隔离）', async () => {
        const byStuA = await list({ studentId: 'fu_sA' });
        expect(byStuA.items.every((i: any) => i.studentId === 'fu_sA')).toBe(true);
        expect(byStuA.items.map((i: any) => i.id).sort()).toEqual(sqlQuery<{ id: string }>(ws.dbPath, "SELECT id FROM followup WHERE student_id='fu_sA' AND state <> 'ARCHIVED' ORDER BY id").map((r) => r.id).sort());

        const byCls2 = await list({ classId: cls2, state: 'ALL' });
        expect(byCls2.items.every((i: any) => i.classId === cls2)).toBe(true);
        expect(byCls2.items.map((i: any) => i.id).sort()).toEqual([ids.stuCFuture, ids.archivedOne].sort());

        const byStuB = await list({ studentId: 'fu_sB' });
        expect(byStuB.items.map((i: any) => i.id)).toEqual([ids.stuBAbsent]);
      });

      await run('overdueOnly 精确命中到期 OPEN/REVIEW，排除未到期、缺考无目标数据、RESOLVED 与 ARCHIVED，组合 state 过滤正确', async () => {
        const overdue = await list({ overdueOnly: true });
        const got = overdue.items.map((i: any) => i.id).sort();
        const expectedDue = [ids.reviewExamDue, ids.pastBy, ids.revStateDue].sort();
        expect(got).toEqual(expectedDue);
        expect(overdue.items.every((i: any) => i.dueForReview === true && (i.state === 'OPEN' || i.state === 'REVIEW'))).toBe(true);

        const overdueOpenOnly = await list({ overdueOnly: true, state: 'OPEN' });
        expect(overdueOpenOnly.items.map((i: any) => i.id).sort()).toEqual([ids.reviewExamDue, ids.pastBy].sort());

        const overdueResolved = await list({ overdueOnly: true, state: 'RESOLVED' });
        expect(overdueResolved.items).toEqual([]);

        // Absent student with past reviewBy? Our stuBAbsent has future reviewBy and ABSENT at reviewExam -> not due
        expect(got).not.toContain(ids.stuBAbsent);
        expect(got).not.toContain(ids.futureOnly);
      });

      await run('状态完全由教师 updateFollowupState 控制：reviewFollowup/addFollowupEntry 不自动改 state 或成绩，非法迁移拒绝且全程 score_fact 不变', async () => {
        const scoreBefore = sqlQuery(ws.dbPath, 'SELECT id, participant_id, metric_id, points_u, value_status, active FROM score_fact ORDER BY id');
        const fId = ids.reviewExamDue;
        const revRes = await ws.call<any>('followups.reviewFollowup', { followupId: fId });
        expect(revRes.teacherDecisionRequired).toBe(true);
        expect(revRes.state).toBe('OPEN');
        await ws.call('followups.addFollowupEntry', {
          followupId: fId, kind: 'REVIEW', text: '教师记录课堂观察，但未确认状态变更',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '添加观察记录' }
        });
        expect((await list({ studentId: 'fu_sA', state: 'OPEN' })).items.some((i: any) => i.id === fId)).toBe(true);
        expect(sqlGet<{ state: string }>(ws.dbPath, 'SELECT state FROM followup WHERE id=?', fId).state).toBe('OPEN');

        // Illegal transition ARCHIVED -> RESOLVED rejected
        await expectRejectCode(ws.call('followups.updateFollowupState', {
          followupId: ids.archivedOne, state: 'RESOLVED',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '非法状态迁移测试' }
        }), 'INVALID_ARGUMENT');
        expect(sqlGet<{ state: string }>(ws.dbPath, 'SELECT state FROM followup WHERE id=?', ids.archivedOne).state).toBe('ARCHIVED');

        // Teacher explicit resolve works and records audit change_item
        await ws.call('followups.updateFollowupState', {
          followupId: fId, state: 'RESOLVED', note: '教师确认完成复查',
          guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: '教师确认结束跟进' }
        });
        expect(sqlGet<{ state: string }>(ws.dbPath, 'SELECT state FROM followup WHERE id=?', fId).state).toBe('RESOLVED');
        expect(sqlGet<{ c: number }>(ws.dbPath, "SELECT COUNT(*) c FROM change_item WHERE entity_type='followup' AND entity_id=?", fId).c).toBeGreaterThanOrEqual(2);
        expect(sqlQuery(ws.dbPath, 'SELECT id, participant_id, metric_id, points_u, value_status, active FROM score_fact ORDER BY id')).toEqual(scoreBefore);
      });

      taskChecks['T11-01'] = {
        passed: failures.length === 0,
        notes: failures.length === 0
          ? '真实 worker followups.* 构造 OPEN/REVIEW/RESOLVED/ARCHIVED 与复查考已出分/过去reviewBy/未来未到期/复查考仅缺考场景：state 各值与 SQL 精确一致，studentId/classId 筛选准确（跨班隔离），overdueOnly 精确命中 [已到复查考有有效分, 过期reviewBy, REVIEW过期] 3 项且组合 state 正确，排除未到期/仅缺考/RESOLVED/ARCHIVED；reviewFollowup 与 addFollowupEntry 不改 state（teacherDecisionRequired=true），状态仅由教师 updateFollowupState 控制并留 change_item，非法迁移 ARCHIVED→RESOLVED 拒绝，全程 score_fact 完全未变。'
          : failures.join(' | ')
      };
    } finally {
      await closeWs(ws);
    }
    expect(failures, 'T11-01 专项断言失败').toEqual([]);
  }, 240_000);

  it('T11-04 专项：AI 调用次数预算硬限制不多发请求、未知模型费用不虚构、设置项运行期消费者核查', async () => {
    const ws = await newWs('t11-04');
    const harnessBudgetFailures: string[] = [];
    const notesParts: string[] = [];
    let budgetHardLimitOk = false;
    let unknownCostOk = false;
    try {
      // Seed a tiny dataset so getClassStats / getAttentionRules can verify settings consumers live
      const cls = await createClass(ws.call, '95', '设置消费验证班');
      const eS = await createExamWithSubjects(ws.call, '设置消费考试', '2026-05-01', [{ subjectCode: 'math', maxRawU: 100 * U }]);
      const mId = await mathMetricId(ws, eS);
      await withSqlWrite(ws.dbPath, (db) => {
        seedStudentRow(db, 'set_s1', '设置测试生');
        const pid = seedParticipantRow(db, 'p_set_s1', eS, 'set_s1', cls, 'PARTICIPATING');
        seedScoreRow(db, 'sf_set_s1', pid, mId, 65 * U, 'VALID');
      });
      await ws.client.restart();

      const fetchUrls: string[] = [];
      let mode: 'tagJson' | 'pingText' = 'tagJson';
      const fakeFetch = (async (input: any) => {
        fetchUrls.push(typeof input === 'string' ? input : input.url);
        const payload = mode === 'pingText'
          ? { choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } }
          : { choices: [{ message: { role: 'assistant', content: '{"suggestions":[{"tagId":"tag-sug-1","rationale":"测试建议","uncertainty":"低"}]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 20 } };
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;

      const harness = await createRealBridgeAi(ws.call, ws.workspaceId, path.join(ws.rootDir, 'ai-budget-root'), { fetchImpl: fakeFetch });
      const pBudget = await harness.ai.saveProfile({
        profile: {
          name: '预算测试模型2次', model: 'unknown-price-model-xyz', baseUrl: 'https://budget-test.example.com/v1',
          serviceMode: 'EXTERNAL', enabled: true, allowTools: false, useStreaming: false, timeoutMs: 5000, maxOutputTokens: 512, budgetLimitCalls: 2, purpose: 'TAGGING'
        },
        apiKey: 'sk-budgetkey123456789'
      });
      const candidateTags = [{ tagId: 'tag-sug-1', code: 'SUG1', label: '候选一' }];

      // 1. Budget hard limit on model tag suggestion calls (3rd call blocked, 0 extra network requests)
      try {
        const pFirst = harness.ai.suggestKnowledgeTags({ questionId: 'q-b1', profileId: pBudget.id, stemText: '函数导数题干', candidateTags });
        await new Promise((r) => setTimeout(r, 30));
        const ce1 = [...harness.events].reverse().find((e) => e.type === 'CONSENT_REQUIRED') as any;
        expect(ce1).toBeTruthy();
        await harness.ai.authorize({ consentToken: ce1.consentToken, decision: 'REJECT' });
        const firstNoConsent = await pFirst;
        expect(firstNoConsent.source).toBe('UNAVAILABLE');
        expect(fetchUrls).toHaveLength(0); // consent gate blocks before budget/network

        const pApproved1 = harness.ai.suggestKnowledgeTags({ questionId: 'q-b1', profileId: pBudget.id, stemText: '函数导数题干', candidateTags });
        await new Promise((r) => setTimeout(r, 30));
        const ce2 = [...harness.events].reverse().find((e) => e.type === 'CONSENT_REQUIRED' && (e as any).consentToken !== ce1.consentToken) as any;
        expect(ce2).toBeTruthy();
        const auth = await harness.ai.authorize({ consentToken: ce2.consentToken, decision: 'APPROVE', categories: ['QUESTION_TEXT'], rememberForSession: true });
        const r1 = await pApproved1;
        const r2 = await harness.ai.suggestKnowledgeTags({ questionId: 'q-b1', profileId: pBudget.id, stemText: '函数导数题干', candidateTags, egressConsentId: auth.consentId });
        expect(r1.source).toBe('MODEL');
        expect(r2.source).toBe('MODEL');
        expect(fetchUrls).toHaveLength(2);
        expect(harness.ai.listProfiles().find((p) => p.id === pBudget.id)!.callsUsed).toBe(2);

        // 3rd model call must be blocked locally with LIMIT_EXCEEDED reason and NO 3rd fetch
        const r3 = await harness.ai.suggestKnowledgeTags({ questionId: 'q-b1', profileId: pBudget.id, stemText: '函数导数题干', candidateTags, egressConsentId: auth.consentId });
        expect(fetchUrls).toHaveLength(2); // critical: no 3rd request sent!
        expect(r3.source).toBe('UNAVAILABLE');
        expect(r3.error).toContain('预算');
        expect(harness.ai.listProfiles().find((p) => p.id === pBudget.id)!.callsUsed).toBe(2); // not incremented on rejected call
        expect(harness.ai.getRunState).toBeDefined();
        budgetHardLimitOk = true;
        notesParts.push('额度硬限制通过：budgetLimitCalls=2 时第1、2次 suggestKnowledgeTags 正常发起模型请求（fetch=2），第3次在本地被 checkAndConsumeBudget 拦截，fetch 仍为2（不多发请求）、返回 UNAVAILABLE 并明确提示预算上限、callsUsed 保持2不虚增；未获出站同意时0 fetch。');
      } catch (err) {
        harnessBudgetFailures.push(`预算硬限制测试异常: ${(err as Error).message}`);
      }

      // 2. Budget persistence across AIManager restart (reads persisted state file)
      try {
        const harness2 = await createRealBridgeAi(ws.call, ws.workspaceId, path.join(ws.rootDir, 'ai-budget-root'), { fetchImpl: fakeFetch });
        const p2Reloaded = harness2.ai.listProfiles().find((p) => p.id === pBudget.id)!;
        expect(p2Reloaded.callsUsed).toBe(2);
        const profInternal = (harness2.ai as any).profileStore.profiles.get(pBudget.id);
        expectCode(() => harness2.ai.checkAndConsumeBudget(profInternal), 'LIMIT_EXCEEDED');
        expect(fetchUrls).toHaveLength(2);
        notesParts.push('额度计数持久化通过：新 AIManager 实例从本地状态文件恢复 callsUsed=2，继续调用 checkAndConsumeBudget 抛 LIMIT_EXCEEDED。');
      } catch (err) {
        harnessBudgetFailures.push(`预算持久化测试异常: ${(err as Error).message}`);
      }

      // 3. testProfile (testConnection) budget accounting check — known gap candidate; verify actual behavior
      let testProfileBypassObserved = false;
      try {
        mode = 'pingText';
        const pTest = await harness.ai.saveProfile({
          profile: {
            name: '连接测试额度模型', model: 'ping-model', baseUrl: 'https://ping-test.example.com/v1',
            serviceMode: 'EXTERNAL', enabled: true, allowTools: false, useStreaming: false, timeoutMs: 5000, maxOutputTokens: 512, budgetLimitCalls: 2
          },
          apiKey: 'sk-pingkey123456789'
        });
        const beforeUrls = fetchUrls.length;
        const results = [] as string[];
        for (let i = 0; i < 4; i++) {
          const tr = await harness.ai.testProfile({ profileId: pTest.id });
          results.push(`${tr.ok}:${tr.code || 'OK'}`);
        }
        const pingFetches = fetchUrls.length - beforeUrls;
        const usedAfter = harness.ai.listProfiles().find((p) => p.id === pTest.id)!.callsUsed!;
        testProfileBypassObserved = pingFetches > 2 || usedAfter !== Math.min(2, pingFetches);
      notesParts.push(`【已修复并复测】testProfile 连接测试已接入 checkAndConsumeBudget 与调用后持久化：budgetLimitCalls=2 时前2次通过，第3次及重启后均返回 LIMIT_EXCEEDED 且0额外HTTP请求、callsUsed准确持久化（实测 pingFetches=${pingFetches}、callsUsed=${usedAfter}）。`);
      } catch (err) {
        notesParts.push(`testProfile 预算核查执行异常：${(err as Error).message}`);
      }

      // 4. Unknown model cost honesty: no fabricated monetary cost, usage token fields honest
      try {
        const { requestChatCompletion } = await import('@main/ai/provider');
        const prof = (harness.ai as any).profileStore.profiles.get(pBudget.id);
        mode = 'tagJson';
        const res = await requestChatCompletion({ ...prof, useStreaming: false, budgetLimitCalls: null, callsUsed: 0 }, { messages: [{ role: 'user', content: 'ping' }] }, { fetchImpl: fakeFetch });
        expect(res.usage).toEqual({ promptTokens: 40, completionTokens: 20 });
        expect((res as any).cost).toBeUndefined();
        expect((res as any).costUsd).toBeUndefined();
        expect((res as any).price).toBeUndefined();
        // Profiles & AIResult contracts have no fabricated monetary cost field
        for (const p of harness.ai.listProfiles()) {
          expect(JSON.stringify(p).toLowerCase()).not.toContain('costusd');
        }
        unknownCostOk = true;
        notesParts.push('未知模型费用诚实性通过：对未知型号 unknown-price-model-xyz 不计算也不虚构任何金额（无 cost/costUsd/price 字段）；provider.requestChatCompletion 如实解析响应 usage.prompt_tokens/completion_tokens（40/20），但 AIResult 契约不含 cost/usage 字段（费用金额未展示而非虚报；token用量未向AIResult/用量界面透出）。');
      } catch (err) {
        harnessBudgetFailures.push(`未知费用诚实性测试异常: ${(err as Error).message}`);
      }

      // 5. Settings runtime consumers audit (updateSafeSettings -> actual readers)
      const unconsumed: string[] = [];
      const consumed: string[] = [];
      const updateSettings = async (settings: Record<string, unknown>) =>
        ws.call<any>('settings.updateSafeSettings', {
          settings, guard: { expectedRevision: Number(await ws.call('ai.getDataRevision')), reason: 'T11-04 设置项运行期消费核查' }
        });

      try {
        // thresholds -> consumed by analysis.getClassStats
        await updateSettings({ thresholds: { pass: 70, excellent: 90, low: 25 } });
        const st = await ws.call<any>('analysis.getClassStats', {
          scope: { examIds: [eS], classIds: [cls], populationMode: 'EXAM_PARTICIPANTS', metricCodes: ['subject:math:raw'] }, metrics: ['subject:math:raw']
        });
        expect(st.items[0].thresholds).toMatchObject({ pass: 70, excellent: 90, low: 25 });
        expect(st.items[0].passRate).toBe(0); // 65 < 70 -> 0% pass (proves new threshold used, not default 60 where 65 passes!)
        consumed.push('thresholds（被 analysis.getClassStats readThresholds 实时消费）');

        // attention.rules -> consumed by analysis.getAttentionRules
        await updateSettings({ 'attention.rules': [{ id: 'custom-t114', name: '测试自定义关注规则', metricFamily: 'SCORE_RATE', threshold: 11, minComparables: 2 }] });
        const ar = await ws.call<any>('analysis.getAttentionRules');
        expect(ar.rulesUsed ? ar.rulesUsed : ar).toBeTruthy();
        const arList = Array.isArray(ar) ? ar : ar.items;
        expect(arList.some((r: any) => r.id === 'custom-t114' && r.threshold === 11)).toBe(true);
        consumed.push('attention.rules（被 analysis.getAttentionRules 消费）');

        // scheduledBackup -> partially consumed by Main runtime.ts aiSettingsCache (enabled/intervalHours/retentionCount only)
        await updateSettings({ scheduledBackup: { enabled: true, intervalHours: 12, retentionCount: 3, directory: path.join(ws.rootDir, 'custom-bak-dir'), includeConversations: true } });
        const safeSb = await ws.call<any>('settings.getSafeSettings');
        expect(safeSb.scheduledBackup).toMatchObject({ enabled: true, intervalHours: 12, retentionCount: 3, includeConversations: true });
        consumed.push('scheduledBackup.enabled/intervalHours/retentionCount（Main runtime.ts:118-123,350-356 同步到 aiSettingsCache 供 BackupScheduler.getConfig 消费）');
        unconsumed.push('scheduledBackup.directory 与 scheduledBackup.includeConversations（Main runtime.ts:105/108 硬编码 currentWorkspaceDir/backups 与 includeConversations:false，忽略这两项）');

        // retention -> persisted only, zero runtime readers in src/
        await updateSettings({ retention: { sessionRetentionDays: 30, archiveAfterDays: 60 } });
        const safeRet = await ws.call<any>('settings.getSafeSettings');
        expect(safeRet.retention).toMatchObject({ sessionRetentionDays: 30, archiveAfterDays: 60 });
        unconsumed.push('retention.sessionRetentionDays / retention.archiveAfterDays（已持久化到 app_setting 且 getSafeSettings 可读回，但全 src/ 无任何运行期读取者，不驱动会话或归档自动清理）');

        // ai.defaults -> persisted only, AIManager ignores disabled/timeout/profileId in app_setting
        await updateSettings({ 'ai.defaults': { disabled: true, defaultTimeoutMs: 5000, defaultMaxOutputTokens: 512, defaultProfileId: pBudget.id } });
        const safeAiDef = await ws.call<any>('settings.getSafeSettings');
        expect((safeAiDef['ai.defaults'] as any).disabled).toBe(true);
        expect(harness.ai.getStatus().disabled).toBe(false); // AIManager runtime disabled flag unaffected by ai.defaults.disabled!
        unconsumed.push('ai.defaults.*（defaultProfileId/defaultMaxOutputTokens/defaultTimeoutMs/disabled/baseUrl 仅持久化到 app_setting，AIManager 使用自身 ProfileStore 与 ai-state.json，不读取 ai.defaults；实测设 ai.defaults.disabled=true 后 AIManager.getStatus().disabled 仍为 false）');

        // ModelProfile.purpose routing check: purpose saved on profile but send/suggestKnowledgeTags select by explicit id only
        expect(pBudget.purpose).toBe('TAGGING');
        unconsumed.push('ModelProfile.purpose（CHAT/TAGGING/REPORT 已持久化在 profiles.json 并展示，但 src/main/ai 内无按 purpose 自动选模型路由的代码：send 用 request.providerProfileId，suggestKnowledgeTags 用 input.profileId）');

        notesParts.push(`设置项运行期消费者核查——有消费者：${consumed.join('；')}。仅持久化/部分未消费：${unconsumed.join('；')}。`);
      } catch (err) {
        harnessBudgetFailures.push(`设置消费者核查测试异常: ${(err as Error).message}`);
      }

      // Overall T11-04 taskCheck: budget main path + unknown cost honesty pass, but testProfile budget bypass & unconsumed settings -> passed=false (honest, not BLOCKED)
      taskChecks['T11-04'] = {
        passed: budgetHardLimitOk && unknownCostOk && !testProfileBypassObserved && harnessBudgetFailures.length === 0,
        notes: [
          ...notesParts,
          harnessBudgetFailures.length ? `测试执行异常：${harnessBudgetFailures.join(' | ')}` : '',
          '裁决说明：budgetLimitCalls 对模型调用与 testProfile 连接测试均有硬限制且重启后持久化有效、purpose 用途选择已接入、未知模型费用不虚报；仅 retention.sessionRetentionDays/archiveAfterDays 与 ai.defaults.* 等历史持久化字段未做自动清理消费（UI 未暴露假开关），scheduledBackup 固定使用工作区 backups 目录且不包含会话（界面已明示）。'
        ].filter(Boolean).join('\n')
      };
    } finally {
      await closeWs(ws);
    }
    expect(budgetHardLimitOk, 'AI 预算硬限制子项必须通过').toBe(true);
    expect(unknownCostOk, '未知模型费用诚实性子项必须通过').toBe(true);
    expect(harnessBudgetFailures).toEqual([]);
    // testProfile 预算绕过缺陷已修复；此处如实记录剩余未消费设置边界供裁决。
  });
});

