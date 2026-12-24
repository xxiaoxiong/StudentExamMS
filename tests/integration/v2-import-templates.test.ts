import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestWorkspace, createClassAndExam, resolvePreview, sqlGet, sqlQuery, cleanupDir, XLSX
} from '../acceptance/at-helpers';
import { prepareSuggestedMappingForHistory } from '../../src/renderer/pages/import/import-helpers';
import { templateHeaders } from '../../src/shared/import-templates';

type WsType = Awaited<ReturnType<typeof createTestWorkspace>>;

let ws: WsType;

async function rev(): Promise<number> {
  return Number(await ws.call('ai.getDataRevision'));
}

beforeAll(async () => {
  ws = await createTestWorkspace('v2-import-templates');
});

afterAll(async () => {
  if (ws) await ws.stop();
  if (ws) cleanupDir(ws.rootDir);
});

describe('可下载的标准导入模板：成绩单与名册端到端可用', () => {
  it('下载历史成绩单模板 → 表头与说明完整 → 按模板填写可经自动映射导入（含真 0 / 缺考分离）', async () => {
    const ce = await createClassAndExam(ws.call, { className: '高二模板班', examName: '模板导入考', examDate: '2026-10-10' });
    const tplPath = path.join(ws.rootDir, '历史成绩单导入模板.xlsx');
    const exported = await ws.call<any>('imports.exportTemplate', { targetPath: tplPath, templateKind: 'SCORES' });
    expect(exported.saved).toBe(true);
    expect(exported.displayName).toBe('历史成绩单导入模板.xlsx');
    expect(exported.sizeBytes).toBeGreaterThan(2000);
    expect(exported.sha256).toMatch(/^[0-9a-f]{64}$/);

    const wb = XLSX.read(fs.readFileSync(tplPath), { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['历史成绩', '填写说明']);
    const wsData = wb.Sheets['历史成绩'];
    const headerOnly = XLSX.utils.sheet_to_json(wsData, { header: 1, raw: false }) as unknown[][];
    expect(headerOnly).toHaveLength(1);
    expect(headerOnly[0]).toEqual(templateHeaders('SCORES'));
    const guideText = (XLSX.utils.sheet_to_json(wb.Sheets['填写说明'], { header: 1, raw: false }) as unknown[][])
      .flat().map((x) => String(x || '')).join('\n');
    expect(guideText).toContain('填写步骤');
    expect(guideText).toContain('缺考');
    expect(guideText).toContain('历史班排名');

    // Fill the exported template exactly as a teacher would.
    XLSX.utils.sheet_add_aoa(wsData, [
      ['合成模板甲', '001', '高二模板班', 88, 3, ''],
      ['合成模板乙', '002', '高二模板班', 0, 41, ''],
      ['合成模板丙', '003', '高二模板班', '', '', '缺考'],
      ['合成模板丁', '004', '高二模板班', '缺考', '', '缺考']
    ], { origin: -1 });
    const filledPath = path.join(ws.rootDir, '按模板填写的历史成绩.xlsx');
    XLSX.writeFile(wb, filledPath);

    const disc = await ws.call<any>('imports.discoverInternal', { sourcePaths: [filledPath], targetExamId: ce.examId, kindHint: 'EXAM' });
    const jobId = disc.jobId as string;
    const state = disc.state || await ws.call<any>('imports.getImportJobState', { jobId });
    expect(state.files[0].state).toBe('NEEDS_MAPPING');
    const genericDraft = (state.mappingDrafts || []).find((d: any) => d.adapterId === 'mapped.generic.v1');
    expect(genericDraft).toBeTruthy();
    const mapping = prepareSuggestedMappingForHistory(genericDraft, { kind: 'EXAM' });
    expect(mapping).toBeTruthy();
    expect(mapping!.bindings.map((b) => b.target)).toEqual(['student.name', 'student.identifier', 'classLabel', 'score', 'rank', 'status']);

    const applied = await ws.call<any>('imports.applyImportMapping', { jobId, fileId: state.files[0].fileId, mapping });
    expect(applied.files[0].state).toBe('PARSED');
    const preview = await resolvePreview(ws.call, jobId);
    await ws.call('imports.commitImport', {
      jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
    });

    const facts = sqlQuery<{ stu: string; pointsU: number | null; status: string }>(ws.dbPath, `
      SELECT s.display_name AS stu, sf.points_u AS pointsU, sf.value_status AS status
      FROM score_fact sf
      JOIN participant p ON p.id = sf.participant_id
      JOIN student s ON s.id = p.student_id
      JOIN score_metric sm ON sm.id = sf.metric_id
      WHERE p.exam_id = ? AND sm.metric_code = 'subject:history:raw' AND sf.active = 1
      ORDER BY s.display_name
    `, ce.examId);
    expect(facts).toHaveLength(4);
    const byStu = (name: string) => facts.find((f) => f.stu === name);
    expect(byStu('合成模板甲')).toMatchObject({ pointsU: 880000, status: 'VALID' });
    expect(byStu('合成模板乙')).toMatchObject({ pointsU: 0, status: 'VALID' });
    expect(byStu('合成模板丙')).toMatchObject({ pointsU: null, status: 'ABSENT' });
    expect(byStu('合成模板丁')).toMatchObject({ pointsU: null, status: 'ABSENT' });
    const ranks = sqlQuery<{ rank_value: number; scope: string; stu: string }>(ws.dbPath, `
      SELECT rf.rank_value, ec.scope_type AS scope, s.display_name AS stu
      FROM rank_fact rf
      JOIN score_fact sf ON sf.id = rf.score_fact_id
      JOIN participant p ON p.id = sf.participant_id
      JOIN student s ON s.id = p.student_id
      JOIN exam_cohort ec ON ec.id = rf.cohort_id
      WHERE p.exam_id = ? AND rf.active = 1
      ORDER BY s.display_name
    `, ce.examId);
    expect(ranks.length).toBeGreaterThanOrEqual(2);
    expect(ranks.find((r) => r.stu === '合成模板甲')).toMatchObject({ rank_value: 3, scope: 'CLASS' });
    // No fake students from the 填写说明 sheet / placeholder rows.
    const totalStudents = sqlGet<{ c: number }>(ws.dbPath, `SELECT COUNT(*) c FROM student WHERE status = 'ACTIVE'`);
    expect(Number(totalStudents.c)).toBe(4);
  });

  it('下载学生名册模板 → 无需手动映射即可自动识别导入，并保留学号前导 0', async () => {
    const cls = await ws.call<any>('classes.create', {
      data: { schoolName: '模板示例中学', academicYear: '2026', grade: '高二', classCode: '02', name: '高二模板二班', selectionGroup: '历政地' },
      guard: { expectedRevision: await rev(), reason: '测试：创建名册模板目标班级' }
    });
    const classId = cls.item.id as string;
    const tplPath = path.join(ws.rootDir, '学生名册导入模板.xlsx');
    const exported = await ws.call<any>('imports.exportTemplate', { targetPath: tplPath, templateKind: 'ROSTER' });
    expect(exported.saved).toBe(true);
    expect(exported.displayName).toBe('学生名册导入模板.xlsx');

    const wb = XLSX.read(fs.readFileSync(tplPath), { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['学生名册', '填写说明']);
    const wsData = wb.Sheets['学生名册'];
    const headerOnly = XLSX.utils.sheet_to_json(wsData, { header: 1, raw: false }) as unknown[][];
    expect(headerOnly).toHaveLength(1);
    expect(headerOnly[0]).toEqual(templateHeaders('ROSTER'));

    XLSX.utils.sheet_add_aoa(wsData, [
      [1, '合成名册甲', '男', '001', '260101001'],
      [2, '合成名册乙', '女', '002', '260101002'],
      [3, '合成名册丙', '男', '003', '260101003']
    ], { origin: -1 });
    const filledPath = path.join(ws.rootDir, '按模板填写的学生名册.xlsx');
    XLSX.writeFile(wb, filledPath);

    const disc = await ws.call<any>('imports.discoverInternal', { sourcePaths: [filledPath], rosterClassId: classId, kindHint: 'ROSTER' });
    const jobId = disc.jobId as string;
    const state = disc.state || await ws.call<any>('imports.getImportJobState', { jobId });
    expect(state.files[0].adapterId).toBe('roster.v1');
    expect(state.files[0].state).toBe('PARSED');
    const rosterPage = await ws.call<any>('imports.getImportPage', { jobId, kind: 'roster', page: 1, pageSize: 50 });
    expect(rosterPage.total).toBe(3);

    const preview = await resolvePreview(ws.call, jobId);
    await ws.call('imports.commitImport', {
      jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
    });
    const members = sqlQuery<{ name: string }>(ws.dbPath, `
      SELECT s.display_name AS name FROM class_membership cm JOIN student s ON s.id = cm.student_id
      WHERE cm.class_id = ? AND cm.status = 'ACTIVE' ORDER BY s.display_name
    `, classId);
    expect(members.map((m) => m.name)).toEqual(['合成名册丙', '合成名册乙', '合成名册甲']);
    const ids = sqlQuery<{ kind: string; value_text: string }>(ws.dbPath, `
      SELECT si.kind, si.value_text FROM student_identifier si
      JOIN class_membership cm ON cm.student_id = si.student_id
      WHERE cm.class_id = ? AND si.kind IN ('STUDENT_NO','CANDIDATE_NO') ORDER BY si.value_text
    `, classId);
    expect(ids.filter((i) => i.kind === 'STUDENT_NO').map((i) => i.value_text)).toEqual(['001', '002', '003']);
  });

  it('下载历史逐题分析表模板 → 表头与说明完整 → 按模板填写可被历史学科分析适配器识别', async () => {
    const init = await ws.call<any>('system.initializeInternal');
    const cls = await ws.call<any>('classes.create', {
      data: { schoolName: '逐题模板示例中学', academicYear: '2026', grade: '高二', classCode: '01', name: '高二逐题班', selectionGroup: '历政地' },
      guard: { expectedRevision: init.dataRevision, reason: '测试：创建逐题模板目标班级' }
    });
    const exam = await ws.call<any>('exams.create', {
      data: { name: '逐题模板考', examDate: '2026-11-11', examType: '历史考试', status: 'DRAFT', subjects: [{ subjectCode: 'history', maxRawU: 1000000 }] },
      guard: { expectedRevision: cls.dataRevision ?? init.dataRevision + 1, reason: '测试：创建逐题模板目标考试' }
    });
    const ce = { classId: cls.item.id as string, examId: exam.item.id as string, dataRevision: exam.dataRevision };
    const tplPath = path.join(ws.rootDir, '历史逐题分析表导入模板.xlsx');
    const exported = await ws.call<any>('imports.exportTemplate', { targetPath: tplPath, templateKind: 'QUESTIONS' });
    expect(exported.saved).toBe(true);
    expect(exported.displayName).toBe('历史逐题分析表导入模板.xlsx');

    const wb = XLSX.read(fs.readFileSync(tplPath), { type: 'buffer' });
    expect(wb.SheetNames).toEqual(['历史逐题分析', '填写说明']);
    const wsData = wb.Sheets['历史逐题分析'];
    const headerOnly = XLSX.utils.sheet_to_json(wsData, { header: 1, raw: false }) as unknown[][];
    expect(headerOnly).toHaveLength(1);
    expect(headerOnly[0]).toEqual(templateHeaders('QUESTIONS'));
    const guideText = (XLSX.utils.sheet_to_json(wb.Sheets['填写说明'], { header: 1, raw: false }) as unknown[][])
      .flat().map((x) => String(x || '')).join('\n');
    expect(guideText).toContain('填写步骤');
    expect(guideText).toContain('答错名单');

    XLSX.utils.sheet_add_aoa(wsData, [
      ['1', 'B', '3', '20', '1.4', '0.6', '0.6', '0', '3', '0.6', '0.4', '0.1', '0.6', '0.2', '0.1', ''],
      ['2', 'C', '3', '20', '1.2', '0.8', '0.8', '0', '3', '0.8', '0.2', '0.1', '0.15', '0.55', '0.2', ''],
      ['17(1)', '材料分析', '12', '20', '2.5', '0.5', '0.3', '2', '12', '0.5', '0.5', '', '', '', '', '']
    ], { origin: -1 });
    const filledPath = path.join(ws.rootDir, '按模板填写的历史逐题分析表.xlsx');
    XLSX.writeFile(wb, filledPath);

    const disc = await ws.call<any>('imports.discoverInternal', { sourcePaths: [filledPath], targetExamId: ce.examId, kindHint: 'EXAM' });
    const jobId = disc.jobId as string;
    const state = disc.state || await ws.call<any>('imports.getImportJobState', { jobId });
    expect(state.files[0].adapterId).toBe('exam.history-analysis.v1');
    expect(state.files[0].state).toBe('PARSED');
    expect(Number(state.candidateCounts?.questions ?? 0)).toBeGreaterThanOrEqual(3);
    expect(Number(state.candidateCounts?.groupStats ?? 0)).toBeGreaterThanOrEqual(1);
  });
});
