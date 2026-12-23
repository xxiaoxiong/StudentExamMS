import crypto from 'node:crypto';
import { formatPoints, type Issue } from '../../shared/contracts/common';
import { type ScopeType, type ValueStatus } from '../../shared/contracts/domain';
import { stableStringify } from '../database/revision';
import type {
  GroupStatCandidate, PreviewRow, QuestionCandidate,
  QuestionScoreCandidate, RankCandidate, ScoreCandidate, SourceLocator
} from '../../shared/contracts/import';
import { reconstructFromNonFullLists, type ReconstructLeafInput } from '../../parser-worker/domain/reconstruct';
import { matchStudentCandidates } from './identity-matcher';
import type { ServiceContext } from './context';
import {
  SCORE_BASES, SCOPE_TYPES, VALUE_STATUSES, locatorDisplayText, normalizePersonName,
  scopeKey, type DerivedQuestionScoreEntry, type DerivedReconcileEntry,
  type GroupAnchor, type InternalFile, type InternalIssue, type InternalJob,
  type NormalizedQuestionEntry, type PersonGroup, type RankPlanEntry, type ScorePlanEntry
} from './import-types';

const METRIC_CODE_TO_SUBJECT = (metricCode: string): string | undefined => {
  const m = /^subject:([a-zA-Z0-9_]+):/.exec(metricCode);
  return m ? m[1] : undefined;
};

function pushInternalIssue(
  list: InternalIssue[],
  severity: Issue['severity'],
  code: string,
  message: string,
  opts?: { candidateId?: string; sourceRef?: string; fileId?: string; locator?: SourceLocator | null; allowedActions?: string[] }
): void {
  list.push({
    issue: {
      severity,
      code,
      message,
      ...(opts?.candidateId ? { candidateId: opts.candidateId } : {}),
      ...(opts?.sourceRef ? { sourceRef: opts.sourceRef } : {}),
      ...(opts?.allowedActions ? { allowedActions: opts.allowedActions } : {})
    },
    ...(opts?.fileId ? { fileId: opts.fileId } : {}),
    ...(opts?.locator !== undefined ? { locator: opts.locator } : {})
  });
}

function resolveClassByLabel(db: ServiceContext['dbm']['db'], label: string | null): string | null {
  if (!label || !label.trim()) return null;
  const rows = db.prepare(`SELECT id FROM class WHERE (name = ? OR class_code = ?) ORDER BY id`).all(label.trim(), label.trim()) as Array<{ id: string }>;
  return rows.length === 1 ? rows[0].id : null;
}

export function effectiveMetricCodeFor(
  db: ServiceContext['dbm']['db'],
  examId: string | null,
  baseMetricCode: string,
  desiredBasis: string
): string {
  if (!examId) return baseMetricCode;
  const base = baseMetricCode || 'metric:custom';
  const found = db.prepare('SELECT score_basis FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, base) as { score_basis: string } | undefined;
  if (!found || found.score_basis === desiredBasis) return base;
  const candidates = desiredBasis === 'OTHER'
    ? [`${base}:unconfirmed`]
    : [`${base}:${desiredBasis.toLowerCase()}`];
  for (let i = 2; i <= 50; i++) {
    candidates.push(desiredBasis === 'OTHER' ? `${base}:unconfirmed:${i}` : `${base}:${desiredBasis.toLowerCase()}:${i}`);
  }
  for (const code of candidates) {
    const row = db.prepare('SELECT score_basis FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, code) as { score_basis: string } | undefined;
    if (!row || row.score_basis === desiredBasis) return code;
  }
  return `${base}:${desiredBasis.toLowerCase()}`;
}

function groupKeyForFields(candidateNo: string | null | undefined, name: string): string {
  const cn = candidateNo && candidateNo.trim() ? candidateNo.trim() : '';
  return cn ? `no:${cn}` : `name:${normalizePersonName(name)}`;
}

interface RawItemWithLoc { candidateId: string; sourceLocator: SourceLocator; }

export function runValidation(ctx: ServiceContext, job: InternalJob): void {
  const db = ctx.dbm.db;
  job.persons = [];
  job.personByKey = new Map();
  job.scoreEntries = [];
  job.rankEntries = [];
  job.explicitQuestionScores = [];
  job.derivedQuestionScores = [];
  job.derivedReconciles = [];
  job.questions = [];
  job.groupStats = [];
  job.internalIssues = [];
  job.issues = [];
  job.historyContext = undefined;
  job.previewRows = [];

  const issues: InternalIssue[] = [];
  job.internalIssues = issues;

  const activeFiles = job.files.filter((f) => f.state === 'PARSED');
  const unmappedFiles = job.files.filter((f) => f.state === 'NEEDS_MAPPING');
  const skippedFiles = job.files.filter((f) => f.state === 'SKIPPED');
  const failedFiles = job.files.filter((f) => f.state === 'FAILED');

  const locatorIndex = new Map<string, SourceLocator>();
  const indexLocator = (fileId: string, loc?: SourceLocator | null) => {
    if (!loc || !loc.id) return;
    if (!locatorIndex.has(`${fileId}|${loc.id}`)) locatorIndex.set(`${fileId}|${loc.id}`, loc);
    if (!locatorIndex.has(loc.id)) locatorIndex.set(loc.id, loc);
  };
  for (const f of activeFiles) {
    for (const l of f.candidates.sourceRefs) indexLocator(f.fileId, l);
    for (const list of [f.candidates.roster, f.candidates.participants, f.candidates.scores, f.candidates.ranks, f.candidates.questions, f.candidates.questionScores, f.candidates.groupStats]) {
      for (const item of list as RawItemWithLoc[]) indexLocator(f.fileId, item.sourceLocator);
    }
  }

  const examRow = job.targetExamId
    ? (db.prepare('SELECT id, exam_date FROM exam WHERE id=?').get(job.targetExamId) as { id: string; exam_date: string } | undefined)
    : undefined;

  const rawCounts = { roster: 0, participants: 0, scores: 0, ranks: 0, questions: 0, groupStats: 0 };
  for (const f of activeFiles) {
    rawCounts.roster += f.candidates.roster.length;
    rawCounts.participants += f.candidates.participants.length;
    rawCounts.scores += f.candidates.scores.length;
    rawCounts.ranks += f.candidates.ranks.length;
    rawCounts.questions += f.candidates.questions.length;
    rawCounts.groupStats += f.candidates.groupStats.length;
  }

  const hasHistoryMode = activeFiles.some((f) =>
    (f.adapterId || f.mapping?.adapterId) === 'exam.history-analysis.v1' || f.candidates.historyRawLists.length > 0
  );
  const jobHasExamData = rawCounts.participants > 0 || rawCounts.scores > 0 || rawCounts.ranks > 0
    || rawCounts.questions > 0 || rawCounts.groupStats > 0 || hasHistoryMode
    || activeFiles.some((f) => f.candidates.questionScores.length > 0);
  job.targetExamRequired = jobHasExamData || job.kindHint === 'EXAM';

  if (job.targetExamRequired) {
    if (!job.targetExamId) {
      pushInternalIssue(issues, 'BLOCKER', 'TARGET_EXAM_REQUIRED', '当前导入包含考试事实/题目/统计候选，必须指定有效的目标考试 targetExamId');
    } else if (!examRow) {
      pushInternalIssue(issues, 'BLOCKER', 'TARGET_EXAM_NOT_FOUND', '指定的目标考试不存在，请重新选择目标考试');
    }
  }

  for (const f of unmappedFiles) {
    pushInternalIssue(issues, 'BLOCKER', 'FILE_MAPPING_REQUIRED', `文件「${f.displayName}」尚未确认字段映射，请应用映射或明确跳过该文件`, {
      candidateId: f.fileId, fileId: f.fileId, allowedActions: ['applyMapping', 'skipFile']
    });
  }
  for (const f of skippedFiles) {
    pushInternalIssue(issues, 'INFO', 'FILE_SKIPPED', `文件「${f.displayName}」已由用户明确跳过（${f.skipReason || '未填写原因'}）`, { candidateId: f.fileId, fileId: f.fileId });
  }
  for (const f of failedFiles) {
    pushInternalIssue(issues, 'WARNING', 'FILE_PARSE_FAILED', `文件「${f.displayName}」解析失败（${f.warning || '格式损坏或无法读取'}），本次不提交该文件内容`, { candidateId: f.fileId, fileId: f.fileId });
  }

  // Build person groups from roster and participant anchors in active files.
  const groupMap = new Map<string, PersonGroup>();
  const anchorByComposite = new Map<string, PersonGroup>();
  const anchorByRawId = new Map<string, PersonGroup | null>();

  const studentNoFreq = new Map<string, number>();
  for (const f of activeFiles) {
    for (const p of f.candidates.participants) {
      if (p.studentNo && p.studentNo.trim()) studentNoFreq.set(p.studentNo.trim(), (studentNoFreq.get(p.studentNo.trim()) || 0) + 1);
    }
  }

  const ensureGroup = (key: string, name: string): PersonGroup => {
    const existing = groupMap.get(key);
    if (existing) return existing;
    const g: PersonGroup = {
      personKey: key,
      repCandidateId: '',
      displayName: name.trim(),
      anchors: [],
      classLabel: null,
      classId: null,
      selectionGroup: null,
      gender: null,
      candidateNo: null,
      admissionNo: null,
      studentNo: null,
      ambiguousInSource: false,
      hasRoster: false,
      hasExamParticipantData: false,
      anchorCandidateIds: [],
      allCandidateIds: [],
      match: { candidates: [], suggestedAction: 'NEW', hasBlockingConflict: false, reasons: [] },
      identityState: 'PENDING',
      isNew: false,
      ambiguityFlag: false
    };
    groupMap.set(key, g);
    return g;
  };

  const registerAnchor = (f: InternalFile, a: GroupAnchor) => {
    const g = ensureGroup(groupKeyForFields(a.candidateNo, a.name), a.name);
    g.anchors.push(a);
    g.anchorCandidateIds.push(a.candidateId);
    g.allCandidateIds.push(a.candidateId);
    anchorByComposite.set(scopeKey(f.fileId, a.candidateId), g);
    if (anchorByRawId.has(a.candidateId)) anchorByRawId.set(a.candidateId, anchorByRawId.get(a.candidateId) === g ? g : null);
    else anchorByRawId.set(a.candidateId, g);
  };

  for (const f of activeFiles) {
    for (const p of f.candidates.participants) {
      registerAnchor(f, {
        fileId: f.fileId,
        kind: 'PARTICIPANT',
        candidateId: p.candidateId,
        name: p.name,
        candidateNo: p.candidateNo || null,
        admissionNo: p.admissionNo || null,
        studentNo: p.studentNo || null,
        classLabel: p.classLabel || null,
        selectionGroup: p.selectionGroup || null,
        participantState: p.participantState,
        identifiersUnverified: p.identifiersUnverified,
        locator: p.sourceLocator,
        rawCandidate: p
      });
    }
  }
  for (const f of activeFiles) {
    for (const r of f.candidates.roster) {
      const ids = r.identifiers || [];
      const candNo = ids.find((i) => i.kind === 'CANDIDATE_NO')?.value || null;
      const admNo = ids.find((i) => i.kind === 'ADMISSION_NO')?.value || null;
      const stuNo = ids.find((i) => i.kind === 'STUDENT_NO')?.value || null;
      registerAnchor(f, {
        fileId: f.fileId,
        kind: 'ROSTER',
        candidateId: r.candidateId,
        name: r.name,
        candidateNo: candNo,
        admissionNo: admNo,
        studentNo: stuNo,
        gender: r.gender || null,
        classLabel: r.classLabel || null,
        selectionGroup: r.selectionGroup || null,
        identifiers: ids,
        locator: r.sourceLocator,
        rawCandidate: r
      });
    }
  }

  // Link score/rank/questionScore participants into person groups (and keep their file association).
  interface GroupItems {
    scores: Array<{ file: InternalFile; c: ScoreCandidate }>;
    ranks: Array<{ file: InternalFile; c: RankCandidate }>;
    qscores: Array<{ file: InternalFile; c: QuestionScoreCandidate }>;
  }
  const itemsByPerson = new Map<string, GroupItems>();
  const ensureItems = (personKey: string): GroupItems => {
    let it = itemsByPerson.get(personKey);
    if (!it) { it = { scores: [], ranks: [], qscores: [] }; itemsByPerson.set(personKey, it); }
    return it;
  };
  const groupForParticipantRef = (f: InternalFile, participantCandidateId: string | undefined, name: string, fallbackCandId: string): PersonGroup => {
    let g = participantCandidateId ? anchorByComposite.get(scopeKey(f.fileId, participantCandidateId)) : undefined;
    if (!g && participantCandidateId) {
      const rawHit = anchorByRawId.get(participantCandidateId);
      if (rawHit) g = rawHit;
    }
    if (!g) {
      const key = `name:${normalizePersonName(name)}`;
      g = groupMap.get(key);
      if (!g) {
        g = ensureGroup(key, name);
        g.repCandidateId = g.repCandidateId || fallbackCandId;
      }
    }
    return g;
  };

  for (const f of activeFiles) {
    for (const s of f.candidates.scores) {
      const g = groupForParticipantRef(f, s.participantCandidateId, s.studentName, s.candidateId);
      g.hasExamParticipantData = true;
      if (!g.anchorCandidateIds.length) g.anchorCandidateIds.push(s.participantCandidateId || s.candidateId);
      if (!g.allCandidateIds.includes(s.candidateId)) g.allCandidateIds.push(s.candidateId);
      ensureItems(g.personKey).scores.push({ file: f, c: s });
    }
    for (const r of f.candidates.ranks) {
      const g = groupForParticipantRef(f, r.participantCandidateId, r.studentName, r.candidateId);
      g.hasExamParticipantData = true;
      if (!g.anchorCandidateIds.length) g.anchorCandidateIds.push(r.participantCandidateId || r.candidateId);
      if (!g.allCandidateIds.includes(r.candidateId)) g.allCandidateIds.push(r.candidateId);
      ensureItems(g.personKey).ranks.push({ file: f, c: r });
    }
    for (const qs of f.candidates.questionScores) {
      const g = groupForParticipantRef(f, qs.participantCandidateId, qs.studentName, qs.candidateId);
      g.hasExamParticipantData = true;
      if (!g.anchorCandidateIds.length) g.anchorCandidateIds.push(qs.participantCandidateId || qs.candidateId);
      ensureItems(g.personKey).qscores.push({ file: f, c: qs });
    }
  }

  // Prune identity decisions for persons that no longer exist in candidates.
  for (const key of [...job.identityDecisions.keys()]) {
    if (!groupMap.has(key)) job.identityDecisions.delete(key);
  }

  // Person-level identity resolution.
  for (const g of groupMap.values()) {
    const participantAnchors = g.anchors.filter((a) => a.kind === 'PARTICIPANT');
    const rosterAnchors = g.anchors.filter((a) => a.kind === 'ROSTER');
    const ordered = [...participantAnchors, ...rosterAnchors];
    const first = ordered[0];
    g.repCandidateId = first?.candidateId || g.repCandidateId || g.allCandidateIds[0] || g.personKey;
    g.displayName = (first?.name || g.displayName).trim();
    g.hasRoster = rosterAnchors.length > 0;
    g.candidateNo = ordered.map((a) => a.candidateNo).find((v) => v && v.trim()) || null;
    g.admissionNo = ordered.map((a) => a.admissionNo).find((v) => v && v.trim()) || null;
    g.studentNo = ordered.map((a) => a.studentNo).find((v) => v && v.trim()) || null;
    g.selectionGroup = (jobHasExamData ? participantAnchors : rosterAnchors).map((a) => a.selectionGroup).find((v) => v) ||
      ordered.map((a) => a.selectionGroup).find((v) => v) || null;
    g.gender = rosterAnchors.map((a) => a.gender).find((v) => v) || null;
    const labelPool = jobHasExamData && participantAnchors.length
      ? [...participantAnchors, ...rosterAnchors]
      : [...rosterAnchors, ...participantAnchors];
    g.classLabel = labelPool.map((a) => a.classLabel).find((v) => v && v.trim()) || null;
    g.classId = resolveClassByLabel(db, g.classLabel);

    // Source-level ambiguity: multiple rows in same file sharing name-only key, or conflicting candidateNos.
    const perFileCount = new Map<string, number>();
    for (const a of g.anchors) perFileCount.set(a.fileId, (perFileCount.get(a.fileId) || 0) + 1);
    g.ambiguousInSource = [...perFileCount.values()].some((n) => n > 1);
    const distinctCandNos = new Set(g.anchors.map((a) => a.candidateNo).filter(Boolean));
    if (distinctCandNos.size > 1) g.ambiguousInSource = true;

    const passStudentNo = Boolean(
      g.studentNo && !g.ambiguousInSource &&
      !g.anchors.some((a) => a.kind === 'PARTICIPANT' && a.identifiersUnverified && a.studentNo === g.studentNo) &&
      (studentNoFreq.get(g.studentNo!) || 0) <= 1
    );

    const match = matchStudentCandidates(ctx, {
      name: g.displayName,
      candidateNo: g.candidateNo,
      admissionNo: g.admissionNo,
      ...(passStudentNo ? { studentNo: g.studentNo } : {}),
      classId: g.classId || (g.hasRoster ? (job.rosterClassId || job.targetClassId) : job.targetClassId) || undefined,
      examId: job.targetExamId || undefined,
      ...(examRow?.exam_date ? { examDate: examRow.exam_date } : {})
    });
    g.match = match;

    const decision = job.identityDecisions.get(g.personKey);
    const verifiedCand = match.candidates.find((c) => c.verifiedMatch);
    const autoVerifiedId = match.suggestedAction === 'MATCH_VERIFIED' && !match.hasBlockingConflict && verifiedCand ? verifiedCand.studentId : null;

    if (decision?.action === 'skip') {
      g.identityState = 'SKIPPED';
      g.studentId = undefined;
      g.isNew = false;
    } else if (decision?.action === 'create') {
      g.identityState = 'CONFIRMED_NEW';
      g.studentId = undefined;
      g.isNew = true;
    } else if (decision?.action === 'link' && decision.studentId) {
      const stu = db.prepare('SELECT id, status FROM student WHERE id=?').get(decision.studentId) as { id: string; status: string } | undefined;
      if (stu && stu.status === 'ACTIVE') {
        g.identityState = 'CONFIRMED_EXISTING';
        g.studentId = stu.id;
        g.isNew = false;
      } else {
        g.identityState = 'PENDING';
        g.studentId = undefined;
        g.isNew = false;
        pushInternalIssue(issues, 'BLOCKER', 'IDENTITY_CONFIRMATION_REQUIRED', '指定的关联学生不存在或状态不可用，请重新指定有效学生或新建', {
          candidateId: g.repCandidateId, allowedActions: ['create', 'link', 'skip']
        });
      }
    } else if (autoVerifiedId) {
      g.identityState = 'CONFIRMED_EXISTING';
      g.studentId = autoVerifiedId;
      g.isNew = false;
    } else {
      g.identityState = 'PENDING';
      g.studentId = undefined;
      g.isNew = false;
      pushInternalIssue(issues, 'BLOCKER', 'IDENTITY_CONFIRMATION_REQUIRED', '身份尚未确认：姓名为候选或新建档案，需教师明确选择关联(link)、新建(create)或跳过(skip)', {
        candidateId: g.repCandidateId, locator: first?.locator || null, allowedActions: ['create', 'link', 'skip']
      });
    }
    g.ambiguityFlag = g.ambiguousInSource || match.hasBlockingConflict || match.candidates.some((c) => c.ambiguous);
    g.allCandidateIds = Array.from(new Set([
      ...g.allCandidateIds,
      ...g.anchors.flatMap((a) => a.candidateId)
    ]));
  }

  job.persons = [...groupMap.values()];
  job.personByKey = groupMap;




  // Skipped candidate ids (for filtering parser BLOCKER issues resolved by skip).
  const skipResolvedCandidateIds = new Set<string>();
  for (const g of job.persons) {
    if (g.identityState === 'SKIPPED') for (const id of g.allCandidateIds) skipResolvedCandidateIds.add(id);
  }
  for (const f of job.files) {
    if (f.state === 'SKIPPED' || f.state === 'FAILED') {
      for (const list of [f.candidates.roster, f.candidates.participants, f.candidates.scores, f.candidates.ranks]) {
        for (const item of list) skipResolvedCandidateIds.add(item.candidateId);
      }
    }
  }

  // Basis confirmation decisions & blockers per metricCode.
  const metricCodesNeedingBasis = new Set<string>();
  for (const [pk, items] of itemsByPerson) {
    const g = groupMap.get(pk)!;
    if (g.identityState === 'SKIPPED') continue;
    for (const { c } of items.scores) {
      if (c.scoreBasis === 'OTHER' || c.needsBasisConfirmation === true) metricCodesNeedingBasis.add(c.metricCode);
    }
  }
  for (const mc of metricCodesNeedingBasis) {
    if (!job.basisDecisions.has(mc)) {
      pushInternalIssue(issues, 'BLOCKER', 'BASIS_CONFIRMATION_REQUIRED', `指标 ${mc} 的计分口径（原始分/赋分/来源总分/其他）尚未确认，请确认口径或明确按 OTHER 待核保存`, {
        candidateId: `metric:${mc}`, allowedActions: ['confirmBasis']
      });
    }
  }

  // Score entries validation & DB conflicts.
  const scoreEntries: ScorePlanEntry[] = [];
  const existingScoreCache = new Map<string, Record<string, unknown> | undefined>();
  const metricRowCache = new Map<string, { id: string; score_basis: string; max_u: number | null; kind: string; exam_subject_id: string | null } | undefined>();

  const getMetricRow = (examId: string | null, metricCode: string) => {
    if (!examId) return undefined;
    const key = `${examId}|${metricCode}`;
    if (metricRowCache.has(key)) return metricRowCache.get(key);
    const row = db.prepare('SELECT id, score_basis, max_u, kind, exam_subject_id FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, metricCode) as
      { id: string; score_basis: string; max_u: number | null; kind: string; exam_subject_id: string | null } | undefined;
    metricRowCache.set(key, row);
    return row;
  };

  const getExistingScoreFact = (studentId: string, metricId: string): Record<string, unknown> | undefined => {
    const key = `${studentId}|${metricId}`;
    if (existingScoreCache.has(key)) return existingScoreCache.get(key);
    const part = db.prepare('SELECT id FROM participant WHERE exam_id=? AND student_id=?').get(job.targetExamId, studentId) as { id: string } | undefined;
    const row = part
      ? (db.prepare('SELECT * FROM score_fact WHERE participant_id=? AND metric_id=?').get(part.id, metricId) as Record<string, unknown> | undefined)
      : undefined;
    existingScoreCache.set(key, row);
    return row;
  };

  const directConflictDecisionFor = (fileId: string, candidateId: string) =>
    job.conflictDecisions.get(candidateId) || job.conflictDecisions.get(scopeKey(fileId, candidateId));

  for (const [pk, items] of itemsByPerson) {
    const g = groupMap.get(pk)!;
    const personSkipped = g.identityState === 'SKIPPED';
    for (const { file, c } of items.scores) {
      const basisDecision = job.basisDecisions.get(c.metricCode);
      const needsBasis = c.scoreBasis === 'OTHER' || c.needsBasisConfirmation === true;
      const basisConfirmed = !needsBasis || Boolean(basisDecision);
      const effectiveBasis = (basisDecision?.basis || c.scoreBasis || 'OTHER') as ScoreCandidate['scoreBasis'];
      const safeBasis = SCORE_BASES.has(effectiveBasis) ? effectiveBasis : 'OTHER';
      const effectiveMetricCode = effectiveMetricCodeFor(db, job.targetExamId, c.metricCode, safeBasis);
      const studentId = g.identityState === 'CONFIRMED_EXISTING' ? (g.studentId || null) : null;
      const studentKey = g.identityState === 'CONFIRMED_NEW' ? `new:${g.personKey}` : studentId;
      const valueStatus: ValueStatus = VALUE_STATUSES.has(c.valueStatus) ? c.valueStatus : 'PENDING';

      const entryIssues: Issue[] = [];
      const localIssue = (code: string, msg: string, sev: Issue['severity'] = 'BLOCKER') => {
        const issue: Issue = { severity: sev, code, message: msg, candidateId: c.candidateId, ...(c.sourceLocator?.id ? { sourceRef: c.sourceLocator.id } : {}) };
        entryIssues.push(issue);
        pushInternalIssue(issues, sev, code, msg, { candidateId: c.candidateId, sourceRef: c.sourceLocator?.id, fileId: file.fileId, locator: c.sourceLocator });
      };

      if (valueStatus === 'VALID') {
        if (c.pointsU === null || c.pointsU === undefined || !Number.isInteger(c.pointsU)) {
          localIssue('SCORE_PRECISION_INVALID', `指标 ${c.metricCode} 分数缺失定点整数或非整数精度（pointsU=${String(c.pointsU)}）`);
        } else if (c.pointsU < 0) {
          localIssue('SCORE_NEGATIVE', `指标 ${c.metricCode} 分数小于 0（${formatPoints(c.pointsU)}）`);
        } else {
          const metricRow = getMetricRow(job.targetExamId, effectiveMetricCode);
          const limits = [c.maxU, metricRow?.max_u].filter((v): v is number => typeof v === 'number' && v > 0);
          const maxAllowed = limits.length ? Math.min(...limits) : null;
          if (maxAllowed !== null && c.pointsU > maxAllowed) {
            localIssue('SCORE_EXCEEDS_MAX', `指标 ${c.metricCode} 分数 ${formatPoints(c.pointsU)} 超过满分上限 ${formatPoints(maxAllowed)}`);
          }
        }
      } else if (c.pointsU !== null && c.pointsU !== undefined) {
        localIssue('SCORE_STATUS_POINTS_MISMATCH', `指标 ${c.metricCode} 状态为 ${valueStatus} 时不允许携带非空分数`);
      }

      const explicitScoreSkip = job.scoreSkips.has(c.candidateId) || job.scoreSkips.has(scopeKey(file.fileId, c.candidateId));
      const skippedInitial = personSkipped || explicitScoreSkip;
      const entry: ScorePlanEntry = {
        file, candidate: c, personKey: g.personKey, studentKey,
        studentId,
        effectiveMetricCode,
        effectiveBasis: safeBasis,
        basisConfirmed,
        pointsU: valueStatus === 'VALID' ? c.pointsU : null,
        valueStatus,
        skipped: skippedInitial,
        ...(skippedInitial ? { skipReason: personSkipped ? '身份已跳过' : '用户明确跳过该记录' } : {}),
        action: 'INSERT',
        issues: entryIssues
      };

      if (!skippedInitial && studentKey && job.targetExamId) {
        const metricRow = getMetricRow(job.targetExamId, effectiveMetricCode);
        const existing = studentId && metricRow ? getExistingScoreFact(studentId, metricRow.id) : undefined;
        const dec = directConflictDecisionFor(file.fileId, c.candidateId);
        if (dec) entry.conflictAction = dec.action;

        if (existing) {
          const same = existing.value_status === valueStatus && (existing.points_u ?? null) === (entry.pointsU ?? null) && existing.active === 1;
          if (!same) {
            if (entry.conflictAction === 'useNew') {
              entry.action = 'UPDATE';
            } else if (entry.conflictAction === 'useExisting' || entry.conflictAction === 'skip') {
              entry.skipped = true;
              entry.action = 'SKIP';
              entry.skipReason = entry.conflictAction === 'skip' ? '用户明确跳过冲突候选' : '用户确认保留已有成绩';
            } else {
              entry.action = 'UPDATE';
              localIssue('SCORE_CONFLICT', `指标 ${c.metricCode} 与已有成绩冲突：已有 ${formatPoints(existing.points_u as number | null)}（${String(existing.value_status)}），新候选 ${formatPoints(entry.pointsU)}（${valueStatus}）`, 'BLOCKER');
            }
          } else {
            entry.action = 'UNCHANGED';
          }
        } else {
          entry.action = 'INSERT';
        }
      } else if (skippedInitial) {
        entry.action = 'SKIP';
      }

      scoreEntries.push(entry);
      if (entry.skipped) {
        skipResolvedCandidateIds.add(c.candidateId);
        skipResolvedCandidateIds.add(scopeKey(file.fileId, c.candidateId));
      }
    }
  }

  // Resolve shared conflict decisions (e.g. useNew on chosen candidate supersedes other conflicting new candidates of same person+metric).
  const scoreBuckets = new Map<string, ScorePlanEntry[]>();
  for (const e of scoreEntries) {
    if (e.skipped || !e.studentKey) continue;
    const bk = `${e.studentKey}|${e.effectiveMetricCode}`;
    const arr = scoreBuckets.get(bk) || [];
    arr.push(e);
    scoreBuckets.set(bk, arr);
  }
  const useNewResolvedConflictCandidateIds = new Set<string>();
  for (const entries of scoreBuckets.values()) {
    const explicitUseNew = entries.filter((e) => e.conflictAction === 'useNew');
    const explicitUseExisting = entries.filter((e) => e.conflictAction === 'useExisting');
    const explicitSkip = entries.filter((e) => e.conflictAction === 'skip');
    const chosen = explicitUseNew[0];
    if (chosen) {
      for (const e of entries) {
        if (e === chosen) continue;
        e.skipped = true;
        e.action = 'SKIP';
        e.skipReason = '教师已选定另一新值候选';
        e.issues = e.issues.filter((i) => i.code !== 'SCORE_CONFLICT');
      }
      chosen.issues = chosen.issues.filter((i) => i.code !== 'SCORE_CONFLICT');
      useNewResolvedConflictCandidateIds.add(chosen.candidate.candidateId);
      continue;
    }
    if (explicitUseExisting.length || explicitSkip.length) {
      for (const e of entries) {
        if (!e.conflictAction) {
          e.skipped = true;
          e.action = 'SKIP';
          e.skipReason = '同指标冲突已由教师统一决定';
        }
      }
      continue;
    }
    // Intra-job different values without DB row conflict decision: detect differing active values.
    const nonDbBlocked = entries.filter((e) => e.action === 'INSERT');
    const distinctValues = new Set(nonDbBlocked.map((e) => `${e.valueStatus}:${e.pointsU}`));
    if (nonDbBlocked.length > 1 && distinctValues.size > 1) {
      for (let i = 1; i < nonDbBlocked.length; i++) {
        const e = nonDbBlocked[i];
        if (e.issues.some((x) => x.code === 'SCORE_CONFLICT')) continue;
        const msg = `同一学生在本次导入的不同来源中指标 ${e.candidate.metricCode} 数值不一致（${formatPoints(nonDbBlocked[0].pointsU)} vs ${formatPoints(e.pointsU)}），需选择 useNew/useExisting/skip`;
        e.issues.push({ severity: 'BLOCKER', code: 'SCORE_CONFLICT', message: msg, candidateId: e.candidate.candidateId, sourceRef: e.candidate.sourceLocator.id });
        pushInternalIssue(issues, 'BLOCKER', 'SCORE_CONFLICT', msg, { candidateId: e.candidate.candidateId, sourceRef: e.candidate.sourceLocator.id, fileId: e.file.fileId, locator: e.candidate.sourceLocator });
      }
    }
  }

  // Remove any SCORE_CONFLICT issues belonging to skipped score entries.
  const skippedScoreCandidateIds = new Set(scoreEntries.filter((e) => e.skipped).map((e) => e.candidate.candidateId));
  for (const id of skippedScoreCandidateIds) skipResolvedCandidateIds.add(id);

  job.scoreEntries = scoreEntries;

  // Rank entries.
  const findKnownValidCount = (metricCode: string, scopeType: ScopeType, populationKey: string): number | null => {
    if (!job.targetExamId) return null;
    const metric = getMetricRow(job.targetExamId, metricCode);
    if (!metric) return null;
    const cohort = db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(job.targetExamId, scopeType, populationKey) as { id: string } | undefined;
    if (cohort) {
      const mp = db.prepare(`SELECT valid_count FROM metric_population WHERE metric_id=? AND cohort_id=? AND count_basis <> 'UNKNOWN' AND valid_count IS NOT NULL`).get(metric.id, cohort.id) as { valid_count: number } | undefined;
      if (mp) return mp.valid_count;
    }
    const byScope = db.prepare(`
      SELECT mp.valid_count FROM metric_population mp JOIN exam_cohort ec ON ec.id=mp.cohort_id
      WHERE mp.metric_id=? AND ec.scope_type=? AND mp.count_basis <> 'UNKNOWN' AND mp.valid_count IS NOT NULL LIMIT 1
    `).get(metric.id, scopeType) as { valid_count: number } | undefined;
    return byScoreOrNull(byScope);
  };
  const byScoreOrNull = (r?: { valid_count: number }): number | null => (r ? r.valid_count : null);

  const rankEntries: RankPlanEntry[] = [];
  for (const [pk, items] of itemsByPerson) {
    const g = groupMap.get(pk)!;
    const personSkipped = g.identityState === 'SKIPPED';
    for (const { file, c: r } of items.ranks) {
      const scopeType: ScopeType = (SCOPE_TYPES.has(r.scopeType) ? r.scopeType : 'OTHER') as ScopeType;
      const populationKey = r.populationKey || `${scopeType}:${r.scopeLabel || scopeType}`;
      const status = r.status || 'VALID';
      const rankValue = status === 'VALID' ? r.rankValue : null;
      const basisDecision = job.basisDecisions.get(r.metricCode);
      const relatedScore = scoreEntries.find((se) => se.personKey === pk && se.candidate.metricCode === r.metricCode && !se.skipped);
      const effectiveMetricCode = relatedScore
        ? relatedScore.effectiveMetricCode
        : effectiveMetricCodeFor(db, job.targetExamId, r.metricCode, basisDecision?.basis || 'RAW');

      const studentId = g.identityState === 'CONFIRMED_EXISTING' ? (g.studentId || null) : null;
      const studentKey = g.identityState === 'CONFIRMED_NEW' ? `new:${g.personKey}` : studentId;
      const entry: RankPlanEntry = {
        file, candidate: r, personKey: g.personKey, studentId,
        effectiveMetricCode, rankValue, status,
        skipped: personSkipped, action: 'INSERT', issues: []
      };

      const addRankIssue = (code: string, msg: string, sev: Issue['severity'] = 'BLOCKER') => {
        entry.issues.push({ severity: sev, code, message: msg, candidateId: r.candidateId, sourceRef: r.sourceLocator.id });
        pushInternalIssue(issues, sev, code, msg, { candidateId: r.candidateId, sourceRef: r.sourceLocator.id, fileId: file.fileId, locator: r.sourceLocator });
      };

      const explicitRankSkip = job.scoreSkips.has(r.candidateId) || job.scoreSkips.has(scopeKey(file.fileId, r.candidateId));
      if (personSkipped || explicitRankSkip) {
        entry.skipped = true;
        entry.action = 'SKIP';
        skipResolvedCandidateIds.add(r.candidateId);
        skipResolvedCandidateIds.add(scopeKey(file.fileId, r.candidateId));
      } else {
        if (status === 'VALID') {
          if (rankValue === null || !Number.isInteger(rankValue) || rankValue < 1) {
            addRankIssue('RANK_INVALID_VALUE', `指标 ${r.metricCode} 名次 ${String(r.rankValue)} 非法（须为 >=1 的整数）`);
          } else {
            const validCount = findKnownValidCount(effectiveMetricCode, scopeType, populationKey);
            if (validCount !== null && rankValue > validCount) {
              addRankIssue('RANK_EXCEEDS_POPULATION', `指标 ${r.metricCode} 名次 ${rankValue} 超过已知同口径有效人数 N=${validCount}`);
            }
          }
        }

        // DB rank conflict check (origin='SOURCE').
        if (job.targetExamId && studentId) {
          const metricRow = getMetricRow(job.targetExamId, effectiveMetricCode);
          const part = db.prepare('SELECT id FROM participant WHERE exam_id=? AND student_id=?').get(job.targetExamId, studentId) as { id: string } | undefined;
          const cohort = db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(job.targetExamId, scopeType, populationKey) as { id: string } | undefined;
          let existingRank: { rank_value: number | null; status: string; active: number } | undefined;
          let hasScoreFact = false;
          if (metricRow && part) {
            const sf = db.prepare('SELECT id, active FROM score_fact WHERE participant_id=? AND metric_id=?').get(part.id, metricRow.id) as { id: string; active: number } | undefined;
            if (sf) {
              hasScoreFact = true;
              if (cohort) {
                existingRank = db.prepare(`SELECT rank_value, status, active FROM rank_fact WHERE score_fact_id=? AND cohort_id=? AND origin='SOURCE'`).get(sf.id, cohort.id) as { rank_value: number | null; status: string; active: number } | undefined;
              }
            }
          }
          const dec = directConflictDecisionFor(file.fileId, r.candidateId);
          if (dec) entry.conflictAction = dec.action;

          const scoreWillBeInserted = scoreEntries.some((se) => se.personKey === pk && se.effectiveMetricCode === effectiveMetricCode && !se.skipped && (se.action === 'INSERT' || se.action === 'UPDATE'));
          if (!hasScoreFact && !scoreWillBeInserted) {
            entry.skipped = true;
            entry.action = 'SKIP';
            entry.skipReason = '对应科目分数候选被跳过且库中无对应成绩，跳过排名';
            addRankIssue('RANK_SCORE_MISSING', `指标 ${r.metricCode} 无对应成绩事实，排名不硬造分数事实而跳过`, 'WARNING');
          } else if (existingRank) {
            const same = existingRank.rank_value === rankValue && existingRank.status === status && existingRank.active === 1;
            if (!same) {
              if (entry.conflictAction === 'useNew') {
                entry.action = 'UPDATE';
                useNewResolvedConflictCandidateIds.add(r.candidateId);
              } else if (entry.conflictAction === 'useExisting' || entry.conflictAction === 'skip') {
                entry.skipped = true;
                entry.action = 'SKIP';
              } else {
                entry.action = 'UPDATE';
                addRankIssue('RANK_CONFLICT', `指标 ${r.metricCode} 在 ${scopeType} 范围内的排名与已有排名冲突（已有 ${String(existingRank.rank_value)}，新候选 ${String(rankValue)}），需确认 useExisting/useNew/skip`);
              }
            } else {
              entry.action = 'UNCHANGED';
            }
          } else {
            entry.action = 'INSERT';
          }
        } else {
          // Either new student or non-DB score check later.
          if (studentKey) {
            const hasScoreInJob = scoreEntries.some((se) => se.studentKey === studentKey && se.effectiveMetricCode === effectiveMetricCode && !se.skipped);
            if (!hasScoreInJob) {
              entry.skipped = true;
              entry.action = 'SKIP';
              entry.skipReason = '本批无对应成绩候选可挂载排名';
              addRankIssue('RANK_SCORE_MISSING', `指标 ${r.metricCode} 无对应成绩候选，排名跳过且不生成空成绩`, 'WARNING');
            }
          }
        }
        if (entry.skipped) {
          skipResolvedCandidateIds.add(r.candidateId);
          skipResolvedCandidateIds.add(scopeKey(file.fileId, r.candidateId));
        }
      }
      rankEntries.push(entry);
    }
  }
  job.rankEntries = rankEntries;

  // Questions normalization (dedupe by subject+externalCode, keep PAPER_SUMMARY nodes).
  const questionMap = new Map<string, NormalizedQuestionEntry>();
  for (const f of activeFiles) {
    for (const q of f.candidates.questions) {
      const subjectCode = q.subjectCode || job.subjectCode || inferHistorySubjectForFile(job, f) || 'history';
      const key = `${subjectCode}|${q.externalCode}`;
      if (!questionMap.has(key)) {
        questionMap.set(key, { file: f, candidate: q, subjectCode });
      }
    }
  }

  // Explicit question scores from parser.
  for (const [pk, items] of itemsByPerson) {
    const g = groupMap.get(pk)!;
    for (const { file, c } of items.qscores) {
      const studentId = g.identityState === 'CONFIRMED_EXISTING' ? (g.studentId || null) : null;
      const skipped = g.identityState === 'SKIPPED';
      const st = (c.status || 'VALID') as QuestionScoreCandidate['status'];
      const pointsU = st === 'VALID' ? c.pointsU : null;
      if (!skipped && st === 'VALID' && (pointsU === null || !Number.isInteger(pointsU) || pointsU < 0)) {
        pushInternalIssue(issues, 'BLOCKER', 'QUESTION_SCORE_INVALID', `逐题分候选 ${c.questionExternalCode} 分数状态与数值不合法`, {
          candidateId: c.candidateId, sourceRef: c.sourceLocator?.id, fileId: file.fileId, locator: c.sourceLocator
        });
      }
      job.explicitQuestionScores.push({ file, candidate: c, personKey: pk, studentId, pointsU, status: st, skipped });
    }
  }

  // History raw-list reconstruction.
  if (hasHistoryMode) {
    const histFile = activeFiles.find((f) => (f.adapterId || f.mapping?.adapterId) === 'exam.history-analysis.v1') || activeFiles.find((f) => f.candidates.historyRawLists.length > 0) || activeFiles[0];
    const subjectCode = job.subjectCode || optionSubjectCode(histFile) || inferHistorySubjectForFile(job, histFile) || 'history';
    job.subjectCode = subjectCode;

    const rawListItems = activeFiles.flatMap((f) => f.candidates.historyRawLists.map((item) => ({ file: f, item })));
    const leafCodesInQuestions = new Set([...questionMap.values()].filter((x) => x.candidate.nodeKind === 'LEAF').map((x) => x.candidate.externalCode));
    const filteredRawLists = questionMap.size
      ? rawListItems.filter((x) => leafCodesInQuestions.has(x.item.externalCode))
      : rawListItems;

    // Ensure every leaf in historyRawLists has a question entry.
    for (const { file, item } of filteredRawLists) {
      const key = `${subjectCode}|${item.externalCode}`;
      if (!questionMap.has(key)) {
        const loc = file.candidates.sourceRefs.find((s) => s.id === item.sourceRefId) || {
          id: item.sourceRefId || `list:${item.externalCode}`, sheetName: file.candidates.sourceRefs[0]?.sheetName || null,
          cellRange: null, rowNumber: item.rowNumber ?? null, columnLabel: null, sourceKind: 'DIRECT_CELL' as const,
          locator: { rowNumber: item.rowNumber }, description: `题 ${item.externalCode} 名单`
        };
        const synthetic: QuestionCandidate = {
          candidateId: `q_leaf_${item.externalCode}`,
          sourceLocator: loc,
          rawText: item.externalCode,
          confidence: 0.9,
          subjectCode,
          externalCode: item.externalCode,
          displayNumber: item.externalCode,
          nodeKind: 'LEAF',
          maxU: item.maxU,
          countInTotal: true,
          displayOrder: questionMap.size + 1
        };
        questionMap.set(key, { file, candidate: synthetic, subjectCode });
      }
    }

    // Effective student set S from confirmed VALID scores in job and DB.
    const sMap = new Map<string, { studentKey: string; studentId: string | null; displayName: string; officialRawU: number | null }>();
    const dbRows = job.targetExamId ? (db.prepare(`
      SELECT s.id AS student_id, s.display_name AS display_name, sf.points_u AS points_u
      FROM score_fact sf
      JOIN participant p ON p.id = sf.participant_id
      JOIN score_metric sm ON sm.id = sf.metric_id
      LEFT JOIN exam_subject es ON es.id = sm.exam_subject_id
      JOIN student s ON s.id = p.student_id
      WHERE p.exam_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.points_u IS NOT NULL
        AND s.status='ACTIVE' AND sm.kind='SUBJECT' AND (es.subject_code=? OR sm.metric_code LIKE ?)
    `).all(job.targetExamId, subjectCode, `subject:${subjectCode}:%`) as Array<{ student_id: string; display_name: string; points_u: number }>) : [];
    for (const r of dbRows) {
      if (!sMap.has(r.student_id)) {
        sMap.set(r.student_id, { studentKey: r.student_id, studentId: r.student_id, displayName: r.display_name, officialRawU: r.points_u });
      }
    }
    for (const e of scoreEntries) {
      if (e.skipped || e.valueStatus !== 'VALID' || e.pointsU === null || !e.studentKey) continue;
      const cSubj = e.candidate.subjectCode || METRIC_CODE_TO_SUBJECT(e.candidate.metricCode);
      if (e.candidate.kind !== 'SUBJECT' && !cSubj) continue;
      if (cSubj !== subjectCode) continue;
      const dispName = e.candidate.studentName;
      const existing = sMap.get(e.studentId || e.studentKey);
      if (existing) {
        existing.officialRawU = e.pointsU;
        if (!existing.displayName) existing.displayName = dispName;
      } else {
        sMap.set(e.studentKey, { studentKey: e.studentKey, studentId: e.studentId, displayName: dispName, officialRawU: e.pointsU });
      }
    }

    // Apply explicit effective set filter if teacher confirmed specific IDs.
    if (job.effectiveSetDecision?.confirmed && job.effectiveSetDecision.studentIds.length) {
      const allow = new Set(job.effectiveSetDecision.studentIds);
      for (const k of [...sMap.keys()]) {
        const entry = sMap.get(k)!;
        if (!allow.has(k) && (!entry.studentId || !allow.has(entry.studentId))) sMap.delete(k);
      }
    }

    const expectedS = findExpectedEffectiveCount(activeFiles, questionMap, groupMap, job);
    let confirmedEffectiveSet = true;
    const setBlockerStart = issues.length;
    if (expectedS !== null && sMap.size !== expectedS) {
      pushInternalIssue(issues, 'BLOCKER', 'EFFECTIVE_SET_SIZE_MISMATCH', `该科已确认有效实考人数 S=${sMap.size} 与来源班级全卷实考人数 ${expectedS} 不一致，拒绝盲补满分；请核对身份/缺考或确认实考集合`, {
        candidateId: `effective-set:${subjectCode}`, allowedActions: ['confirmEffectiveSet', 'skipDerivedQuestions']
      });
      confirmedEffectiveSet = false;
    } else if (expectedS === null && !job.effectiveSetDecision?.confirmed) {
      pushInternalIssue(issues, 'BLOCKER', 'EFFECTIVE_SET_UNCONFIRMED', '来源班级全卷实考人数未知且未经 confirmEffectiveSet 确认，禁止按缺席推满分', {
        candidateId: `effective-set:${subjectCode}`, allowedActions: ['confirmEffectiveSet', 'skipDerivedQuestions']
      });
      confirmedEffectiveSet = false;
    }
    const setBlockers = issues.splice(setBlockerStart);

    const leaves: ReconstructLeafInput[] = filteredRawLists.map(({ item }) => ({
      externalCode: item.externalCode,
      maxU: item.maxU,
      listText: item.listText,
      sourceRefId: item.sourceRefId,
      rowNumber: item.rowNumber
    }));
    // Bind each externalCode's list to its originating file for source_ref provenance at commit.
    const listFileByCode = new Map<string, { file: InternalFile; rowNumber?: number; cellRange?: string | null }>();
    for (const { file, item } of filteredRawLists) {
      const srcLoc = file.candidates.sourceRefs.find((s) => s.id === item.sourceRefId);
      listFileByCode.set(item.externalCode, { file, rowNumber: item.rowNumber ?? srcLoc?.rowNumber ?? undefined, cellRange: srcLoc?.cellRange || null });
    }

    const semantics = histFile.mapping?.options?.listSemantics || 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED';
    const recon = reconstructFromNonFullLists({
      leaves,
      effectiveStudents: [...sMap.values()].map((s) => ({ studentKey: s.studentKey, displayName: s.displayName, officialRawU: s.officialRawU })),
      semantics,
      confirmedEffectiveSet: confirmedEffectiveSet || job.skipDerivedQuestions,
      fullListMeaningConfirmed: true
    });

    const maxUByCode = new Map(leaves.map((l) => [l.externalCode, l.maxU]));

    if (job.skipDerivedQuestions) {
      pushInternalIssue(issues, 'WARNING', 'DERIVED_QUESTIONS_SKIPPED', '教师已选择 skipDerivedQuestions：放弃按名单推断逐题分，仅提交题目结构、群体统计与已显式导入事实', {
        candidateId: `effective-set:${subjectCode}`
      });
      // Do not re-add setBlockers; keep non-reconstruction blockers only.
      job.derivedQuestionScores = [];
      job.derivedReconciles = [];
    } else {
      for (const b of setBlockers) issues.push(b);
      for (const ri of recon.issues) {
        pushInternalIssue(issues, ri.severity, ri.code, ri.message, {
          candidateId: ri.candidateId || `history-leaf:${ri.sourceRef || ''}`,
          sourceRef: ri.sourceRef || undefined,
          fileId: histFile.fileId,
          allowedActions: ri.allowedActions || (ri.severity === 'BLOCKER' ? ['skipDerivedQuestions'] : undefined)
        });
      }
      const anyListBlocker = recon.issues.some((i) => i.severity === 'BLOCKER');
      if (recon.canCommitVerified && !anyListBlocker) {
        job.derivedQuestionScores = recon.scores.map((s): DerivedQuestionScoreEntry => {
          const lf = listFileByCode.get(s.externalCode);
          const listLoc = lf?.file.candidates.sourceRefs.find((x) => x.id === s.sourceRefId);
          return {
            studentKey: s.studentKey,
            subjectCode,
            externalCode: s.externalCode,
            pointsU: s.pointsU,
            status: s.status,
            origin: s.origin,
            quality: s.quality,
            ruleDerived: s.ruleDerived,
            fullMarkU: maxUByCode.get(s.externalCode) ?? null,
            listSourceRefId: s.sourceRefId,
            listFileId: lf?.file.fileId || histFile.fileId,
            ...(lf?.rowNumber !== undefined ? { listRowNumber: lf.rowNumber } : {}),
            ...(listLoc?.cellRange || lf?.cellRange ? { listCellRange: listLoc?.cellRange || lf?.cellRange || undefined } : {})
          };
        });
        job.derivedReconciles = recon.reconciles.map((r): DerivedReconcileEntry => ({
          studentKey: r.studentKey,
          subjectCode,
          leafSumU: r.leafSumU,
          officialRawU: r.officialRawU,
          deltaU: r.deltaU,
          state: r.state
        }));
      } else {
        job.derivedQuestionScores = [];
        job.derivedReconciles = [];
      }
    }

    job.historyContext = { subjectCode, expectedS, actualS: sMap.size, confirmedEffectiveSet: job.skipDerivedQuestions || (confirmedEffectiveSet && recon.canCommitVerified) };
  }

  job.questions = [...questionMap.values()];
  for (const f of activeFiles) {
    for (const g of f.candidates.groupStats) {
      job.groupStats.push({ file: f, candidate: g, skipped: false });
    }
  }

  // Include parser issues (keep BLOCKERs not already resolved by skip; dedupe later).
  for (const f of activeFiles) {
    if (f.ruleWarning) {
      pushInternalIssue(issues, 'WARNING', 'RULE_FINGERPRINT_CHANGED', f.ruleWarning, { candidateId: f.fileId, fileId: f.fileId });
    }
    for (const pi of f.candidates.parseIssues) {
      if (pi.severity === 'BLOCKER' && pi.candidateId && skipResolvedCandidateIds.has(pi.candidateId)) continue;
      if (pi.code === 'SCORE_BASIS_UNCONFIRMED' && pi.severity === 'WARNING') {
        // Informational duplicate of basis blocker; suppress once basis confirmed for all OTHER metrics, otherwise keep single summary warning.
        if (metricCodesNeedingBasis.size === 0) continue;
      }
      pushInternalIssue(issues, pi.severity, pi.code, pi.message, {
        ...(pi.candidateId ? { candidateId: pi.candidateId } : {}),
        ...(pi.sourceRef ? { sourceRef: pi.sourceRef } : {}),
        fileId: f.fileId,
        locator: pi.sourceRef ? (locatorIndex.get(`${f.fileId}|${pi.sourceRef}`) || locatorIndex.get(pi.sourceRef) || null) : null,
        ...(pi.allowedActions ? { allowedActions: pi.allowedActions } : {})
      });
    }
    for (const w of f.parseWarnings || []) {
      pushInternalIssue(issues, 'WARNING', 'PARSE_SOURCE_WARNING', w, { fileId: f.fileId });
    }
  }
  for (const w of job.lastPersistedFpWarnings) {
    pushInternalIssue(issues, 'WARNING', 'RULE_FINGERPRINT_CHANGED', w, { fileId: 'job' });
  }

  // Deduplicate issues deterministically, dropping blockers that belong to skipped persons/candidates or resolved conflicts.
  const seenIssueKeys = new Set<string>();
  const deduped: InternalIssue[] = [];
  for (const item of issues) {
    if (item.issue.severity === 'BLOCKER' && item.issue.candidateId) {
      if (skipResolvedCandidateIds.has(item.issue.candidateId) && item.issue.code !== 'FILE_MAPPING_REQUIRED') continue;
      if (useNewResolvedConflictCandidateIds.has(item.issue.candidateId) && (item.issue.code === 'SCORE_CONFLICT' || item.issue.code === 'RANK_CONFLICT')) continue;
    }
    const k = `${item.issue.severity}|${item.issue.code}|${item.issue.candidateId || ''}|${item.issue.sourceRef || ''}|${item.issue.message}`;
    if (seenIssueKeys.has(k)) continue;
    seenIssueKeys.add(k);
    deduped.push(item);
  }
  job.internalIssues = deduped;
  job.issues = deduped.map((x) => x.issue);

  const blockers = job.issues.filter((i) => i.severity === 'BLOCKER').length;

  // Proposed changes & preview rows.
  const proposed = { insert: 0, update: 0, unchanged: 0, skip: 0 };
  const previewRows: PreviewRow[] = [];
  const addProposed = (action: 'INSERT' | 'UPDATE' | 'UNCHANGED' | 'SKIP') => {
    if (action === 'INSERT') proposed.insert++;
    else if (action === 'UPDATE') proposed.update++;
    else if (action === 'UNCHANGED') proposed.unchanged++;
    else proposed.skip++;
  };

  // Count students, memberships, participants for non-skipped confirmed persons.
  let affectedStudents = 0;
  const issueMapByCandidate = new Map<string, Issue[]>();
  for (const ii of deduped) {
    if (!ii.issue.candidateId) continue;
    const arr = issueMapByCandidate.get(ii.issue.candidateId) || [];
    arr.push(ii.issue);
    issueMapByCandidate.set(ii.issue.candidateId, arr);
  }

  for (const g of job.persons) {
    if (g.identityState === 'SKIPPED') {
      for (const a of g.anchors) {
        addProposed('SKIP');
        previewRows.push({
          candidateId: a.candidateId, kind: a.kind === 'ROSTER' ? 'roster' : 'participant', label: '已跳过人员记录',
          display: { name: g.displayName, personKey: g.personKey, reason: '身份已跳过' }, action: 'SKIP', status: 'SKIPPED', issues: []
        });
      }
      continue;
    }
    if (g.identityState === 'CONFIRMED_NEW') { addProposed('INSERT'); affectedStudents++; }
    else if (g.identityState === 'CONFIRMED_EXISTING') {
      affectedStudents++;
      addProposed('UNCHANGED');
    }

    // Roster membership proposal.
    if (g.hasRoster) {
      const mClassId = g.classId || job.rosterClassId || job.targetClassId || null;
      if (mClassId && g.studentId) {
        const existingM = db.prepare(`SELECT 1 FROM class_membership WHERE student_id=? AND class_id=? AND status='ACTIVE' LIMIT 1`).get(g.studentId, mClassId);
        addProposed(existingM ? 'UNCHANGED' : 'INSERT');
      } else if (mClassId && g.isNew) {
        addProposed('INSERT');
      }
    }

    // Participant proposal.
    if (g.hasExamParticipantData && job.targetExamId && (g.identityState === 'CONFIRMED_EXISTING' || g.identityState === 'CONFIRMED_NEW')) {
      const existingP = g.studentId ? db.prepare('SELECT * FROM participant WHERE exam_id=? AND student_id=?').get(job.targetExamId, g.studentId) as Record<string, unknown> | undefined : undefined;
      if (!existingP) addProposed('INSERT');
      else {
        const needsFill = (existingP.class_label_snapshot === null && g.classLabel !== null) || (existingP.selection_group_snapshot === null && g.selectionGroup !== null);
        addProposed(needsFill ? 'UPDATE' : 'UNCHANGED');
      }
    }

    previewRows.push({
      candidateId: g.repCandidateId,
      kind: 'person',
      label: g.identityState === 'CONFIRMED_NEW' ? '新建学生身份' : g.identityState === 'CONFIRMED_EXISTING' ? '关联已有学生' : '身份待确认',
      display: {
        name: g.displayName, personKey: g.personKey, identityState: g.identityState,
        studentId: g.studentId || null, classLabel: g.classLabel, classId: g.classId,
        suggestedStudentIds: g.match.candidates.map((c) => c.studentId)
      },
      action: g.identityState === 'CONFIRMED_NEW' ? 'INSERT' : g.identityState === 'CONFIRMED_EXISTING' ? 'UNCHANGED' : 'SKIP',
      status: g.identityState,
      issues: issueMapByCandidate.get(g.repCandidateId) || []
    });
  }

  const countedScoreKeys = new Set<string>();
  for (const e of scoreEntries) {
    const key = `${e.studentKey || e.personKey}|${e.effectiveMetricCode}`;
    if (!e.skipped && countedScoreKeys.has(key)) continue; // same key duplicate handled once in proposed summary
    countedScoreKeys.add(key);
    addProposed(e.action);
    previewRows.push({
      candidateId: e.candidate.candidateId,
      kind: 'score',
      label: e.candidate.metricLabel || e.candidate.metricCode,
      display: {
        studentName: e.candidate.studentName, metricCode: e.candidate.metricCode, effectiveMetricCode: e.effectiveMetricCode,
        scoreBasis: e.effectiveBasis, pointsU: e.pointsU, valueStatus: e.valueStatus,
        fileName: e.file.displayName, locator: e.candidate.sourceLocator.cellRange || e.candidate.sourceLocator.rowNumber
      },
      action: e.action,
      status: e.valueStatus,
      issues: e.issues
    });
  }

  const countedRankKeys = new Set<string>();
  for (const e of rankEntries) {
    const scopeType = SCOPE_TYPES.has(e.candidate.scopeType) ? e.candidate.scopeType : 'OTHER';
    const pop = e.candidate.populationKey || `${scopeType}:${e.candidate.scopeLabel}`;
    const key = `${e.studentId || e.personKey}|${e.effectiveMetricCode}|${scopeType}|${pop}`;
    if (!e.skipped && countedRankKeys.has(key)) continue;
    countedRankKeys.add(key);
    addProposed(e.action);
    previewRows.push({
      candidateId: e.candidate.candidateId,
      kind: 'rank',
      label: e.candidate.scopeLabel || scopeType,
      display: { studentName: e.candidate.studentName, metricCode: e.candidate.metricCode, scopeType, rankValue: e.rankValue, rankStatus: e.status },
      action: e.action,
      status: e.status,
      issues: e.issues
    });
  }

  // Question proposals (action classification).
  for (const q of job.questions) {
    let action: 'INSERT' | 'UPDATE' | 'UNCHANGED' | 'SKIP' = 'INSERT';
    if (job.targetExamId) {
      const es = db.prepare('SELECT id FROM exam_subject WHERE exam_id=? AND subject_code=?').get(job.targetExamId, q.subjectCode) as { id: string } | undefined;
      const existingQ = es ? db.prepare('SELECT * FROM question WHERE exam_subject_id=? AND external_code=?').get(es.id, q.candidate.externalCode) as Record<string, unknown> : undefined;
      if (existingQ) {
        const countIn = q.candidate.nodeKind === 'LEAF' ? 1 : q.candidate.nodeKind === 'PAPER_SUMMARY' ? 0 : (q.candidate.countInTotal ? 1 : 0);
        const changed = existingQ.display_number !== q.candidate.displayNumber || existingQ.max_u !== q.candidate.maxU || existingQ.count_in_total !== countIn;
        action = changed ? 'UPDATE' : 'UNCHANGED';
      }
    }
    addProposed(action);
    previewRows.push({
      candidateId: q.candidate.candidateId, kind: 'question', label: `题 ${q.candidate.displayNumber}`,
      display: { subjectCode: q.subjectCode, externalCode: q.candidate.externalCode, nodeKind: q.candidate.nodeKind, maxU: q.candidate.maxU, countInTotal: q.candidate.countInTotal },
      action, status: q.candidate.nodeKind, issues: []
    });
  }

  // Question score proposals (explicit + derived; only approximate INSERT vs UNCHANGED to keep preview fast).
  for (const qs of job.explicitQuestionScores) {
    const action = qs.skipped ? 'SKIP' : 'INSERT';
    addProposed(action);
    previewRows.push({
      candidateId: qs.candidate.candidateId, kind: 'questionScore', label: `逐题 ${qs.candidate.questionExternalCode}`,
      display: { studentName: qs.candidate.studentName, externalCode: qs.candidate.questionExternalCode, pointsU: qs.pointsU, status: qs.status, origin: qs.candidate.origin },
      action, status: qs.status, issues: []
    });
  }
  for (let i = 0; i < job.derivedQuestionScores.length; i++) {
    addProposed('INSERT');
  }

  // Group metric proposals.
  for (const gs of job.groupStats) {
    if (gs.skipped) { addProposed('SKIP'); continue; }
    let action: 'INSERT' | 'UPDATE' | 'UNCHANGED' | 'SKIP' = 'INSERT';
    if (job.targetExamId) {
      const g = gs.candidate;
      const cohort = db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(job.targetExamId, g.cohortScope, g.populationKey || g.cohortLabel) as { id: string } | undefined;
      const qId = resolveQuestionIdForGroupStatPreview(db, job.targetExamId, g);
      const mId = g.metricCode ? (db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(job.targetExamId, g.metricCode) as { id: string } | undefined)?.id || '' : '';
      if (cohort) {
        const nk = [mId, cohort.id, qId || '', g.metricKind, JSON.stringify(g.threshold || '')].join('|');
        const ex = db.prepare('SELECT value_num FROM group_metric WHERE natural_key=?').get(nk) as { value_num: number | null } | undefined;
        if (ex) action = ex.value_num === g.valueNum ? 'UNCHANGED' : 'UPDATE';
      }
    }
    addProposed(action);
    previewRows.push({
      candidateId: gs.candidate.candidateId, kind: 'groupStat', label: `群体统计 ${gs.candidate.metricKind}`,
      display: { cohortScope: gs.candidate.cohortScope, cohortLabel: gs.candidate.cohortLabel, metricKind: gs.candidate.metricKind, valueNum: gs.candidate.valueNum, validCount: gs.candidate.validCount },
      action, status: gs.candidate.cohortScope, issues: []
    });
  }

  job.proposedCounts = proposed;
  job.previewRows = previewRows.slice(0, 5000);
  job.affectedStudentCount = affectedStudents;
  job.candidateCounts = {
    ...rawCounts,
    questionScores: job.explicitQuestionScores.length + job.derivedQuestionScores.length,
    derivedQuestionScores: job.derivedQuestionScores.length,
    persons: job.persons.length,
    unresolvedPersons: job.persons.filter((p) => p.identityState === 'PENDING').length
  };

  // Phase transitions (never override terminal commit/cancel states).
  const freePhases: InternalJob['phase'][] = ['DISCOVERING', 'PARSING', 'NEEDS_MAPPING', 'VALIDATING', 'NEEDS_RESOLUTION', 'READY', 'FAILED'];
  if (freePhases.includes(job.phase)) {
    const totalCandidates = rawCounts.roster + rawCounts.participants + rawCounts.scores + rawCounts.ranks + rawCounts.questions;
    if (job.files.length > 0 && activeFiles.length === 0 && unmappedFiles.length === 0) {
      if (failedFiles.length > 0 && skippedFiles.length < job.files.length) {
        job.phase = 'FAILED';
        job.message = '所有待导入文件均解析失败，未生成可提交候选，请检查文件后重新导入';
      } else if (totalCandidates === 0 && blockers === 0) {
        job.phase = 'READY';
        job.message = '所有文件均已跳过，无可提交候选';
      }
    } else if (unmappedFiles.length > 0) {
      job.phase = 'NEEDS_MAPPING';
      job.message = `有 ${unmappedFiles.length} 个文件待确认映射（其余文件已解析出 ${totalCandidates} 个候选）；请应用映射或明确 skipFile 跳过未知文件`;
    } else if (blockers > 0) {
      job.phase = 'NEEDS_RESOLUTION';
      job.message = `校验发现 ${blockers} 个阻断问题（身份确认、口径确认或数据冲突），请处理后重新预览`;
    } else {
      job.phase = 'READY';
      job.message = failedFiles.length > 0
        ? `校验通过，可预览提交（注意：${failedFiles.length} 个文件解析失败将不会导入）`
        : '校验通过，可生成预览并确认提交';
    }
  }
  job.updatedAt = new Date().toISOString();
}

function resolveQuestionIdForGroupStatPreview(db: ServiceContext['dbm']['db'], examId: string, g: GroupStatCandidate): string | null {
  if (!g.questionExternalCode) return null;
  const subjectCode = g.subjectCode || 'history';
  const row = db.prepare(`
    SELECT q.id FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
    WHERE es.exam_id=? AND es.subject_code=? AND q.external_code=? LIMIT 1
  `).get(examId, subjectCode, g.questionExternalCode) as { id: string } | undefined;
  return row?.id || null;
}

function inferHistorySubjectForFile(_job: InternalJob, f: InternalFile): string | null {
  const sheetNames = (f.regionsSummary || []).map((r) => r.sheetName).join(' ');
  const title = `${f.displayName} ${sheetNames} ${f.candidates.sourceRefs.map((s) => s.sheetName || '').join(' ')}`;
  for (const [zh, code] of Object.entries({
    历史: 'history', 语文: 'chinese', 数学: 'math', 英语: 'english', 物理: 'physics', 化学: 'chemistry', 生物: 'biology', 政治: 'politics', 地理: 'geography'
  })) {
    if (title.includes(zh)) return code;
  }
  return null;
}

function optionSubjectCode(f: InternalFile | undefined): string | null {
  if (!f?.mapping?.options) return null;
  const extra = f.mapping.options.extra as Record<string, unknown> | undefined;
  const direct = (f.mapping.options as Record<string, unknown>).subjectCode;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (extra && typeof extra.subjectCode === 'string' && extra.subjectCode.trim()) return extra.subjectCode.trim();
  return null;
}

function findExpectedEffectiveCount(
  activeFiles: InternalFile[],
  questionMap: Map<string, NormalizedQuestionEntry>,
  groupMap: Map<string, PersonGroup>,
  job: InternalJob
): number | null {
  void groupMap; void job;
  const summaryCodes = new Set<string>();
  for (const q of questionMap.values()) {
    if (q.candidate.nodeKind === 'PAPER_SUMMARY') summaryCodes.add(q.candidate.externalCode);
  }
  summaryCodes.add('全卷');
  const all = activeFiles.flatMap((f) => f.candidates.groupStats);
  const isFullPaper = (code?: string | null) => Boolean(code && (summaryCodes.has(code) || code.includes('全卷')));

  const fromVal = (g: GroupStatCandidate): number | null => {
    const v = g.metricKind === 'VALID_COUNT' && g.valueNum !== null && g.valueNum !== undefined ? g.valueNum : (g.validCount ?? g.valueNum);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };

  const exact = all.find((g) => g.cohortScope === 'CLASS' && g.metricKind === 'VALID_COUNT' && isFullPaper(g.questionExternalCode));
  if (exact) return fromVal(exact);
  const anyValid = all.find((g) => g.cohortScope === 'CLASS' && g.metricKind === 'VALID_COUNT');
  if (anyValid) return fromVal(anyValid);
  const byValidCount = all.find((g) => g.cohortScope === 'CLASS' && isFullPaper(g.questionExternalCode) && g.validCount !== null);
  if (byValidCount) return fromVal(byValidCount);
  return null;
}

export function computeCandidateDigest(job: InternalJob, currentRevision: number): string {
  const decisions = {
    identity: [...job.identityDecisions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    basis: [...job.basisDecisions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    conflict: [...job.conflictDecisions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    effectiveSet: job.effectiveSetDecision || null,
    skipDerived: job.skipDerivedQuestions
  };
  const files = job.files.map((f) => ({
    fileId: f.fileId, sha256: f.sha256, state: f.state, adapterId: f.adapterId,
    mapping: f.mapping || null, ruleWarning: f.ruleWarning || null
  })).sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0));

  const payload = {
    targetExamId: job.targetExamId,
    targetClassId: job.targetClassId,
    rosterClassId: job.rosterClassId,
    subjectCode: job.subjectCode || null,
    files,
    decisions,
    scores: job.scoreEntries.map((e) => [e.candidate.candidateId, e.effectiveMetricCode, e.effectiveBasis, e.pointsU, e.valueStatus, e.skipped, e.action, e.conflictAction || null]),
    ranks: job.rankEntries.map((e) => [e.candidate.candidateId, e.effectiveMetricCode, e.rankValue, e.status, e.skipped, e.action]),
    derivedCount: job.derivedQuestionScores.length,
    derivedHash: crypto.createHash('sha256').update(stableStringify(job.derivedQuestionScores.map((d) => [d.studentKey, d.externalCode, d.pointsU, d.ruleDerived]))).digest('hex'),
    questionCount: job.questions.length,
    groupStatCount: job.groupStats.length,
    blockers: job.issues.filter((i) => i.severity === 'BLOCKER').length
  };
  return crypto.createHash('sha256').update(stableStringify({ ...payload, currentRevision })).digest('hex');
}

export function describeSourceLocator(loc: SourceLocator | null | undefined): string {
  return locatorDisplayText(loc);
}
