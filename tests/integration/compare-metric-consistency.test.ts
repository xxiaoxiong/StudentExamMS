import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ParserClient, ServiceContext } from '@service/application/context';
import { handleParserRequest } from '../../src/parser-worker/api';
import { ensureDefaultSubjects } from '@service/application/classes';
import { createExam } from '@service/application/exams';
import { pasteImport, previewImport, resolveImportCandidates, commitImport } from '@service/application/imports';
import { compareExams } from '@service/application/analysis';
import { getQuestionAnalysis, setQuestionType } from '@service/application/questions';
import { upsertTag } from '@service/application/knowledge';
import { executeDomainToolQuery } from '@service/application/tool-queries';
import type { ConfirmedMapping } from '@shared/contracts/import';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { fn(); } catch { /* ignore */ }
  }
});

function freshContext(): { ctx: ServiceContext; dbm: DatabaseManager } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-cmp-guard-'));
  fs.mkdirSync(path.join(dir, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'source-files'), { recursive: true });
  const dbm = new DatabaseManager(path.join(dir, 'academic.sqlite'), `ws-cg-${crypto.randomBytes(3).toString('hex')}`);
  cleanups.push(() => { dbm.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const parser: ParserClient = {
    call: async <T = unknown>(op: string, payload: Record<string, unknown>) =>
      (await handleParserRequest(op as 'inspectWorkbook' | 'parseWorkbook', payload)) as T
  } as ParserClient;
  const ctx: ServiceContext = { dbm, workspaceDir: dir, cache: new RevisionQueryCache(), parser, emitProgress: () => undefined };
  ensureDefaultSubjects(ctx);
  return { ctx, dbm };
}

describe('跨考试默认指标一致性保护（禁止历史vs数学跨学科默认混比）与题型中文标签解析', () => {
  it('裸 SCORE_RATE 键在两次默认指标不同的考试上仍比较同一指标，且工具 Top5 与显式同口径一致（异步工具查询）', async () => {
    const { ctx, dbm } = freshContext();
    const classId = crypto.randomUUID();
    dbm.transact(null, 'MANUAL', 'seed class', (tx) => {
      tx.insertRow('class', { id: classId, school_name: '合成中学', academic_year: '2026', grade: '高二', class_code: '99', name: '合成99班', status: 'ACTIVE', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), revision: tx.nextRevision });
    }, { alwaysBump: true });

    const mkExam = (name: string, date: string) => createExam(ctx, {
      data: {
        name, examDate: date,
        subjects: [{ subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'history', maxRawU: 1000000 }],
        metrics: [
          { metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1500000, subjectCode: 'math', displayName: '数学原始分' },
          { metricCode: 'subject:history:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1000000, subjectCode: 'history', displayName: '历史原始分' }
        ],
        cohorts: [{ scopeType: 'CLASS', scopeLabel: '班名次', populationKey: `CLASS:${name}` }]
      },
      guard: { expectedRevision: dbm.getDataRevision(), reason: 'seed exam' }
    }).item.id;

    const e1 = mkExam('合成E1', '2026-09-10');
    const e2 = mkExam('合成E2', '2026-11-10');
    const runPaste = async (examId: string, text: string, bindings: ConfirmedMapping['bindings']) => {
      const mapping: ConfirmedMapping = {
        schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
        sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0], bindings, options: { scoreBasisDefault: 'RAW' }
      };
      const p = pasteImport(ctx, { target: { kind: 'EXAM', examId, classId }, mapping, text });
      const tryResolve = (resolutions: Parameters<typeof resolveImportCandidates>[1]['resolutions']) => {
        try { resolveImportCandidates(ctx, { jobId: p.jobId, resolutions }); } catch { /* group */ }
      };
      let pv = previewImport(ctx, { jobId: p.jobId });
      for (let r = 0; r < 12 && (pv.resolutionsRequired || pv.issueCounts.blocker > 0); r++) {
        tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认原始分' }]);
        tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认身份' }]);
        tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '新建档案' }]);
        pv = previewImport(ctx, { jobId: p.jobId });
      }
      expect(pv.issueCounts.blocker).toBe(0);
      return commitImport(ctx, { jobId: p.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
    };

    // Link students to class membership for scopeId class filter.
    const rows1 = ['姓名,数学,历史'], rows2 = ['姓名,数学,历史'];
    for (let i = 1; i <= 40; i++) {
      const nm = `合成甲${String(i).padStart(3, '0')}`;
      const m1 = i === 40 ? '缺考' : String(60 + (i * 7) % 65);
      const m2 = i === 40 ? '115' : String(Math.min(150, Math.max(0, Number(m1) + ((i % 7) - 2) * 6)));
      const h1 = String(55 + (i * 3) % 40), h2 = String(Math.min(100, Number(h1) + 3));
      rows1.push(`${nm},${m1},${h1}`); rows2.push(`${nm},${m2},${h2}`);
    }
    const scoreBinds: ConfirmedMapping['bindings'] = [
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '150' }, required: true },
      { columnIndex: 2, headerPath: ['历史'], target: 'score', semantic: { subjectCode: 'history', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '100' }, required: true }
    ];
    await runPaste(e1, rows1.join('\n'), scoreBinds);
    await runPaste(e2, rows2.join('\n'), scoreBinds);

    const scope = { examIds: [e1, e2], populationMode: 'COMMON_STUDENTS' as const };
    const sem = compareExams(ctx, { baselineExamId: e1, currentExamId: e2, scope, metricKeys: ['SCORE_RATE'], page: 1, pageSize: 200, sort: 'delta_desc', directionFilter: 'ALL' });
    expect(sem.items.length).toBe(40);
    const colMeta = (sem.resolvedColumns[0] as unknown as Record<string, unknown>);
    expect(String(colMeta.metricCode)).toBeTruthy();
    expect(colMeta.metricCode).toBe(colMeta.metricCodeCurrent);

    // Cross-check every row's semantic SCORE_RATE value/delta/comparability equals explicit resolved metric code comparison.
    const resolvedCode = String(colMeta.metricCode);
    const explicit = compareExams(ctx, { baselineExamId: e1, currentExamId: e2, scope, metricKeys: [`${resolvedCode}:SCORE_RATE`], page: 1, pageSize: 200, sort: 'delta_desc', directionFilter: 'ALL' });
    const exById = new Map(explicit.items.map((x) => [x.studentId, x.metrics[`${resolvedCode}:SCORE_RATE`]]));
    for (const item of sem.items) {
      const s = item.metrics['SCORE_RATE'];
      const e = exById.get(item.studentId)!;
      expect(s.comparability).toBe(e.comparability);
      expect(s.baseValue).toBe(e.baseValue);
      expect(s.currentValue).toBe(e.currentValue);
      expect(s.delta).toBe(e.delta);
    }

    // Tool compare_exams on explicit subject:math:raw:SCORE_RATE Top-5 must match UI explicit comparison.
    const inj = { workspaceId: dbm.workspaceId, allowCrossClass: true, dataRevision: dbm.getDataRevision(), maxRows: 50 };
    const toolRes = await executeDomainToolQuery(ctx, 'compare_exams', { baselineId: e1, currentId: e2, metricKey: 'subject:math:raw:SCORE_RATE', scopeId: classId, populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5 }, inj);
    expect(toolRes.state).toBe('OK');
    expect((toolRes.summary as Record<string, unknown>).resolvedMetricCode).toBe('subject:math:raw');
    const mathExplicit = compareExams(ctx, { baselineExamId: e1, currentExamId: e2, scope, metricKeys: ['subject:math:raw:SCORE_RATE'], page: 1, pageSize: 200, sort: 'delta_desc', directionFilter: 'ALL' });
    const mathComp = mathExplicit.items.filter((x) => x.metrics['subject:math:raw:SCORE_RATE'].comparability === 'COMPARABLE' && x.metrics['subject:math:raw:SCORE_RATE'].delta !== null)
      .sort((a, b) => Number(b.metrics['subject:math:raw:SCORE_RATE'].delta) - Number(a.metrics['subject:math:raw:SCORE_RATE'].delta) || String(a.studentId).localeCompare(String(b.studentId)))
      .slice(0, 5).map((x) => x.studentId);
    expect(toolRes.rows.map((r) => r.studentId)).toEqual(mathComp);

    // typeRef Chinese label resolution on threshold query (regression: previously label treated as code -> 0 matched).
    const qRows = ['姓名,第1题'];
    for (let i = 1; i <= 40; i++) qRows.push(`合成甲${String(i).padStart(3, '0')},${i % 4 === 0 ? 0 : 3}`);
    await runPaste(e1, qRows.join('\n'), [
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { subjectCode: 'history', questionExternalCode: 'Q1', maxScore: '3' }, required: true }
    ]);
    const qRow = dbm.db.prepare(`SELECT q.id FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE es.exam_id=? AND q.external_code='Q1' AND q.active=1`).get(e1) as { id: string };
    const tag = upsertTag(ctx, { data: { subjectCode: 'history', namespace: 'QUESTION_TYPE', code: 'CHOICE_SYN', label: '选择题', taxonomyVersion: 'v1' }, guard: { expectedRevision: dbm.getDataRevision(), reason: '建题型标签' } });
    const tagId = String((tag as Record<string, any>).item?.id || (tag as Record<string, any>).id);
    setQuestionType(ctx, { questionId: qRow.id, tagId, expectedRevision: dbm.getDataRevision(), reason: '设置选择题主题型' });

    const gt = getQuestionAnalysis(ctx, { examId: e1, subjectCode: 'history', classId, typeTagId: tagId, studentAggregateThresholdU: 50000, page: 1, pageSize: 50 }) as Record<string, any>;
    const qTool = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: e1, subjectCode: 'history', classId, typeRef: '选择题', threshold: 5 }, { ...inj, dataRevision: dbm.getDataRevision() });
    expect(qTool.state).toBe('OK');
    expect(qTool.summary?.belowCount).toBe(gt.studentThresholdSummary.belowCount);
    expect(qTool.summary?.validStudentCount).toBe(gt.studentThresholdSummary.validStudentCount);
    expect(qTool.summary?.belowCount).toBeGreaterThan(0);
    const validRows = qTool.rows.filter((r) => Number(r.validQuestionCount) > 0);
    expect(validRows.length).toBeGreaterThan(0);
    expect(validRows.every((r) => Number(r.maxScore) > 0)).toBe(true);

    // Non-threshold branch must ALSO honor resolved typeRef label without ANDing typeCode label.
    const qToolNonThresh = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: e1, subjectCode: 'history', typeRef: '选择题' }, { ...inj, dataRevision: dbm.getDataRevision() });
    expect(qToolNonThresh.state).toBe('OK');
    expect(qToolNonThresh.totalCount).toBe(1);
    expect(String(qToolNonThresh.rows[0].externalCode)).toBe('Q1');

    // get_class_statistics must strip ':SCORE_RATE' suffix and return real mean/validCount (regression: suffix matched 0 metrics).
    const csTool = await executeDomainToolQuery(ctx, 'get_class_statistics', { classId, examId: e1, metricKeys: ['subject:math:raw:SCORE_RATE'], populationMode: 'EXAM_PARTICIPANTS' }, { ...inj, dataRevision: dbm.getDataRevision() });
    expect(csTool.state).toBe('OK');
    expect(csTool.rows.length).toBeGreaterThan(0);
    expect(csTool.rows.some((r) => r.metricCode === 'subject:math:raw' && r.meanPoints !== null && Number(r.validCount) > 0)).toBe(true);

    const csSemanticOnly = await executeDomainToolQuery(ctx, 'get_class_statistics', { classId, examId: e1, metricKeys: ['SCORE_RATE'], populationMode: 'EXAM_PARTICIPANTS' }, { ...inj, dataRevision: dbm.getDataRevision() });
    expect(csSemanticOnly.rows.length).toBeGreaterThan(0);
    expect(csSemanticOnly.rows.every((r) => r.metricCode && r.meanPoints !== null)).toBe(true);

    // Model-natural shorthand keys like ['math:SCORE', 'math:SCORE_RATE'] must resolve to subject:math:raw (regression: previously NO_DATA).
    const csModelShorthand = await executeDomainToolQuery(ctx, 'get_class_statistics', { classId, examId: e1, metricKeys: ['math:SCORE', 'math:SCORE_RATE'], populationMode: 'EXAM_PARTICIPANTS' }, { ...inj, dataRevision: dbm.getDataRevision() });
    expect(csModelShorthand.state).toBe('OK');
    expect(csModelShorthand.rows.length).toBe(1);
    expect(csModelShorthand.rows[0].metricCode).toBe('subject:math:raw');
    expect(typeof csModelShorthand.rows[0].meanPoints).toBe('number');
    expect(Number(csModelShorthand.rows[0].validCount)).toBeGreaterThan(0);

    // Explicit unknown metric keys must NOT silently return all metrics.
    const csUnknownExplicit = await executeDomainToolQuery(ctx, 'get_class_statistics', { classId, examId: e1, metricKeys: ['physics:SCORE'], populationMode: 'EXAM_PARTICIPANTS' }, { ...inj, dataRevision: dbm.getDataRevision() });
    expect(csUnknownExplicit.state).toBe('NO_DATA');
    expect(csUnknownExplicit.rows.length).toBe(0);
    expect(csUnknownExplicit.warnings.some((w) => w.includes('未识别的指标键'))).toBe(true);

    // getDataQuality importIssueSummary must NOT count resolutionLog history (resolved_at IS NOT NULL) as active BLOCKERs.
    const unresolvedBlockersSql = Number((dbm.db.prepare(`
      SELECT COUNT(*) AS n FROM import_issue ii JOIN import_batch ib ON ib.id=ii.batch_id
      WHERE ib.exam_id=? AND ib.state='COMMITTED' AND ii.resolved_at IS NULL AND ii.severity='BLOCKER'
    `).get(e1) as { n: number }).n);
    expect(unresolvedBlockersSql).toBe(0);
    const { getDataQuality } = await import('@service/application/analysis');
    const dq = getDataQuality(ctx, { examId: e1 });
    expect(dq.importIssueSummary.some((x: Record<string, unknown>) => x.severity === 'BLOCKER')).toBe(false);
    expect((dq.issues || []).some((x: Record<string, unknown>) => String(x.code).startsWith('IMPORT_') && x.severity === 'BLOCKER')).toBe(false);
  });
});
