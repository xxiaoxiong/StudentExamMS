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
import type { ConfirmedMapping } from '@shared/contracts/import';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { fn(); } catch { /* ignore */ }
  }
});

function freshContext(): { ctx: ServiceContext; dbm: DatabaseManager } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-paste-q-'));
  fs.mkdirSync(path.join(dir, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'source-files'), { recursive: true });
  const dbm = new DatabaseManager(path.join(dir, 'academic.sqlite'), `ws-pq-${crypto.randomBytes(3).toString('hex')}`);
  cleanups.push(() => { dbm.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const parser: ParserClient = {
    call: async <T = unknown>(op: string, payload: Record<string, unknown>) =>
      (await handleParserRequest(op as 'inspectWorkbook' | 'parseWorkbook', payload)) as T
  } as ParserClient;
  const ctx: ServiceContext = { dbm, workspaceDir: dir, cache: new RevisionQueryCache(), parser, emitProgress: () => undefined };
  ensureDefaultSubjects(ctx);
  return { ctx, dbm };
}

describe('粘贴逐题分 questionScore 持久化回归（防映射放行后静默丢弃）', () => {
  it('pasteImport -> previewImport -> commitImport 真实写入 question 与 question_score（含真0/缺考/分值）', async () => {
    const { ctx, dbm } = freshContext();
    const ex = createExam(ctx, {
      data: {
        name: '逐题粘贴验收考', examDate: '2026-09-10',
        subjects: [{ subjectCode: 'history', maxRawU: 1000000 }],
        metrics: [{ metricCode: 'subject:history:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1000000, subjectCode: 'history', displayName: '历史原始分' }],
        cohorts: [{ scopeType: 'CLASS', scopeLabel: '班名次', populationKey: 'CLASS:paste-q' }]
      },
      guard: { expectedRevision: dbm.getDataRevision(), reason: '创建逐题粘贴测试考试' }
    });
    const examId = ex.item.id;

    // Seed 2 participants first via score paste.
    const baseMap: ConfirmedMapping = {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['历史'], target: 'score', semantic: { subjectCode: 'history', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '100' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW' }
    };

    const runPaste = async (text: string, mapping: ConfirmedMapping) => {
      const p = pasteImport(ctx, { target: { kind: 'EXAM', examId }, mapping, text });
      const tryResolve = (resolutions: Parameters<typeof resolveImportCandidates>[1]['resolutions']) => {
        try { resolveImportCandidates(ctx, { jobId: p.jobId, resolutions }); } catch { /* group not applicable */ }
      };
      let pv = previewImport(ctx, { jobId: p.jobId });
      for (let round = 0; round < 12 && (pv.resolutionsRequired || pv.issueCounts.blocker > 0); round++) {
        tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认原始分' }]);
        tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认身份' }]);
        tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '新建档案' }]);
        pv = previewImport(ctx, { jobId: p.jobId });
      }
      expect(pv.resolutionsRequired).toBe(false);
      expect(pv.issueCounts.blocker).toBe(0);
      return commitImport(ctx, { jobId: p.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
    };

    await runPaste('姓名,历史\n合成逐题甲,80\n合成逐题乙,70\n合成逐题丙,90', baseMap);

    // Pure questionScore mapping (no score bindings, no duplicate question bindings) — previously dropped silently.
    const qMap: ConfirmedMapping = {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { subjectCode: 'history', questionExternalCode: 'Q1', maxScore: '3' }, required: true },
        { columnIndex: 2, headerPath: ['第2题'], target: 'questionScore', semantic: { subjectCode: 'history', questionExternalCode: 'Q2', maxScore: '3' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW' }
    };
    const revBefore = dbm.getDataRevision();
    const committed = await runPaste(
      '姓名,第1题,第2题\n合成逐题甲,0,2\n合成逐题乙,缺考,3\n合成逐题丙,1,0',
      qMap
    );
    expect(committed.counts.insert).toBeGreaterThan(0);
    expect(dbm.getDataRevision()).toBeGreaterThan(revBefore);

    const qs = dbm.db.prepare(`
      SELECT q.external_code AS code, q.max_u AS maxU, s.display_name AS stu, qs.points_u AS pointsU, qs.status AS status
      FROM question_score qs
      JOIN question q ON q.id = qs.question_id
      JOIN participant p ON p.id = qs.participant_id
      JOIN student s ON s.id = p.student_id
      WHERE q.exam_subject_id IN (SELECT id FROM exam_subject WHERE exam_id=?) AND qs.active=1
    `).all(examId) as Array<{ code: string; maxU: number; stu: string; pointsU: number | null; status: string }>;

    expect(qs).toHaveLength(6);
    expect(new Set(qs.map((r) => `${r.code}:${r.maxU}`))).toEqual(new Set(['Q1:30000', 'Q2:30000']));
    const byKey = (stu: string, code: string) => qs.find((r) => r.stu === stu && r.code === code);
    expect(byKey('合成逐题甲', 'Q1')).toMatchObject({ pointsU: 0, status: 'VALID' });
    expect(byKey('合成逐题甲', 'Q2')).toMatchObject({ pointsU: 20000, status: 'VALID' });
    expect(byKey('合成逐题乙', 'Q1')).toMatchObject({ pointsU: null, status: 'ABSENT' });
    expect(byKey('合成逐题乙', 'Q2')).toMatchObject({ pointsU: 30000, status: 'VALID' });
    expect(byKey('合成逐题丙', 'Q2')).toMatchObject({ pointsU: 0, status: 'VALID' });
  });
});
