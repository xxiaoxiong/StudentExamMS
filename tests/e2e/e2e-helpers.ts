import path from 'node:path';
import type { Page } from '@playwright/test';

export const FIXTURES_DIR = path.resolve(process.cwd(), 'tests/fixtures');

export async function getRevision(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const r = await window.studyAPI.system.initialize();
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return Number(r.data.dataRevision);
  });
}

export async function createClassApi(page: Page, data: { schoolName: string; academicYear: string; grade: string; classCode: string; name?: string; selectionGroup?: string }): Promise<string> {
  return page.evaluate(async (d) => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const r = await window.studyAPI.classes.create({ data: d, guard: { expectedRevision: init.data.dataRevision } });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.data.item.id as string;
  }, data);
}

export async function createExamApi(
  page: Page,
  data: { name: string; examDate: string; examType?: string; academicTerm?: string }
): Promise<string> {
  return page.evaluate(async (d) => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const r = await window.studyAPI.exams.create({
      data: {
        name: d.name,
        examDate: d.examDate,
        examType: d.examType || '期末',
        academicTerm: d.academicTerm || '高二上',
        subjects: [
          { subjectCode: 'chinese', maxRawU: 1500000 },
          { subjectCode: 'math', maxRawU: 1500000 },
          { subjectCode: 'english', maxRawU: 1500000 },
          { subjectCode: 'politics', maxRawU: 1000000 },
          { subjectCode: 'history', maxRawU: 1000000 },
          { subjectCode: 'geography', maxRawU: 1000000 }
        ]
      },
      guard: { expectedRevision: init.data.dataRevision }
    });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.data.item.id as string;
  }, data);
}

export async function discoverPathsApi(
  page: Page,
  opts: { filePaths: string[]; targetExamId?: string; rosterClassId?: string; kindHint?: 'ROSTER' | 'EXAM' | 'MANUAL' }
): Promise<{ jobId: string; state: any }> {
  return page.evaluate(async (o) => {
    const unwrap = (r: any) => {
      if (!r || r.ok === false) throw new Error(`${r?.error?.code || 'UNKNOWN'}: ${r?.error?.message || 'IPC失败'}`);
      return r.data;
    };
    const auth = unwrap(await window.studyAPI.imports.authorizeDroppedPaths({ paths: o.filePaths }));
    const tokens: string[] = auth.sourceTokens || auth.files.map((f: any) => f.fileToken || f.token);
    const disc = unwrap(await window.studyAPI.imports.discover({
      sourceTokens: tokens,
      targetExamId: o.targetExamId,
      rosterClassId: o.rosterClassId,
      kindHint: o.kindHint
    }));
    const jobId = disc.jobId || disc.state?.jobId;
    let st = disc.state || (await unwrap(await window.studyAPI.imports.getState({ jobId })));
    for (let i = 0; i < 120 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(st.phase); i++) {
      await new Promise((res) => setTimeout(res, 300));
      st = unwrap(await window.studyAPI.imports.getState({ jobId }));
    }
    return { jobId, state: st };
  }, opts);
}

export async function resolveUntilReadyApi(page: Page, jobId: string, preferBasis: 'RAW' | 'OTHER' = 'RAW'): Promise<any> {
  return page.evaluate(async ({ jobId: jid, preferBasis: basis }) => {
    const unwrap = (r: any) => {
      if (!r || r.ok === false) throw new Error(`${r?.error?.code || 'UNKNOWN'}: ${r?.error?.message || 'IPC失败'}`);
      return r.data;
    };
    const tryResolve = async (resolutions: Array<Record<string, unknown>>) => {
      try {
        await window.studyAPI.imports.resolve({ jobId: jid, resolutions });
      } catch { /* group may not apply */ }
    };
    let preview: any = null;
    for (let round = 0; round < 12; round++) {
      preview = unwrap(await window.studyAPI.imports.preview({ jobId: jid }));
      if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) return preview;

      await tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: basis, reason: '确认原始分计分口径' }]);
      await tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认唯一候选身份关联' }]);
      await tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '确认新人员建立独立档案' }]);

      const unresolved = unwrap(await window.studyAPI.imports.getPage({ jobId: jid, kind: 'unresolved', page: 1, pageSize: 200 }));
      const items = unresolved.items || [];
      for (const u of items) {
        const cid = u.candidateId || u.repCandidateId || (Array.isArray(u.candidateIds) ? u.candidateIds[0] : undefined);
        if (!cid) continue;
        const sids = u.suggestedStudentIds || u.studentIds || [];
        if (!u.ambiguous && !u.hasBlockingConflict && sids.length === 1) {
          await tryResolve([{ candidateId: cid, action: 'link', studentId: sids[0], reason: '逐项核对确认关联' }]);
        } else if (u.suggestedAction === 'NEW' && !u.hasBlockingConflict) {
          await tryResolve([{ candidateId: cid, action: 'create', reason: '逐项核对确认新建档案' }]);
        }
      }
      // Resolve candidate-level value conflicts deterministically to new source only when user explicitly confirms.
      const issues = unwrap(await window.studyAPI.imports.getPage({ jobId: jid, kind: 'issues', page: 1, pageSize: 200 }));
      const issueItems = issues.items || [];
      const basisCids = issueItems.filter((i: any) => String(i.code || '').includes('BASIS') && (i.candidateId || i.display?.candidateId)).map((i: any) => i.candidateId || i.display.candidateId);
      for (const cid of [...new Set(basisCids)] as string[]) {
        await tryResolve([{ candidateId: cid, action: 'confirmBasis', scoreBasis: basis, reason: '逐项确认计分口径' }]);
      }
    }
    const issues = unwrap(await window.studyAPI.imports.getPage({ jobId: jid, kind: 'issues', page: 1, pageSize: 50 }));
    throw new Error(`Preview blockers unresolved for job ${jid}: ${JSON.stringify(preview?.issueCounts)} issues=${JSON.stringify((issues.items || []).slice(0, 5)).slice(0, 1200)}`);
  }, { jobId, preferBasis });
}

export async function importFileViaApi(
  page: Page,
  opts: { filePath: string; targetExamId?: string; rosterClassId?: string; targetClassId?: string; kindHint?: 'ROSTER' | 'EXAM' | 'MANUAL'; preferBasis?: 'RAW' | 'OTHER' }
): Promise<{ jobId: string; batchId: string; preview: any; commit: any; adapterIds: string[] }> {
  const { jobId, state } = await discoverPathsApi(page, {
    filePaths: [opts.filePath],
    targetExamId: opts.targetExamId,
    rosterClassId: opts.rosterClassId,
    kindHint: opts.kindHint
  });
  if (opts.targetClassId || opts.targetExamId) {
    await page.evaluate(async (t) => {
      const r = await window.studyAPI.imports.setTarget({
        jobId: t.jobId,
        ...(t.targetExamId ? { targetExamId: t.targetExamId } : {}),
        ...(t.targetClassId ? { targetClassId: t.targetClassId } : {})
      });
      if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    }, { jobId, targetExamId: opts.targetExamId, targetClassId: opts.targetClassId });
  }
  const adapterIds = (state.files || []).map((f: any) => String(f.adapterId || ''));
  const preview = await resolveUntilReadyApi(page, jobId, opts.preferBasis || 'RAW');
  const commit = await page.evaluate(async (p) => {
    const r = await window.studyAPI.imports.commit({
      jobId: p.jobId,
      previewToken: p.previewToken,
      expectedRevision: p.baseRevision,
      confirmation: true
    });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.data;
  }, { jobId, previewToken: preview.previewToken, baseRevision: preview.baseRevision });
  return { jobId, batchId: commit.batchId, preview, commit, adapterIds };
}

export async function findStudentWithMath(page: Page, excludeIds: string[] = []): Promise<{ id: string; name: string; examId: string; mathScore: number; pointsU: number }> {
  return page.evaluate(async (exclude) => {
    const unwrap = (r: any) => {
      if (!r || !r.ok) throw new Error(r?.error?.message || 'IPC失败');
      return r.data;
    };
    const list = unwrap(await window.studyAPI.students.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 100 }));
    for (const s of list.items) {
      if (exclude.includes(s.id)) continue;
      const prof = unwrap(await window.studyAPI.analysis.studentProfile({ studentId: s.id }));
      for (const rec of prof.records || []) {
        const m = (rec.scores || []).find((x: any) => String(x.metricCode || '').includes('math') && x.valueStatus === 'VALID' && typeof x.pointsU === 'number');
        if (m) return { id: s.id, name: s.displayName || s.name, examId: rec.examId, mathScore: m.pointsU / 10000, pointsU: m.pointsU };
      }
    }
    throw new Error('No student with valid math score found');
  }, excludeIds);
}
