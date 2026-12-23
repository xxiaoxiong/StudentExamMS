import type { ServiceContext } from './context';
import { AppError } from '../../shared/contracts/common';

export interface IdentityInput {
  name: string;
  candidateNo?: string | null;
  admissionNo?: string | null;
  studentNo?: string | null;
  classId?: string | null;
  examId?: string | null;
  examDate?: string | null;
  issuer?: string | null;
}

export interface IdentityCandidate {
  studentId: string;
  displayName: string;
  confidence: number;
  verifiedMatch: boolean;
  matchReasons: string[];
  ambiguous: boolean;
}

export interface IdentityMatchResult {
  candidates: IdentityCandidate[];
  suggestedAction: 'MATCH_VERIFIED' | 'NEEDS_CONFIRM' | 'NEW';
  hasBlockingConflict: boolean;
  reasons: string[];
}

export function normalizeName(name: string): string {
  return name.replace(/\s+/g, '').trim();
}

function rangesOverlap(aStart: string | null, aEnd: string | null, bStart: string | null, bEnd: string | null): boolean {
  const a1 = aStart || '0000-01-01', a2 = aEnd || '9999-12-31';
  const b1 = bStart || '0000-01-01', b2 = bEnd || '9999-12-31';
  return a1 <= b2 && b1 <= a2;
}

/**
 * SDD 5.7 identity order:
 * 1. exam-bound verified candidate/admission alias -> unique student
 * 2. verified STUDENT_NO for issuer & overlapping validity period -> unique student
 * 3. same-period class + normalized name -> candidate ONLY (never silent merge)
 * 4. multiple conflicting identifiers pointing to different students -> BLOCKER
 */
export function matchStudentCandidates(ctx: ServiceContext, input: IdentityInput): IdentityMatchResult {
  const db = ctx.dbm.db;
  const byStudent = new Map<string, IdentityCandidate>();
  const reasons: string[] = [];
  let conflict = false;
  const addCandidate = (studentId: string, displayName: string, confidence: number, verifiedMatch: boolean, reason: string) => {
    const prev = byStudent.get(studentId);
    if (prev) {
      if (confidence > prev.confidence) { prev.confidence = confidence; prev.verifiedMatch = prev.verifiedMatch || verifiedMatch; }
      if (!prev.matchReasons.includes(reason)) prev.matchReasons.push(reason);
    } else {
      byStudent.set(studentId, { studentId, displayName, confidence, verifiedMatch, matchReasons: [reason], ambiguous: false });
    }
  };

  const refDate = input.examDate || new Date().toISOString().slice(0, 10);
  const idNumbers: Array<{ value: string; kinds: string[]; label: string }> = [];
  if (input.candidateNo) idNumbers.push({ value: String(input.candidateNo).trim(), kinds: ['CANDIDATE_NO', 'ADMISSION_NO'], label: '考号' });
  if (input.admissionNo && input.admissionNo !== input.candidateNo) idNumbers.push({ value: String(input.admissionNo).trim(), kinds: ['ADMISSION_NO', 'CANDIDATE_NO'], label: '准考证号' });

  for (const item of idNumbers) {
    if (!item.value) continue;
    const placeholders = item.kinds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT si.student_id, s.display_name, si.issuer, si.valid_from, si.valid_to, si.exam_id, si.kind
      FROM student_identifier si JOIN student s ON s.id = si.student_id
      WHERE si.verified = 1 AND si.value_text = ? AND si.kind IN (${placeholders}) AND s.status IN ('ACTIVE','MERGED')
    `).all(item.value, ...item.kinds) as Array<{ student_id: string; display_name: string; issuer: string; valid_from: string | null; valid_to: string | null; exam_id: string | null; kind: string }>;
    for (const r of rows) {
      // Exam-bound IDs must match the same exam or an explicit overlapping validity period.
      const examScopeOk = input.examId ? (r.exam_id === input.examId || (r.exam_id === null && rangesOverlap(r.valid_from, r.valid_to, refDate, refDate))) : rangesOverlap(r.valid_from, r.valid_to, refDate, refDate);
      if (examScopeOk) addCandidate(r.student_id, r.display_name, 0.99, true, `已验证${item.label}(${r.kind})匹配`);
    }
  }

  if (input.studentNo) {
    const rows = db.prepare(`
      SELECT si.student_id, s.display_name, si.issuer, si.valid_from, si.valid_to
      FROM student_identifier si JOIN student s ON s.id = si.student_id
      WHERE si.verified = 1 AND si.kind = 'STUDENT_NO' AND si.value_text = ? AND s.status = 'ACTIVE'
    `).all(String(input.studentNo).trim()) as Array<{ student_id: string; display_name: string; issuer: string; valid_from: string | null; valid_to: string | null }>;
    const scoped = rows.filter((r) => (!input.issuer || r.issuer === input.issuer) && rangesOverlap(r.valid_from, r.valid_to, refDate, refDate));
    for (const r of scoped) addCandidate(r.student_id, r.display_name, 0.97, true, '已验证学号在有效时段内唯一匹配');
  }

  const verifiedIds = [...byStudent.values()].filter((c) => c.verifiedMatch);
  if (verifiedIds.length > 1) {
    conflict = true;
    reasons.push('多个已验证编号指向不同学生，必须人工确认');
  }

  // Name candidates are never auto-merged, even when unique.
  const norm = normalizeName(input.name || '');
  if (norm) {
    const nameRows = db.prepare(`SELECT id, display_name, status FROM student WHERE status IN ('ACTIVE')`).all() as Array<{ id: string; display_name: string }>;
    const matches = nameRows.filter((r) => normalizeName(r.display_name) === norm);
    for (const r of matches) {
      if (input.classId) {
        const inClass = db.prepare(`
          SELECT 1 FROM class_membership WHERE student_id = ? AND class_id = ?
          AND from_date <= ? AND (to_date IS NULL OR to_date >= ?) LIMIT 1
        `).get(r.id, input.classId, refDate, refDate);
        if (inClass) addCandidate(r.id, r.display_name, 0.7, false, '同期班级+姓名候选（须确认）');
      }
      addCandidate(r.id, r.display_name, 0.5, false, '姓名候选（非唯一ID，须确认）');
    }
    const nameCandidateCount = [...byStudent.values()].filter((c) => !c.verifiedMatch).length;
    if (nameCandidateCount > 1) {
      for (const c of byStudent.values()) if (!c.verifiedMatch) c.ambiguous = true;
      reasons.push('存在同名学生，禁止静默合并');
    }
  }

  const candidates = [...byStudent.values()].sort((a, b) => b.confidence - a.confidence);
  if (conflict) return { candidates, suggestedAction: 'NEEDS_CONFIRM', hasBlockingConflict: true, reasons };
  if (verifiedIds.length === 1) {
    const sole = verifiedIds[0];
    // If same name already belongs to another confirmed identifier, surface warning.
    const nameConflict = candidates.some((c) => c.studentId !== sole.studentId && c.ambiguous);
    return { candidates, suggestedAction: 'MATCH_VERIFIED', hasBlockingConflict: nameConflict, reasons };
  }
  if (candidates.length > 0) {
    const sameNameOnly = candidates.every((c) => !c.verifiedMatch);
    if (sameNameOnly) reasons.push('姓名仅作候选，需教师确认新建、关联或跳过');
    return { candidates, suggestedAction: 'NEEDS_CONFIRM', hasBlockingConflict: false, reasons };
  }
  return { candidates: [], suggestedAction: 'NEW', hasBlockingConflict: false, reasons: ['未匹配现有身份，需确认新建或跳过'] };
}

export function assertNoVerifiedIdentifierOverlap(ctx: ServiceContext, data: { studentId: string; issuer: string; kind: string; valueText: string; validFrom?: string | null; validTo?: string | null; examId?: string | null; verified: boolean }): void {
  if (!data.verified) return;
  const rows = ctx.dbm.db.prepare(`
    SELECT student_id, valid_from, valid_to, exam_id FROM student_identifier
    WHERE verified=1 AND issuer=? AND kind=? AND value_text=? AND student_id <> ?
  `).all(data.issuer, data.kind, data.valueText, data.studentId) as Array<{ student_id: string; valid_from: string | null; valid_to: string | null; exam_id: string | null }>;
  for (const r of rows) {
    const overlap = data.examId || r.exam_id
      ? (data.examId && r.exam_id ? data.examId === r.exam_id : rangesOverlap(data.validFrom || null, data.validTo || null, r.valid_from, r.valid_to))
      : rangesOverlap(data.validFrom || null, data.validTo || null, r.valid_from, r.valid_to);
    if (overlap) throw new AppError('CONFLICT', '该已验证编号在重叠有效范围内已属于另一名学生');
  }
}
