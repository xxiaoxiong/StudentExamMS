import { AppError, newId, nowIso, type WriteGuard } from '../../shared/contracts/common';
import type { StudentDto, StudentIdentifierDto } from '../../shared/contracts/domain';
import { sha256Hex, type TxContext } from '../database/connection';
import { translateDbError } from './classes';
import { notifyMutation, type ServiceContext } from './context';
import { assertNoVerifiedIdentifierOverlap } from './identity-matcher';

type DbRow = Record<string, unknown>;
type ConflictPolicy = 'ABORT' | 'KEEP_TARGET' | 'KEEP_SECONDARY';

export interface MergePreviewResult {
  mergeToken: string;
  ids: string[];
  suggestedPrimaryId: string;
  examConflicts: Array<{ examId: string; examName: string; metricCount: number }>;
  fieldConflicts: Array<{ examId: string; metricCode: string; leftPointsU: number | null; rightPointsU: number | null }>;
  questionConflicts: Array<{ examId: string; questionId: string; externalCode: string; leftPointsU: number | null; rightPointsU: number | null }>;
  membershipOverlaps: Array<{ studentIds: string[]; classIds: string[]; fromDate: string; toDate: string | null }>;
  identifierConflicts: Array<{ kind: string; issuer: string; valueText: string; verified: boolean; studentIds: string[] }>;
  affected: {
    identifiers: number;
    memberships: number;
    participants: number;
    scores: number;
    questionScores: number;
    followups: number;
    notes: number;
  };
  canAutoMerge: boolean;
  warnings: string[];
  expiresAt: string;
  baseRevision: number;
}

export interface CommitMergeResult {
  item: StudentDto;
  primaryStudentId: string;
  secondaryIds: string[];
  mergeId: string;
  mergeRecordId: string;
  changeSetId: string | null;
  dataRevision: number;
  warnings: string[];
}

interface MergeTokenEntry {
  ids: string[];
  primarySuggested: string;
  baseRevision: number;
  createdAt: number;
  payloadHash: string;
  snapshot: Omit<MergePreviewResult, 'mergeToken' | 'warnings' | 'expiresAt' | 'baseRevision'>;
  expiresAt: number;
}

const TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TOKENS = 100;
const mergeTokenStore = new Map<string, MergeTokenEntry>();

const PK_BY_TABLE: Record<string, string> = {
  app_setting: 'key'
};
const RESTORABLE_TABLES = new Set([
  'student', 'student_identifier', 'class_membership', 'participant',
  'score_fact', 'rank_fact', 'question_score', 'followup', 'student_note'
]);

function requireGuard(guard: WriteGuard | undefined, requireReason: true): WriteGuard & { reason: string };
function requireGuard(guard: WriteGuard | undefined, requireReason: false): WriteGuard;
function requireGuard(guard: WriteGuard | undefined, requireReason: boolean): WriteGuard {
  if (!guard || !Number.isInteger(guard.expectedRevision) || guard.expectedRevision < 0) {
    throw new AppError('INVALID_ARGUMENT', '缺少有效的 expectedRevision');
  }
  if (requireReason && (typeof guard.reason !== 'string' || !guard.reason.trim())) {
    throw new AppError('INVALID_ARGUMENT', '该操作必须填写操作理由');
  }
  return guard;
}

function pkColumn(table: string): string {
  return PK_BY_TABLE[table] ?? 'id';
}

function fetchRow(db: TxContext['db'], table: string, id: string): DbRow | undefined {
  const pk = pkColumn(table);
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(table) || !/^[a-z][a-z0-9_]{0,62}$/.test(pk)) {
    throw new AppError('INVALID_ARGUMENT', '非法表名');
  }
  return db.prepare(`SELECT * FROM "${table}" WHERE "${pk}"=?`).get(id) as DbRow | undefined;
}

function requireRow(db: TxContext['db'], table: string, id: string): DbRow {
  const row = fetchRow(db, table, id);
  if (!row) throw new AppError('NOT_FOUND', '记录不存在');
  return row;
}

function rangesOverlap(aStart: string, aEnd: string | null, bStart: string, bEnd: string | null): boolean {
  return aStart <= (bEnd || '9999-12-31') && bStart <= (aEnd || '9999-12-31');
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new AppError('INVALID_ARGUMENT', '合并候选 ID 列表必须为数组');
  const list = value.map((v) => (typeof v === 'string' ? v.trim() : ''));
  if (list.some((s) => !s)) throw new AppError('INVALID_ARGUMENT', '学生 ID 不能为空');
  return list;
}

function countWhereIn(db: TxContext['db'], sql: string, params: unknown[]): number {
  return Number((db.prepare(sql).get(...params) as { c: number }).c);
}

function computeMergeSnapshot(
  ctx: ServiceContext,
  ids: string[],
  primarySuggested: string
): Omit<MergePreviewResult, 'mergeToken' | 'warnings' | 'expiresAt' | 'baseRevision'> {
  const db = ctx.dbm.db;
  const placeholders = ids.map(() => '?').join(',');
  const participants = db.prepare(`SELECT * FROM participant WHERE student_id IN (${placeholders}) ORDER BY exam_id ASC, student_id ASC, id ASC`).all(...ids) as DbRow[];

  const participantsByExam = new Map<string, DbRow[]>();
  for (const p of participants) {
    const examId = String(p.exam_id);
    const list = participantsByExam.get(examId) ?? [];
    list.push(p);
    participantsByExam.set(examId, list);
  }

  const examIds = [...participantsByExam.keys()];
  const examNames = new Map<string, string>();
  if (examIds.length) {
    const ePh = examIds.map(() => '?').join(',');
    const examRows = db.prepare(`SELECT id, name FROM exam WHERE id IN (${ePh})`).all(...examIds) as Array<{ id: string; name: string }>;
    for (const e of examRows) examNames.set(e.id, e.name);
  }

  const sharedExamIds = [...participantsByExam.entries()]
    .filter(([, list]) => new Set(list.map((p) => String(p.student_id))).size > 1)
    .map(([examId]) => examId)
    .sort();

  const allPartIds = participants.map((p) => String(p.id));
  const scoresByParticipant = new Map<string, Map<string, DbRow>>();
  const qsByParticipant = new Map<string, Map<string, DbRow>>();

  if (allPartIds.length) {
    const pPh = allPartIds.map(() => '?').join(',');
    const sfRows = db.prepare(`
      SELECT sf.*, m.metric_code FROM score_fact sf
      JOIN score_metric m ON m.id = sf.metric_id
      WHERE sf.active = 1 AND sf.participant_id IN (${pPh})
    `).all(...allPartIds) as DbRow[];
    for (const sf of sfRows) {
      const pid = String(sf.participant_id);
      const map = scoresByParticipant.get(pid) ?? new Map<string, DbRow>();
      map.set(String(sf.metric_id), sf);
      scoresByParticipant.set(pid, map);
    }

    const qsRows = db.prepare(`
      SELECT qs.*, q.external_code FROM question_score qs
      JOIN question q ON q.id = qs.question_id
      WHERE qs.active = 1 AND qs.participant_id IN (${pPh})
    `).all(...allPartIds) as DbRow[];
    for (const qs of qsRows) {
      const pid = String(qs.participant_id);
      const map = qsByParticipant.get(pid) ?? new Map<string, DbRow>();
      map.set(String(qs.question_id), qs);
      qsByParticipant.set(pid, map);
    }
  }

  const examConflicts: MergePreviewResult['examConflicts'] = [];
  const fieldConflicts: MergePreviewResult['fieldConflicts'] = [];
  const questionConflicts: MergePreviewResult['questionConflicts'] = [];

  for (const examId of sharedExamIds) {
    const rawList = participantsByExam.get(examId)!;
    const list = [...rawList].sort((a, b) => {
      const ap = a.student_id === primarySuggested ? 0 : 1;
      const bp = b.student_id === primarySuggested ? 0 : 1;
      if (ap !== bp) return ap - bp;
      const cmp = String(a.student_id).localeCompare(String(b.student_id));
      return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
    });
    const metricIdsInExam = new Set<string>();
    for (const p of list) {
      for (const metricId of (scoresByParticipant.get(String(p.id)) ?? new Map()).keys()) metricIdsInExam.add(metricId);
    }
    const metricCount = metricIdsInExam.size;
    examConflicts.push({ examId, examName: examNames.get(examId) ?? '', metricCount });

    const seenMetric = new Set<string>();
    const seenQuestion = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (String(list[i].student_id) === String(list[j].student_id)) continue;
        const leftScores = scoresByParticipant.get(String(list[i].id)) ?? new Map();
        const rightScores = scoresByParticipant.get(String(list[j].id)) ?? new Map();
        for (const [metricId, left] of leftScores) {
          const right = rightScores.get(metricId);
          if (!right) continue;
          const key = `${examId}|${metricId}`;
          if (seenMetric.has(key)) continue;
          if (left.points_u !== right.points_u || left.value_status !== right.value_status) {
            seenMetric.add(key);
            fieldConflicts.push({
              examId,
              metricCode: String(left.metric_code),
              leftPointsU: left.points_u === null ? null : Number(left.points_u),
              rightPointsU: right.points_u === null ? null : Number(right.points_u)
            });
          }
        }

        const leftQs = qsByParticipant.get(String(list[i].id)) ?? new Map();
        const rightQs = qsByParticipant.get(String(list[j].id)) ?? new Map();
        for (const [questionId, left] of leftQs) {
          const right = rightQs.get(questionId);
          if (!right) continue;
          const key = `${examId}|${questionId}`;
          if (seenQuestion.has(key)) continue;
          if (left.points_u !== right.points_u || left.status !== right.status) {
            seenQuestion.add(key);
            questionConflicts.push({
              examId,
              questionId,
              externalCode: String(left.external_code),
              leftPointsU: left.points_u === null ? null : Number(left.points_u),
              rightPointsU: right.points_u === null ? null : Number(right.points_u)
            });
          }
        }
      }
    }
  }

  const memberships = db.prepare(`SELECT * FROM class_membership WHERE student_id IN (${placeholders}) AND status='ACTIVE' AND is_primary=1 ORDER BY from_date ASC`).all(...ids) as DbRow[];
  const membershipOverlaps: MergePreviewResult['membershipOverlaps'] = [];
  const seenMembershipPairs = new Set<string>();
  for (let i = 0; i < memberships.length; i++) {
    for (let j = i + 1; j < memberships.length; j++) {
      const a = memberships[i];
      const b = memberships[j];
      if (a.student_id === b.student_id) continue;
      if (!rangesOverlap(String(a.from_date), a.to_date as string | null, String(b.from_date), b.to_date as string | null)) continue;
      const pairKey = [String(a.id), String(b.id)].sort().join('|');
      if (seenMembershipPairs.has(pairKey)) continue;
      seenMembershipPairs.add(pairKey);
      const start = String(a.from_date) > String(b.from_date) ? String(a.from_date) : String(b.from_date);
      const aEnd = a.to_date === null ? null : String(a.to_date);
      const bEnd = b.to_date === null ? null : String(b.to_date);
      const end = aEnd === null ? bEnd : bEnd === null ? aEnd : (aEnd < bEnd ? aEnd : bEnd);
      membershipOverlaps.push({
        studentIds: [String(a.student_id), String(b.student_id)].sort(),
        classIds: [...new Set([String(a.class_id), String(b.class_id)])],
        fromDate: start,
        toDate: end
      });
    }
  }

  const identifierRows = db.prepare(`SELECT * FROM student_identifier WHERE student_id IN (${placeholders})`).all(...ids) as DbRow[];
  const identifiersByValue = new Map<string, DbRow[]>();
  for (const row of identifierRows) {
    const key = `${row.issuer}|${row.kind}|${row.value_text}`;
    const arr = identifiersByValue.get(key) ?? [];
    arr.push(row);
    identifiersByValue.set(key, arr);
  }
  const identifierConflicts: MergePreviewResult['identifierConflicts'] = [];
  for (const rows of identifiersByValue.values()) {
    const sids = [...new Set(rows.map((r) => String(r.student_id)))];
    if (sids.length < 2) continue;
    const first = rows[0];
    identifierConflicts.push({
      kind: String(first.kind),
      issuer: String(first.issuer),
      valueText: String(first.value_text),
      verified: rows.some((r) => Number(r.verified) === 1),
      studentIds: sids.sort()
    });
  }

  const secondaryIds = ids.filter((id) => id !== primarySuggested);
  const sPh = secondaryIds.map(() => '?').join(',');
  const affected = {
    identifiers: countWhereIn(db, `SELECT COUNT(*) AS c FROM student_identifier WHERE student_id IN (${sPh})`, secondaryIds),
    memberships: countWhereIn(db, `SELECT COUNT(*) AS c FROM class_membership WHERE student_id IN (${sPh})`, secondaryIds),
    participants: countWhereIn(db, `SELECT COUNT(*) AS c FROM participant WHERE student_id IN (${sPh})`, secondaryIds),
    scores: countWhereIn(db, `SELECT COUNT(*) AS c FROM score_fact WHERE participant_id IN (SELECT id FROM participant WHERE student_id IN (${sPh}))`, secondaryIds),
    questionScores: countWhereIn(db, `SELECT COUNT(*) AS c FROM question_score WHERE participant_id IN (SELECT id FROM participant WHERE student_id IN (${sPh}))`, secondaryIds),
    followups: countWhereIn(db, `SELECT COUNT(*) AS c FROM followup WHERE student_id IN (${sPh})`, secondaryIds),
    notes: countWhereIn(db, `SELECT COUNT(*) AS c FROM student_note WHERE student_id IN (${sPh})`, secondaryIds)
  };

  return {
    ids: [...ids],
    suggestedPrimaryId: primarySuggested,
    examConflicts,
    fieldConflicts,
    questionConflicts,
    membershipOverlaps,
    identifierConflicts,
    affected,
    canAutoMerge: examConflicts.length === 0
  };
}

function buildPreviewWarnings(snap: Omit<MergePreviewResult, 'mergeToken' | 'warnings' | 'expiresAt' | 'baseRevision'>): string[] {
  const warnings: string[] = [];
  if (snap.examConflicts.length > 0) {
    warnings.push(`检测到 ${snap.examConflicts.length} 场同考试参与重叠，默认策略将阻止合并，须显式选择 KEEP_TARGET 或 KEEP_SECONDARY`);
  }
  if (snap.fieldConflicts.length > 0) warnings.push(`存在 ${snap.fieldConflicts.length} 项同指标得分不一致，需人工确认取舍方向`);
  if (snap.questionConflicts.length > 0) warnings.push(`存在 ${snap.questionConflicts.length} 道逐题得分冲突`);
  if (snap.membershipOverlaps.length > 0) warnings.push('候选学生存在同期主行政班重叠，合并时将保留目标主班区间并保留审计记录');
  if (snap.identifierConflicts.length > 0) warnings.push('候选学生存在相同编号文本，已验证重叠冲突项将保留原归属并提示');
  return warnings;
}

export function previewMerge(ctx: ServiceContext, input: { ids: string[] }): MergePreviewResult {
  const ids = uniqueStrings(input?.ids);
  if (ids.length < 2 || ids.length > 5 || new Set(ids).size !== ids.length) {
    throw new AppError('INVALID_ARGUMENT', '合并候选须为 2..5 个不同学生');
  }
  const ph = ids.map(() => '?').join(',');
  const rows = ctx.dbm.db.prepare(`SELECT id, status FROM student WHERE id IN (${ph})`).all(...ids) as Array<{ id: string; status: string }>;
  const statusById = new Map(rows.map((r) => [r.id, r.status]));
  for (const id of ids) {
    if (!statusById.has(id)) throw new AppError('NOT_FOUND', '合并候选学生不存在');
    if (statusById.get(id) === 'MERGED') throw new AppError('CONFLICT', '候选中已有被合并的学生，请先拆解原合并');
  }
  const primarySuggested = ids.find((id) => statusById.get(id) === 'ACTIVE');
  if (!primarySuggested) throw new AppError('INVALID_ARGUMENT', '合并候选中没有 ACTIVE 状态的目标学生');

  const baseRevision = ctx.dbm.getDataRevision();
  const snap = computeMergeSnapshot(ctx, ids, primarySuggested);
  const now = Date.now();
  const expiresAtMs = now + TOKEN_TTL_MS;
  const mergeToken = newId();
  const payloadHash = sha256Hex(JSON.stringify({ ids, primarySuggested, baseRevision, examIds: snap.examConflicts.map((e) => e.examId) }));

  for (const [key, entry] of mergeTokenStore) {
    if (entry.expiresAt <= now) mergeTokenStore.delete(key);
  }
  while (mergeTokenStore.size >= MAX_TOKENS) {
    const oldestKey = mergeTokenStore.keys().next().value as string | undefined;
    if (!oldestKey) break;
    mergeTokenStore.delete(oldestKey);
  }
  mergeTokenStore.set(mergeToken, {
    ids: [...ids],
    primarySuggested,
    baseRevision,
    createdAt: now,
    payloadHash,
    snapshot: snap,
    expiresAt: expiresAtMs
  });

  return {
    mergeToken,
    ...snap,
    warnings: buildPreviewWarnings(snap),
    expiresAt: new Date(expiresAtMs).toISOString(),
    baseRevision
  };
}

function mergeRankFactRows(
  tx: TxContext,
  touch: (table: string, id: string, patch: DbRow) => void,
  targetFactId: string,
  sourceFactId: string,
  keepSecondaryValues: boolean
): void {
  const sourceRanks = tx.db.prepare('SELECT * FROM rank_fact WHERE score_fact_id=?').all(sourceFactId) as DbRow[];
  for (const rfS of sourceRanks) {
    const rfSId = String(rfS.id);
    if (!keepSecondaryValues) {
      if (Number(rfS.active) !== 0) touch('rank_fact', rfSId, { active: 0 });
      continue;
    }
    if (Number(rfS.active) !== 1) continue;
    const rfT = tx.db.prepare('SELECT * FROM rank_fact WHERE score_fact_id=? AND cohort_id=? AND origin=?')
      .get(targetFactId, rfS.cohort_id, rfS.origin) as DbRow | undefined;
    if (rfT && String(rfT.id) !== rfSId) {
      touch('rank_fact', String(rfT.id), {
        rank_value: rfS.rank_value,
        status: rfS.status,
        source_ref_id: rfS.source_ref_id,
        active: 1
      });
      touch('rank_fact', rfSId, { active: 0 });
    } else {
      touch('rank_fact', rfSId, { score_fact_id: targetFactId, active: 1 });
    }
  }
}

function mergeSharedExamFacts(
  tx: TxContext,
  touch: (table: string, id: string, patch: DbRow) => void,
  targetParticipantId: string,
  sourceParticipantId: string,
  policy: Exclude<ConflictPolicy, 'ABORT'>
): void {
  const sourceFacts = tx.db.prepare('SELECT * FROM score_fact WHERE participant_id=? AND active=1 ORDER BY metric_id ASC, id ASC').all(sourceParticipantId) as DbRow[];
  for (const sfS of sourceFacts) {
    const sfSId = String(sfS.id);
    const sfT = tx.db.prepare('SELECT * FROM score_fact WHERE participant_id=? AND metric_id=?')
      .get(targetParticipantId, sfS.metric_id) as DbRow | undefined;
    if (!sfT) {
      touch('score_fact', sfSId, { participant_id: targetParticipantId, active: 1 });
      continue;
    }
    const sfTId = String(sfT.id);
    const keepSecondaryValues = policy === 'KEEP_SECONDARY' || Number(sfT.active) !== 1;
    if (keepSecondaryValues) {
      touch('score_fact', sfTId, {
        points_u: sfS.points_u,
        value_status: sfS.value_status,
        quality: sfS.quality,
        source_ref_id: sfS.source_ref_id,
        batch_id: sfS.batch_id,
        origin: sfS.origin,
        active: 1
      });
    }
    mergeRankFactRows(tx, touch, sfTId, sfSId, keepSecondaryValues);
    touch('score_fact', sfSId, { active: 0 });
  }

  const sourceQs = tx.db.prepare('SELECT * FROM question_score WHERE participant_id=? AND active=1 ORDER BY question_id ASC, id ASC').all(sourceParticipantId) as DbRow[];
  for (const qsS of sourceQs) {
    const qsSId = String(qsS.id);
    const qsT = tx.db.prepare('SELECT * FROM question_score WHERE participant_id=? AND question_id=?')
      .get(targetParticipantId, qsS.question_id) as DbRow | undefined;
    if (!qsT) {
      touch('question_score', qsSId, { participant_id: targetParticipantId, active: 1 });
      continue;
    }
    if (policy === 'KEEP_SECONDARY' || Number(qsT.active) !== 1) {
      touch('question_score', String(qsT.id), {
        points_u: qsS.points_u,
        status: qsS.status,
        origin: qsS.origin,
        quality: qsS.quality,
        source_ref_id: qsS.source_ref_id,
        batch_id: qsS.batch_id,
        active: 1
      });
    }
    touch('question_score', qsSId, { active: 0 });
  }
}

function assertIdentifierCanMoveToTarget(
  ctx: ServiceContext,
  tx: TxContext,
  si: DbRow,
  sourceStudentId: string
): void {
  if (Number(si.verified) !== 1) return;
  assertNoVerifiedIdentifierOverlap(ctx, {
    studentId: sourceStudentId,
    issuer: String(si.issuer),
    kind: String(si.kind),
    valueText: String(si.value_text),
    validFrom: si.valid_from === null ? null : String(si.valid_from),
    validTo: si.valid_to === null ? null : String(si.valid_to),
    examId: si.exam_id === null ? null : String(si.exam_id),
    verified: true
  });
  const sameSlot = tx.db.prepare('SELECT id, exam_id, valid_from FROM student_identifier WHERE verified=1 AND issuer=? AND kind=? AND value_text=? AND id<>?')
    .all(si.issuer, si.kind, si.value_text, String(si.id)) as Array<{ id: string; exam_id: string | null; valid_from: string | null }>;
  for (const row of sameSlot) {
    if ((row.exam_id || '') === (si.exam_id || '') && (row.valid_from || '') === (si.valid_from || '')) {
      throw new AppError('CONFLICT', '已验证编号槽位冲突');
    }
  }
}

export function commitMerge(
  ctx: ServiceContext,
  input: {
    mergeToken: string;
    primaryStudentId: string;
    conflictPolicy?: ConflictPolicy;
    guard: WriteGuard & { reason: string };
  }
): CommitMergeResult {
  const guard = requireGuard(input?.guard, true);
  const mergeToken = input?.mergeToken;
  if (!mergeToken || typeof mergeToken !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少合并令牌');
  const entry = mergeTokenStore.get(mergeToken);
  if (!entry) throw new AppError('CONFLICT', '合并令牌不存在、已使用或已失效，请重新预览');
  if (entry.expiresAt <= Date.now()) {
    mergeTokenStore.delete(mergeToken);
    throw new AppError('CONFLICT', '合并令牌已过期，请重新预览');
  }

  const primaryStudentId = input.primaryStudentId;
  if (!primaryStudentId || !entry.ids.includes(primaryStudentId)) {
    throw new AppError('INVALID_ARGUMENT', '保留学生必须属于本次合并预览的候选列表');
  }
  const policy = input.conflictPolicy === undefined ? 'ABORT' : input.conflictPolicy;
  if (!['ABORT', 'KEEP_TARGET', 'KEEP_SECONDARY'].includes(policy)) {
    throw new AppError('INVALID_ARGUMENT', '冲突处理策略无效');
  }
  if (ctx.dbm.getDataRevision() !== entry.baseRevision) {
    throw new AppError('STALE_REVISION', `数据已更新（当前版本 ${ctx.dbm.getDataRevision()}，预览版本 ${entry.baseRevision}），请重新预览合并`);
  }

  const mergeRecordId = newId();
  const secondaryIds = entry.ids.filter((id) => id !== primaryStudentId);
  const warnings: string[] = [];
  const targetStudentId = primaryStudentId;

  let txRes: { result: { mergeRecordId: string }; dataRevision: number; changed: boolean; changeSetId: string | null };
  try {
    txRes = ctx.dbm.transact(guard.expectedRevision, 'MERGE', guard.reason.trim(), (tx) => {
      const db = tx.db;
      for (const id of entry.ids) {
        const s = db.prepare('SELECT id, status FROM student WHERE id=?').get(id) as { id: string; status: string } | undefined;
        if (!s) throw new AppError('NOT_FOUND', '合并候选学生不存在');
        if (s.status === 'MERGED') throw new AppError('CONFLICT', '候选学生已被合并，请重新预览');
      }
      const primaryRow = db.prepare('SELECT * FROM student WHERE id=?').get(targetStudentId) as DbRow | undefined;
      if (!primaryRow || primaryRow.status !== 'ACTIVE') {
        throw new AppError('CONFLICT', '保留学生必须为 ACTIVE 状态才能作为合并目标');
      }

      const fresh = computeMergeSnapshot(ctx, entry.ids, targetStudentId);
      if (fresh.examConflicts.length > 0 && policy === 'ABORT') {
        throw new AppError('CONFLICT', '同一学生候选在同一考试存在记录冲突，已阻止自动合并', {
          details: { examConflictCount: fresh.examConflicts.length }
        });
      }
      if (policy !== 'ABORT' && fresh.examConflicts.length > 0) {
        warnings.push(`已按 ${policy} 策略处理 ${fresh.examConflicts.length} 场同考试重叠记录`);
      }

      const touchedBefore = new Map<string, { table: string; id: string; before: DbRow }>();
      const touchedOrder: string[] = [];
      const touch = (table: string, id: string, patch: DbRow): void => {
        const row = fetchRow(db, table, id);
        if (!row) throw new AppError('NOT_FOUND', '待合并迁移的记录不存在');
        const effective: DbRow = { ...patch, revision: tx.nextRevision, updated_at: nowIso() };
        const changed = Object.keys(patch).some((k) => row[k] !== effective[k]);
        if (!changed) return;
        const key = `${table}:${id}`;
        if (!touchedBefore.has(key)) {
          touchedBefore.set(key, { table, id, before: row });
          touchedOrder.push(key);
        }
        tx.updateRow(table, id, effective);
      };

      const targetPartByExam = new Map<string, string>();
      for (const p of db.prepare('SELECT * FROM participant WHERE student_id=?').all(targetStudentId) as DbRow[]) {
        targetPartByExam.set(String(p.exam_id), String(p.id));
      }
      const secondaryPh = secondaryIds.map(() => '?').join(',');
      const secondaryParticipants = db.prepare(`SELECT * FROM participant WHERE student_id IN (${secondaryPh})`).all(...secondaryIds) as DbRow[];
      secondaryParticipants.sort((a, b) => {
        const ai = secondaryIds.indexOf(String(a.student_id));
        const bi = secondaryIds.indexOf(String(b.student_id));
        if (ai !== bi) return ai - bi;
        const cmp = String(a.exam_id).localeCompare(String(b.exam_id));
        return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
      });

      const effectivePolicy: Exclude<ConflictPolicy, 'ABORT'> = policy === 'KEEP_SECONDARY' ? 'KEEP_SECONDARY' : 'KEEP_TARGET';
      for (const sp of secondaryParticipants) {
        const spId = String(sp.id);
        const examId = String(sp.exam_id);
        const tpId = targetPartByExam.get(examId);
        if (!tpId) {
          touch('participant', spId, { student_id: targetStudentId });
          targetPartByExam.set(examId, spId);
        } else if (tpId !== spId) {
          mergeSharedExamFacts(tx, touch, tpId, spId, effectivePolicy);
        }
      }

      for (const sid of secondaryIds) {
        const sis = db.prepare('SELECT * FROM student_identifier WHERE student_id=? ORDER BY created_at ASC, id ASC').all(sid) as DbRow[];
        for (const si of sis) {
          try {
            assertIdentifierCanMoveToTarget(ctx, tx, si, sid);
          } catch (err) {
            if (err instanceof AppError && err.code === 'CONFLICT') {
              warnings.push('存在已验证编号与他人重叠冲突，已跳过该编号的迁移并保留审计');
              continue;
            }
            throw err;
          }
          touch('student_identifier', String(si.id), { student_id: targetStudentId });
        }
      }

      const targetPrimaryIntervals: Array<{ fromDate: string; toDate: string | null }> = [];
      for (const m of db.prepare("SELECT * FROM class_membership WHERE student_id=? AND status='ACTIVE' AND is_primary=1").all(targetStudentId) as DbRow[]) {
        targetPrimaryIntervals.push({ fromDate: String(m.from_date), toDate: m.to_date === null ? null : String(m.to_date) });
      }
      for (const sid of secondaryIds) {
        const memberships = db.prepare('SELECT * FROM class_membership WHERE student_id=? ORDER BY from_date ASC, id ASC').all(sid) as DbRow[];
        for (const cm of memberships) {
          let nextStatus = String(cm.status);
          if (Number(cm.is_primary) === 1 && cm.status === 'ACTIVE') {
            const overlaps = targetPrimaryIntervals.some((t) => rangesOverlap(
              String(cm.from_date), cm.to_date === null ? null : String(cm.to_date), t.fromDate, t.toDate
            ));
            if (overlaps) {
              nextStatus = 'ENDED';
              if (!warnings.some((w) => w.includes('主行政班重叠'))) {
                warnings.push('次档与目标存在主行政班重叠，重叠次档关系已标记 ENDED 保留在目标档案并记审计');
              }
            } else {
              targetPrimaryIntervals.push({
                fromDate: String(cm.from_date),
                toDate: cm.to_date === null ? null : String(cm.to_date)
              });
            }
          }
          touch('class_membership', String(cm.id), { student_id: targetStudentId, status: nextStatus });
        }

        for (const f of db.prepare('SELECT * FROM followup WHERE student_id=?').all(sid) as DbRow[]) {
          touch('followup', String(f.id), { student_id: targetStudentId });
        }
        for (const n of db.prepare('SELECT * FROM student_note WHERE student_id=?').all(sid) as DbRow[]) {
          touch('student_note', String(n.id), { student_id: targetStudentId });
        }
        touch('student', sid, { status: 'MERGED', merged_into_id: targetStudentId });
      }

      for (const key of touchedOrder) {
        const item = touchedBefore.get(key)!;
        const after = fetchRow(db, item.table, item.id);
        tx.record({
          entityType: item.table,
          entityId: item.id,
          operation: 'UPDATE',
          before: item.before,
          after,
          beforeRevision: Number(item.before.revision ?? tx.currentRevision)
        });
      }

      const ts = nowIso();
      const auditKey = `merge.audit.${mergeRecordId}`;
      const auditPayload = {
        mergeRecordId,
        mergeToken,
        primaryStudentId: targetStudentId,
        secondaryIds,
        ids: entry.ids,
        policy,
        commitRevision: tx.nextRevision,
        createdAt: ts,
        undoneAt: null
      };
      tx.insertRow('app_setting', {
        key: auditKey,
        value_json: JSON.stringify(auditPayload),
        revision: tx.nextRevision,
        created_at: ts,
        updated_at: ts
      });
      const auditAfter = db.prepare('SELECT * FROM app_setting WHERE key=?').get(auditKey) as DbRow;
      tx.record({ entityType: 'app_setting', entityId: auditKey, operation: 'INSERT', before: null, after: auditAfter, beforeRevision: null });

      return { mergeRecordId };
    });
  } catch (err) {
    // 失败（含默认 ABORT）不消耗 token、不推进 revision，允许同一预览令牌改选策略重试。
    throw translateDbError(err);
  }

  if (txRes.changed) {
    mergeTokenStore.delete(mergeToken);
    notifyMutation(ctx, txRes.dataRevision, guard.reason.trim());
  }

  return {
    item: loadStudentDto(ctx.dbm.db, targetStudentId),
    primaryStudentId: targetStudentId,
    secondaryIds,
    mergeId: mergeRecordId,
    mergeRecordId,
    changeSetId: txRes.changeSetId,
    dataRevision: txRes.dataRevision,
    warnings
  };
}

export const confirmMerge = commitMerge;

function loadStudentDto(db: TxContext['db'], studentId: string): StudentDto {
  const row = db.prepare('SELECT * FROM student WHERE id=?').get(studentId) as DbRow | undefined;
  if (!row) throw new AppError('NOT_FOUND', '学生不存在');
  const ids = (db.prepare('SELECT * FROM student_identifier WHERE student_id=? ORDER BY created_at ASC, id ASC').all(studentId) as DbRow[]).map((r): StudentIdentifierDto => ({
    id: String(r.id),
    studentId: String(r.student_id),
    issuer: String(r.issuer),
    kind: r.kind as StudentIdentifierDto['kind'],
    valueText: String(r.value_text),
    validFrom: r.valid_from === null ? null : String(r.valid_from),
    validTo: r.valid_to === null ? null : String(r.valid_to),
    examId: r.exam_id === null ? null : String(r.exam_id),
    verified: Number(r.verified) === 1,
    sourceRefId: r.source_ref_id === null ? null : String(r.source_ref_id)
  }));
  const ms = db.prepare('SELECT cm.*, c.name AS class_name FROM class_membership cm JOIN class c ON c.id=cm.class_id WHERE cm.student_id=? ORDER BY cm.from_date ASC, cm.id ASC').all(studentId) as DbRow[];
  const notes = (db.prepare('SELECT * FROM student_note WHERE student_id=? ORDER BY created_at ASC, id ASC').all(studentId) as DbRow[]).map((n) => ({
    id: String(n.id),
    studentId: String(n.student_id),
    kind: String(n.kind),
    text: String(n.text),
    authorLabel: String(n.author_label),
    createdAt: String(n.created_at)
  }));
  const today = nowIso().slice(0, 10);
  const activeMs = ms.filter((m) => m.status === 'ACTIVE');
  const effMs = activeMs.filter((m) => String(m.from_date) <= today && (m.to_date === null || String(m.to_date) >= today));
  const currentPool = effMs.length ? effMs : activeMs;
  currentPool.sort((a, b) => String(b.from_date).localeCompare(String(a.from_date)) || String(b.id).localeCompare(String(a.id)));
  const current = currentPool[0];

  return {
    id: String(row.id),
    displayName: String(row.display_name),
    gender: row.gender === null ? null : String(row.gender),
    status: row.status as StudentDto['status'],
    mergedIntoId: row.merged_into_id === null ? null : String(row.merged_into_id),
    identifiers: ids,
    memberships: ms.map((m) => ({
      id: String(m.id),
      studentId: String(m.student_id),
      classId: String(m.class_id),
      className: m.class_name === null || m.class_name === undefined ? undefined : String(m.class_name),
      fromDate: String(m.from_date),
      toDate: m.to_date === null ? null : String(m.to_date),
      selectionGroup: m.selection_group === null ? null : String(m.selection_group),
      status: String(m.status),
      isPrimary: Number(m.is_primary) === 1,
      sourceRefId: m.source_ref_id === null ? null : String(m.source_ref_id)
    })),
    notes,
    currentClassId: current ? String(current.class_id) : null,
    currentClassName: current ? String(current.class_name) : null,
    examCount: countWhereIn(db, 'SELECT COUNT(DISTINCT exam_id) AS c FROM participant WHERE student_id=?', [studentId]),
    followupCount: countWhereIn(db, 'SELECT COUNT(*) AS c FROM followup WHERE student_id=?', [studentId]),
    revision: Number(row.revision)
  };
}

export function unmergeStudent(
  ctx: ServiceContext,
  input: { mergeRecordId: string; guard: WriteGuard & { reason: string } }
): { dataRevision: number; mergeRecordId: string; primaryStudentId: string; restoredStudentIds: string[] } {
  const guard = requireGuard(input?.guard, true);
  const ref = input?.mergeRecordId;
  if (!ref || typeof ref !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少合并记录 ID');

  let txRes: { dataRevision: number; changed: boolean };
  let resolvedMergeRecordId = ref;
  let primaryOut = '';
  let restoredOut: string[] = [];

  try {
    const res = ctx.dbm.transact(guard.expectedRevision, 'UNDO', guard.reason.trim(), (tx) => {
      const db = tx.db;
      let auditKey = `merge.audit.${ref}`;
      let auditRow = db.prepare('SELECT * FROM app_setting WHERE key=?').get(auditKey) as DbRow | undefined;
      let auditValue: DbRow | undefined = auditRow ? JSON.parse(String(auditRow.value_json)) as DbRow : undefined;

      if (!auditRow || !auditValue) {
        // 兼容传入 changeSetId 的情况
        const cs = db.prepare("SELECT commit_revision FROM change_set WHERE id=? AND kind='MERGE'").get(ref) as { commit_revision: number } | undefined;
        if (cs) {
          const candidates = db.prepare("SELECT * FROM app_setting WHERE key LIKE 'merge.audit.%'").all() as DbRow[];
          for (const c of candidates) {
            const v = JSON.parse(String(c.value_json)) as DbRow;
            if (Number(v.commitRevision) === Number(cs.commit_revision)) {
              auditRow = c;
              auditKey = String(c.key);
              auditValue = v;
              break;
            }
          }
        }
      }
      if (!auditRow || !auditValue || !auditKey) {
        throw new AppError('NOT_FOUND', '找不到该合并记录对应的审计信息');
      }
      resolvedMergeRecordId = String(auditValue.mergeRecordId ?? ref);
      if (auditValue.undoneAt) throw new AppError('CONFLICT', '该合并已经拆解，不能重复拆解');

      const primaryStudentId = String(auditValue.primaryStudentId);
      const secondaryIds = (auditValue.secondaryIds as string[]).map(String);
      primaryOut = primaryStudentId;
      restoredOut = [...secondaryIds];
      const commitRevision = Number(auditValue.commitRevision);

      const cs = db.prepare("SELECT * FROM change_set WHERE commit_revision=? AND kind='MERGE'").get(commitRevision) as { id: string } | undefined;
      if (!cs) throw new AppError('CONFLICT', '合并变更集缺失，无法安全拆解');

      const conflictMsg = '合并后相关记录又发生了后续修改，不能盲拆；请人工核对';
      const primaryNow = db.prepare('SELECT * FROM student WHERE id=?').get(primaryStudentId) as DbRow | undefined;
      if (!primaryNow || primaryNow.status !== 'ACTIVE') throw new AppError('CONFLICT', conflictMsg);
      for (const sid of secondaryIds) {
        const s = db.prepare('SELECT * FROM student WHERE id=?').get(sid) as DbRow | undefined;
        if (!s || s.status !== 'MERGED' || s.merged_into_id !== primaryStudentId) {
          throw new AppError('CONFLICT', conflictMsg, { details: { entityType: 'student', entityId: sid } });
        }
      }

      const items = db.prepare('SELECT * FROM change_item WHERE change_set_id=? ORDER BY rowid ASC').all(cs.id) as DbRow[];
      const restoreList = items.filter((i) => i.entity_type !== 'app_setting').reverse();

      interface RestoreOp { table: string; id: string; before: DbRow; current: DbRow; operation: string }
      const ops: RestoreOp[] = [];
      for (const item of restoreList) {
        const table = String(item.entity_type);
        const id = String(item.entity_id);
        if (!RESTORABLE_TABLES.has(table)) throw new AppError('CONFLICT', `合并包含不支持的实体类型 ${table}，拒绝盲拆`);
        const before = item.before_json ? JSON.parse(String(item.before_json)) as DbRow : null;
        const expectedAfter = JSON.parse(String(item.after_json)) as DbRow;
        const current = fetchRow(db, table, id);
        if (!current) throw new AppError('CONFLICT', conflictMsg, { details: { entityType: table, entityId: id } });

        if (Number(current.revision) !== Number(item.after_revision)) {
          throw new AppError('CONFLICT', conflictMsg, { details: { entityType: table, entityId: id } });
        }
        for (const k of Object.keys(expectedAfter)) {
          if (current[k] !== expectedAfter[k]) {
            throw new AppError('CONFLICT', conflictMsg, { details: { entityType: table, entityId: id } });
          }
        }
        ops.push({ table, id, before: before ?? current, current, operation: String(item.operation) });
      }

      for (const op of ops) {
        const pk = pkColumn(op.table);
        const patch: DbRow = {};
        if (op.operation === 'INSERT') {
          if (Object.prototype.hasOwnProperty.call(op.current, 'active')) patch.active = 0;
          else continue;
        } else {
          for (const col of Object.keys(op.current)) {
            if (col === pk || col === 'revision' || col === 'updated_at') continue;
            patch[col] = op.before[col] ?? null;
          }
        }
        tx.updateRow(op.table, op.id, { ...patch, revision: tx.nextRevision, updated_at: nowIso() });
        const afterRow = fetchRow(db, op.table, op.id)!;
        tx.record({
          entityType: op.table,
          entityId: op.id,
          operation: 'UPDATE',
          before: op.current,
          after: afterRow,
          beforeRevision: Number(op.current.revision)
        });
      }

      const ts = nowIso();
      const nextAudit = { ...auditValue, undoneAt: ts, undoRevision: tx.nextRevision };
      tx.updateRow('app_setting', auditKey, {
        value_json: JSON.stringify(nextAudit),
        revision: tx.nextRevision,
        updated_at: ts
      });
      const afterAudit = db.prepare('SELECT * FROM app_setting WHERE key=?').get(auditKey) as DbRow;
      tx.record({
        entityType: 'app_setting',
        entityId: auditKey,
        operation: 'UPDATE',
        before: auditRow,
        after: afterAudit,
        beforeRevision: Number(auditRow.revision ?? tx.currentRevision)
      });

      return { mergeRecordId: resolvedMergeRecordId };
    });
    txRes = res;
  } catch (err) {
    throw translateDbError(err);
  }

  if (txRes.changed) notifyMutation(ctx, txRes.dataRevision, guard.reason.trim());
  return {
    dataRevision: txRes.dataRevision,
    mergeRecordId: resolvedMergeRecordId,
    primaryStudentId: primaryOut,
    restoredStudentIds: restoredOut
  };
}

export const repairAssociation = unmergeStudent;

export function reassignParticipantStudent(
  ctx: ServiceContext,
  input: {
    participantId: string;
    targetStudentId: string;
    guard: WriteGuard & { reason: string };
  }
): { item: Record<string, unknown>; dataRevision: number } {
  const guard = requireGuard(input?.guard, true);
  const { participantId, targetStudentId } = input ?? {};
  if (!participantId || !targetStudentId) throw new AppError('INVALID_ARGUMENT', '缺少参与记录或目标学生 ID');

  let txRes: { dataRevision: number; changed: boolean; result: DbRow };
  try {
    txRes = ctx.dbm.transact(guard.expectedRevision, 'PARTICIPANT_EDIT', guard.reason.trim(), (tx) => {
      const before = fetchRow(tx.db, 'participant', participantId);
      if (!before) throw new AppError('NOT_FOUND', '参与记录不存在');
      const target = db_studentRow(tx.db, targetStudentId);
      if (!target) throw new AppError('NOT_FOUND', '目标学生不存在');
      if (target.status === 'MERGED') throw new AppError('CONFLICT', '目标学生已被合并，请选择有效档案');

      const dup = tx.db.prepare('SELECT id FROM participant WHERE exam_id=? AND student_id=? AND id<>?')
        .get(before.exam_id, targetStudentId, participantId);
      if (dup) throw new AppError('CONFLICT', '目标学生在同一考试已存在参与记录，不能直接改派');

      if (before.student_id !== targetStudentId) {
        tx.updateRow('participant', participantId, {
          student_id: targetStudentId,
          revision: tx.nextRevision,
          updated_at: nowIso()
        });
        const after = fetchRow(tx.db, 'participant', participantId)!;
        tx.record({
          entityType: 'participant',
          entityId: participantId,
          operation: 'UPDATE',
          before,
          after,
          beforeRevision: Number(before.revision ?? tx.currentRevision)
        });
      }
      const row = fetchRow(tx.db, 'participant', participantId)!;
      return row;
    });
  } catch (err) {
    throw translateDbError(err);
  }

  if (txRes.changed) notifyMutation(ctx, txRes.dataRevision, guard.reason.trim());
  const r = txRes.result;
  return {
    item: {
      id: String(r.id),
      examId: String(r.exam_id),
      studentId: String(r.student_id),
      historicalClassId: r.historical_class_id === null ? null : String(r.historical_class_id),
      classLabelSnapshot: r.class_label_snapshot === null ? null : String(r.class_label_snapshot),
      selectionGroupSnapshot: r.selection_group_snapshot === null ? null : String(r.selection_group_snapshot),
      participationState: String(r.participation_state),
      revision: Number(r.revision)
    },
    dataRevision: txRes.dataRevision
  };
}

function db_studentRow(db: TxContext['db'], id: string): DbRow | undefined {
  return db.prepare('SELECT * FROM student WHERE id=?').get(id) as DbRow | undefined;
}

export function reassignIdentifier(
  ctx: ServiceContext,
  input: {
    identifierId: string;
    targetStudentId: string;
    verified: boolean;
    guard: WriteGuard & { reason: string };
  }
): { item: StudentIdentifierDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, true);
  const { identifierId, targetStudentId } = input ?? {};
  if (!identifierId || !targetStudentId) throw new AppError('INVALID_ARGUMENT', '缺少编号或目标学生 ID');
  const verified = Boolean(input.verified);

  let txRes: { dataRevision: number; changed: boolean };
  try {
    txRes = ctx.dbm.transact(guard.expectedRevision, 'MANUAL', guard.reason.trim(), (tx) => {
      const before = fetchRow(tx.db, 'student_identifier', identifierId);
      if (!before) throw new AppError('NOT_FOUND', '编号记录不存在');
      const target = db_studentRow(tx.db, targetStudentId);
      if (!target) throw new AppError('NOT_FOUND', '目标学生不存在');
      if (target.status === 'MERGED') throw new AppError('CONFLICT', '目标学生已被合并，请选择有效档案');

      if (verified) {
        assertNoVerifiedIdentifierOverlap(ctx, {
          studentId: String(before.student_id),
          issuer: String(before.issuer),
          kind: String(before.kind),
          valueText: String(before.value_text),
          validFrom: before.valid_from === null ? null : String(before.valid_from),
          validTo: before.valid_to === null ? null : String(before.valid_to),
          examId: before.exam_id === null ? null : String(before.exam_id),
          verified: true
        });
        const sameSlot = tx.db.prepare('SELECT id, exam_id, valid_from FROM student_identifier WHERE verified=1 AND issuer=? AND kind=? AND value_text=? AND id<>?')
          .all(before.issuer, before.kind, before.value_text, identifierId) as Array<{ id: string; exam_id: string | null; valid_from: string | null }>;
        for (const r of sameSlot) {
          if ((r.exam_id || '') === (before.exam_id || '') && (r.valid_from || '') === (before.valid_from || '')) {
            throw new AppError('CONFLICT', '该已验证编号槽位已被其他记录占用');
          }
        }
      }

      const patch = { student_id: targetStudentId, verified: verified ? 1 : 0 };
      if (before.student_id !== patch.student_id || Number(before.verified) !== patch.verified) {
        tx.updateRow('student_identifier', identifierId, { ...patch, revision: tx.nextRevision, updated_at: nowIso() });
        const after = requireRow(tx.db, 'student_identifier', identifierId);
        tx.record({
          entityType: 'student_identifier',
          entityId: identifierId,
          operation: 'UPDATE',
          before,
          after,
          beforeRevision: Number(before.revision ?? tx.currentRevision)
        });
      }
      return true;
    });
  } catch (err) {
    throw translateDbError(err);
  }

  if (txRes.changed) notifyMutation(ctx, txRes.dataRevision, guard.reason.trim());
  const r = requireRow(ctx.dbm.db, 'student_identifier', identifierId);
  return {
    item: {
      id: String(r.id),
      studentId: String(r.student_id),
      issuer: String(r.issuer),
      kind: r.kind as StudentIdentifierDto['kind'],
      valueText: String(r.value_text),
      validFrom: r.valid_from === null ? null : String(r.valid_from),
      validTo: r.valid_to === null ? null : String(r.valid_to),
      examId: r.exam_id === null ? null : String(r.exam_id),
      verified: Number(r.verified) === 1,
      sourceRefId: r.source_ref_id === null ? null : String(r.source_ref_id)
    },
    dataRevision: txRes.dataRevision
  };
}
