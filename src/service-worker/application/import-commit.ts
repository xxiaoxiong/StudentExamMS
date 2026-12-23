import path from 'node:path';
import { AppError, newId, nowIso } from '../../shared/contracts/common';
import { DEFAULT_SUBJECT_MAX_U, SUBJECT_DISPLAY_NAMES } from '../../shared/contracts/domain';
import type { SourceLocator } from '../../shared/contracts/import';
import { computeJobFingerprint } from '../../shared/protocols/fingerprint';
import type { TxContext } from '../database/connection';
import { insertFileObjectMetadata, promoteObjectToStore } from '../files/object-store';
import { assertNoVerifiedIdentifierOverlap } from './identity-matcher';
import type { ServiceContext } from './context';
import {
  SCOPE_TYPES, VALUE_STATUSES, locatorDisplayText, redactStudentNames,
  type InternalFile, type InternalJob, type JobCommitResult
} from './import-types';
import { computeCandidateDigest } from './import-validation';

type DbRow = Record<string, unknown>;

const SRC_KINDS = new Set(['DIRECT_CELL', 'RULE_DERIVED', 'MANUAL', 'COMPUTED']);
const Q_STATUS = new Set(['VALID', 'ABSENT', 'NOT_SELECTED', 'NOT_SCANNED', 'MISSING']);
const Q_ORIGINS = new Set(['IMPORTED', 'RECONSTRUCTED', 'MANUAL', 'COMPUTED']);
const Q_QUALITY = new Set(['VERIFIED', 'UNVERIFIED', 'CONFLICT']);

export function resolveBatchKind(job: InternalJob): 'ROSTER' | 'EXAM' | 'MANUAL' {
  if (job.kindHint === 'ROSTER') return 'ROSTER';
  if (job.kindHint === 'EXAM') return 'EXAM';
  if (job.kindHint === 'MANUAL') return 'MANUAL';
  return job.targetExamId ? 'EXAM' : 'ROSTER';
}

export function commitJobTransaction(
  ctx: ServiceContext,
  job: InternalJob,
  testHook?: { beforeCommit?: (stage: string) => void }
): { commitResult: JobCommitResult; dataRevision: number } {
  const batchId = newId();
  const batchKind = resolveBatchKind(job);
  const examId = job.targetExamId || null;

  // Only PARSED (including paste, whose state is PARSED) and non-skipped files are persisted & promoted.
  const candidateFiles = job.files.filter((f) => f.state === 'PARSED');
  const persistedFiles: InternalFile[] = [];
  const seenFileKey = new Set<string>();
  for (const f of candidateFiles) {
    const k = `${f.sha256}|${f.kind}`;
    if (seenFileKey.has(k)) continue;
    seenFileKey.add(k);
    persistedFiles.push(f);
  }

  // Promote immutable hashed objects BEFORE opening SQLite write transaction.
  for (const f of persistedFiles) {
    promoteObjectToStore(ctx.workspaceDir, f.staged);
  }

  const skippedFiles = job.files.filter((f) => f.state === 'SKIPPED');
  const failedFiles = job.files.filter((f) => f.state === 'FAILED');
  const ruleVersions: Record<string, unknown> = {};
  const ruleVersionArr: Array<{ id?: string | null; version: number }> = [];
  for (const f of persistedFiles) {
    const key = f.mapping?.ruleId || f.adapterId || f.fileId;
    const version = f.mapping?.ruleVersion || 1;
    ruleVersions[key] = {
      id: f.mapping?.ruleId || null,
      adapterId: f.mapping?.adapterId || f.adapterId || null,
      version,
      fingerprint: f.fingerprint || null
    };
    ruleVersionArr.push({ id: f.mapping?.ruleId || null, version });
  }

  const manifest = {
    jobId: job.jobId,
    kind: batchKind,
    targetExamId: examId,
    targetClassId: job.targetClassId || null,
    rosterClassId: job.rosterClassId || null,
    files: persistedFiles.map((f) => ({ displayName: path.basename(f.displayName), sha256: f.sha256, sizeBytes: f.sizeBytes, adapterId: f.adapterId || null, kind: f.kind })),
    skippedFiles: skippedFiles.map((f) => ({ displayName: path.basename(f.displayName), sha256: f.sha256, reason: f.skipReason || '用户跳过' })),
    failedFiles: failedFiles.map((f) => ({ displayName: path.basename(f.displayName), sha256: f.sha256, warning: f.warning || '解析失败' }))
  };

  const jobFingerprint = computeJobFingerprint({
    targetExamId: examId,
    targetClassId: job.targetClassId || job.rosterClassId || null,
    fileHashes: persistedFiles.map((f) => f.sha256),
    ruleVersions: ruleVersionArr,
    decisionsHash: computeCandidateDigest(job, job.baseRevision)
  });

  const allStudentNames = new Set<string>();
  for (const p of job.persons) if (p.displayName) allStudentNames.add(p.displayName);
  for (const f of job.files) {
    for (const r of f.candidates.roster) allStudentNames.add(r.name);
    for (const p of f.candidates.participants) allStudentNames.add(p.name);
    for (const s of f.candidates.scores) allStudentNames.add(s.studentName);
  }

  const txOut = ctx.dbm.transact(job.baseRevision, 'IMPORT', `导入批次 ${batchKind}（${persistedFiles.length} 个文件）`, (tx: TxContext) => {
    const ts = nowIso();
    const counts = { insert: 0, update: 0, unchanged: 0, skip: 0 };
    const commitWarnings: string[] = [];

    const insertRowDirect = (table: string, row: Record<string, unknown>): void => {
      tx.insertRow(table, row);
    };

    const selectById = (table: string, id: string): DbRow => {
      if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('bad table');
      return tx.db.prepare(`SELECT * FROM "${table}" WHERE id=?`).get(id) as DbRow;
    };

    const insertRecorded = (table: string, row: Record<string, unknown>): DbRow => {
      tx.insertRow(table, row);
      const after = selectById(table, String(row.id));
      tx.record({ entityType: table, entityId: String(row.id), operation: 'INSERT', before: null, after, beforeRevision: null });
      return after;
    };

    const updateRecorded = (table: string, id: string, patch: Record<string, unknown>): DbRow => {
      const before = selectById(table, id);
      const fullPatch: Record<string, unknown> = { ...patch, revision: tx.nextRevision };
      if ('updated_at' in before) fullPatch.updated_at = ts;
      tx.updateRow(table, id, fullPatch);
      const after = selectById(table, id);
      tx.record({ entityType: table, entityId: id, operation: 'UPDATE', before, after, beforeRevision: (before.revision as number) ?? null });
      return after;
    };

    // 1. import_batch first (change_set.batch_id FK references it).
    insertRowDirect('import_batch', {
      id: batchId,
      exam_id: examId,
      kind: batchKind,
      state: 'COMMITTING',
      job_fingerprint: jobFingerprint,
      base_revision: job.baseRevision,
      commit_revision: null,
      manifest_json: JSON.stringify(manifest),
      rule_versions_json: JSON.stringify(ruleVersions),
      counts_json: '{}',
      finished_at: null,
      reverted_by: null,
      created_at: ts,
      updated_at: ts,
      revision: tx.nextRevision
    });

    // 2. file_object + import_file.
    const importFileDbIdByInternal = new Map<string, string>();
    const importFileIdByShaKind = new Map<string, string>();
    const fileByFileId = new Map<string, InternalFile>();
    for (const f of job.files) fileByFileId.set(f.fileId, f);

    for (const f of persistedFiles) {
      const pairKey = `${f.sha256}|${f.kind}`;
      insertFileObjectMetadata(tx.db, f.staged, ts, tx.nextRevision);
      let impFileId = importFileIdByShaKind.get(pairKey);
      if (!impFileId) {
        impFileId = newId();
        insertRowDirect('import_file', {
          id: impFileId,
          batch_id: batchId,
          sha256: f.sha256,
          display_name: path.basename(f.displayName).slice(0, 255),
          original_relpath: path.basename(f.displayName).slice(0, 255),
          kind: f.kind || 'EXAM',
          sheet_summary: JSON.stringify(f.sheetSummary || { adapterId: f.adapterId || null, regions: f.regionsSummary || [] }),
          status: 'COMMITTED',
          created_at: ts,
          updated_at: ts,
          revision: tx.nextRevision
        });
        importFileIdByShaKind.set(pairKey, impFileId);
      }
      importFileDbIdByInternal.set(f.fileId, impFileId);
    }

    // Also map unpersisted file ids to null so helper signature uniform.
    for (const f of job.files) if (!importFileDbIdByInternal.has(f.fileId)) importFileDbIdByInternal.set(f.fileId, null as unknown as string);

    // 3. source_ref helpers (audit rows, intentionally not recorded in change_item).
    const sourceRefCache = new Map<string, string>();
    const sourceRefUuidByFileLoc = new Map<string, string>();
    const sourceRefUuidByLocOnly = new Map<string, string>();

    const ensureSourceRef = (
      internalFileId: string | null,
      loc: SourceLocator | null | undefined,
      opts?: {
        keySuffix?: string;
        sourceKind?: SourceLocator['sourceKind'];
        description?: string;
        locatorExtra?: Record<string, unknown>;
        fallback?: { sheetName?: string | null; rowNumber?: number | null; cellRange?: string | null; columnLabel?: string | null };
      }
    ): string => {
      const impFileId = internalFileId ? (importFileDbIdByInternal.get(internalFileId) || null) : null;
      const locIdPart = opts?.keySuffix || loc?.id || JSON.stringify([
        loc?.sheetName ?? opts?.fallback?.sheetName ?? null,
        loc?.rowNumber ?? opts?.fallback?.rowNumber ?? null,
        loc?.cellRange ?? opts?.fallback?.cellRange ?? null,
        loc?.columnLabel ?? opts?.fallback?.columnLabel ?? null
      ]);
      const cacheKey = `${impFileId || 'none'}|${locIdPart}`;
      const cached = sourceRefCache.get(cacheKey);
      if (cached) return cached;

      const rawKind = opts?.sourceKind || loc?.sourceKind || 'DIRECT_CELL';
      const sourceKind = SRC_KINDS.has(rawKind) ? rawKind : 'DIRECT_CELL';
      const id = newId();
      const locatorObj = { ...(loc?.locator || {}), ...(opts?.locatorExtra || {}) };
      const desc = (opts?.description || loc?.description || loc?.columnLabel || '导入来源').slice(0, 200);
      insertRowDirect('source_ref', {
        id,
        import_file_id: impFileId,
        sheet_name: loc?.sheetName ?? opts?.fallback?.sheetName ?? null,
        cell_range: loc?.cellRange ?? opts?.fallback?.cellRange ?? null,
        row_number: loc?.rowNumber ?? opts?.fallback?.rowNumber ?? null,
        column_label: loc?.columnLabel ?? opts?.fallback?.columnLabel ?? null,
        source_kind: sourceKind,
        locator_json: JSON.stringify(locatorObj),
        description: desc,
        created_at: ts,
        updated_at: ts,
        revision: tx.nextRevision
      });
      sourceRefCache.set(cacheKey, id);
      if (internalFileId) {
        const lookupId = loc?.id || opts?.keySuffix;
        if (lookupId) sourceRefUuidByFileLoc.set(`${internalFileId}|${lookupId}`, id);
      }
      if (loc?.id && !sourceRefUuidByLocOnly.has(loc.id)) sourceRefUuidByLocOnly.set(loc.id, id);
      return id;
    };

    const linkSourceRefsSafe = (parentId: string, childId: string, relation: string): void => {
      if (!parentId || !childId || parentId === childId) return;
      const fwd = tx.db.prepare('SELECT 1 FROM source_ref_link WHERE parent_ref_id=? AND child_ref_id=? AND relation=?').get(parentId, childId, relation);
      if (fwd) return;
      const rev = tx.db.prepare('SELECT 1 FROM source_ref_link WHERE parent_ref_id=? AND child_ref_id=?').get(childId, parentId);
      if (rev) return;
      tx.db.prepare('INSERT OR IGNORE INTO source_ref_link(parent_ref_id, child_ref_id, relation, created_at, revision) VALUES(?,?,?,?,?)')
        .run(parentId, childId, relation, ts, tx.nextRevision);
    };

    // Dictionary helpers (not recorded in change_item; retained on undo).
    const examSubjectCache = new Map<string, { id: string; subject_code: string; max_raw_u: number | null }>();
    const ensureExamSubject = (subjectCode: string, maxU?: number | null): { id: string; subject_code: string; max_raw_u: number | null } | null => {
      if (!examId || !subjectCode) return null;
      if (examSubjectCache.has(subjectCode)) return examSubjectCache.get(subjectCode)!;
      if (!tx.db.prepare('SELECT id FROM subject WHERE code=?').get(subjectCode)) {
        insertRowDirect('subject', {
          id: newId(), code: subjectCode, display_name: SUBJECT_DISPLAY_NAMES[subjectCode] || subjectCode,
          group_name: '扩展', is_active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision
        });
      }
      let row = tx.db.prepare('SELECT id, subject_code, max_raw_u FROM exam_subject WHERE exam_id=? AND subject_code=?').get(examId, subjectCode) as { id: string; subject_code: string; max_raw_u: number | null } | undefined;
      if (!row) {
        const id = newId();
        insertRowDirect('exam_subject', {
          id, exam_id: examId, subject_code: subjectCode,
          max_raw_u: maxU && maxU >= 0 ? maxU : (DEFAULT_SUBJECT_MAX_U[subjectCode] ?? null),
          paper_name: null, status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision
        });
        row = { id, subject_code: subjectCode, max_raw_u: maxU ?? DEFAULT_SUBJECT_MAX_U[subjectCode] ?? null };
      }
      examSubjectCache.set(subjectCode, row);
      return row;
    };

    const cohortCache = new Map<string, string>();
    const ensureCohort = (scopeTypeRaw: string, scopeLabel: string, populationKeyRaw: string, stream?: string | null): string | null => {
      if (!examId) return null;
      const scopeType = SCOPE_TYPES.has(scopeTypeRaw) ? scopeTypeRaw : 'OTHER';
      const populationKey = populationKeyRaw || `${scopeType}:ALL:${scopeLabel || scopeType}`;
      const key = `${scopeType}|${populationKey}`;
      if (cohortCache.has(key)) return cohortCache.get(key)!;
      const found = tx.db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(examId, scopeType, populationKey) as { id: string } | undefined;
      if (found) { cohortCache.set(key, found.id); return found.id; }
      const id = newId();
      insertRowDirect('exam_cohort', {
        id, exam_id: examId, scope_type: scopeType, scope_label: (scopeLabel || scopeType).slice(0, 120), population_key: populationKey.slice(0, 120),
        stream: stream || null, selection_group: null, rank_policy: 'STANDARD_COMPETITION', entity_ref: null,
        created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
      cohortCache.set(key, id);
      return id;
    };

    const examExists = examId ? Boolean(tx.db.prepare('SELECT 1 FROM exam WHERE id=?').get(examId)) : false;
    const classExists = (cid: string | null): boolean => Boolean(cid && tx.db.prepare('SELECT 1 FROM class WHERE id=?').get(cid));

    // Candidate number uniqueness across persons in this job (verified CANDIDATE_NO only when unique & non-conflicting).
    const candNoPersons = new Map<string, Set<string>>();
    for (const g of job.persons) {
      if (g.identityState === 'SKIPPED') continue;
      if (g.candidateNo && g.candidateNo.trim()) {
        const cn = g.candidateNo.trim();
        const set = candNoPersons.get(cn) || new Set<string>();
        set.add(g.personKey);
        candNoPersons.set(cn, set);
      }
    }

    const studentKeyToRealStudentId = new Map<string, string>();
    const personKeyToStudentId = new Map<string, string>();
    const studentIdToParticipantId = new Map<string, string>();

    // 4. Identity -> student / student_identifier / class_membership / participant.
    for (const g of job.persons) {
      if (g.identityState !== 'CONFIRMED_EXISTING' && g.identityState !== 'CONFIRMED_NEW') continue;
      if (!g.hasRoster && !g.hasExamParticipantData && !g.anchors.length) continue;

      const firstAnchor = g.anchors[0];
      let personSourceRefId: string | null = null;
      if (firstAnchor) {
        personSourceRefId = ensureSourceRef(firstAnchor.fileId, firstAnchor.locator, { description: '身份/人员行来源' });
      }

      let studentId: string;
      if (g.identityState === 'CONFIRMED_NEW') {
        studentId = newId();
        insertRecorded('student', {
          id: studentId, display_name: g.displayName.slice(0, 100), gender: g.gender || null,
          status: 'ACTIVE', merged_into_id: null, created_at: ts, updated_at: ts, revision: tx.nextRevision
        });
        counts.insert++;
        if (!personSourceRefId) {
          const scoreCand = job.scoreEntries.find((e) => e.personKey === g.personKey);
          if (scoreCand) personSourceRefId = ensureSourceRef(scoreCand.file.fileId, scoreCand.candidate.sourceLocator);
        }
      } else {
        studentId = g.studentId!;
        if (!tx.db.prepare('SELECT 1 FROM student WHERE id=?').get(studentId)) {
          throw new AppError('CONFLICT', '关联的学生档案已不存在，提交回滚');
        }
      }
      personKeyToStudentId.set(g.personKey, studentId);
      studentKeyToRealStudentId.set(g.personKey, studentId);
      studentKeyToRealStudentId.set(`new:${g.personKey}`, studentId);
      studentKeyToRealStudentId.set(studentId, studentId);

      if (!personSourceRefId) {
        const anyScore = job.scoreEntries.find((e) => e.personKey === g.personKey);
        if (anyScore) personSourceRefId = ensureSourceRef(anyScore.file.fileId, anyScore.candidate.sourceLocator);
      }

      // Identifiers (STUDENT_NO always unverified; CANDIDATE_NO verified only when exam-scoped & unique).
      const idItems = new Map<string, { kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER'; value: string }>();
      for (const a of g.anchors) {
        if (a.kind === 'ROSTER') {
          for (const idf of a.identifiers || []) {
            const v = String(idf.value || '').trim();
            if (v) idItems.set(`${idf.kind}|${v}`, { kind: idf.kind, value: v });
          }
        } else {
          if (a.candidateNo && a.candidateNo.trim()) idItems.set(`CANDIDATE_NO|${a.candidateNo.trim()}`, { kind: 'CANDIDATE_NO', value: a.candidateNo.trim() });
          if (a.admissionNo && a.admissionNo.trim()) idItems.set(`ADMISSION_NO|${a.admissionNo.trim()}`, { kind: 'ADMISSION_NO', value: a.admissionNo.trim() });
          if (a.studentNo && a.studentNo.trim()) idItems.set(`STUDENT_NO|${a.studentNo.trim()}`, { kind: 'STUDENT_NO', value: a.studentNo.trim() });
        }
      }
      for (const item of idItems.values()) {
        const issuer = item.kind === 'STUDENT_NO' ? 'SCHOOL' : item.kind === 'CANDIDATE_NO' || item.kind === 'ADMISSION_NO' ? 'EXAM_REGISTRATION' : 'MANUAL';
        const identExamId = item.kind === 'STUDENT_NO' ? null : (examId && examExists ? examId : null);
        const existingIds = tx.db.prepare('SELECT exam_id FROM student_identifier WHERE student_id=? AND kind=? AND value_text=? AND issuer=?').all(studentId, item.kind, item.value, issuer) as Array<{ exam_id: string | null }>;
        if (existingIds.some((r) => (r.exam_id || null) === (identExamId || null))) continue;

        let verified = 0;
        if (item.kind === 'CANDIDATE_NO' && identExamId && !g.ambiguousInSource) {
          const uniqSet = candNoPersons.get(item.value);
          if (!uniqSet || uniqSet.size <= 1) {
            const slotUsed = tx.db.prepare(`
              SELECT 1 FROM student_identifier WHERE verified=1 AND issuer=? AND kind=? AND value_text=?
              AND COALESCE(exam_id,'')=COALESCE(?,'') AND COALESCE(valid_from,'')=''
            `).get(issuer, item.kind, item.value, identExamId);
            if (!slotUsed) {
              try {
                assertNoVerifiedIdentifierOverlap(ctx, {
                  studentId, issuer, kind: item.kind, valueText: item.value,
                  examId: identExamId, verified: true
                });
                verified = 1;
              } catch {
                verified = 0;
              }
            }
          }
        }

        insertRecorded('student_identifier', {
          id: newId(), student_id: studentId, issuer, kind: item.kind, value_text: item.value,
          valid_from: null, valid_to: null, exam_id: identExamId, verified,
          source_ref_id: personSourceRefId, created_at: ts, updated_at: ts, revision: tx.nextRevision
        });
      }

      // Roster class membership (never touch historical participant class or non-listed students).
      if (g.hasRoster) {
        const mClassId = g.classId || job.rosterClassId || job.targetClassId || null;
        if (mClassId && classExists(mClassId)) {
          const today = ts.slice(0, 10);
          const overlap = tx.db.prepare(`
            SELECT id FROM class_membership WHERE student_id=? AND class_id=? AND status='ACTIVE' AND (to_date IS NULL OR to_date >= ?) LIMIT 1
          `).get(studentId, mClassId, today);
          if (!overlap) {
            insertRecorded('class_membership', {
              id: newId(), student_id: studentId, class_id: mClassId, from_date: today, to_date: null,
              selection_group: g.selectionGroup || null, status: 'ACTIVE', is_primary: 1,
              source_ref_id: personSourceRefId, created_at: ts, updated_at: ts, revision: tx.nextRevision
            });
            counts.insert++;
          }
        }
      }

      // Participant for target exam.
      if (examId && examExists && g.hasExamParticipantData) {
        const personScores = job.scoreEntries.filter((e) => e.personKey === g.personKey && !e.skipped);
        const partAnchor = g.anchors.find((a) => a.kind === 'PARTICIPANT');
        let participationState: 'PARTICIPATING' | 'ABSENT' | 'NOT_SELECTED' | 'UNKNOWN' = 'PARTICIPATING';
        if (personScores.length) {
          if (personScores.some((s) => s.valueStatus === 'VALID')) participationState = 'PARTICIPATING';
          else if (personScores.every((s) => s.valueStatus === 'ABSENT')) participationState = 'ABSENT';
          else if (personScores.every((s) => s.valueStatus === 'NOT_SELECTED')) participationState = 'NOT_SELECTED';
          else participationState = 'PARTICIPATING';
        } else if (partAnchor?.participantState === 'ABSENT') {
          participationState = 'ABSENT';
        } else if (partAnchor?.participantState === 'UNKNOWN') {
          participationState = 'UNKNOWN';
        }

        let partSourceRefId = personSourceRefId;
        if (partAnchor) partSourceRefId = ensureSourceRef(partAnchor.fileId, partAnchor.locator, { description: '考试参与者行来源' });
        if (!partSourceRefId) {
          partSourceRefId = ensureSourceRef(g.anchors[0]?.fileId || persistedFiles[0]?.fileId || null, null, {
            sourceKind: 'COMPUTED', description: '参与者汇总来源', keySuffix: `part-computed:${g.personKey}`
          });
        }

        const histClassIdCandidate = g.classId || job.targetClassId || null;
        const histClassId = classExists(histClassIdCandidate) ? histClassIdCandidate : null;
        const classLabelSnapshot = g.classLabel || null;
        const selectionGroupSnapshot = g.selectionGroup || null;

        const existingP = tx.db.prepare('SELECT * FROM participant WHERE exam_id=? AND student_id=?').get(examId, studentId) as DbRow | undefined;
        let participantId: string;
        if (!existingP) {
          participantId = newId();
          insertRecorded('participant', {
            id: participantId, exam_id: examId, student_id: studentId,
            historical_class_id: histClassId, class_label_snapshot: classLabelSnapshot,
            selection_group_snapshot: selectionGroupSnapshot, participation_state: participationState,
            source_ref_id: partSourceRefId, created_at: ts, updated_at: ts, revision: tx.nextRevision
          });
          counts.insert++;
        } else {
          participantId = String(existingP.id);
          const patch: Record<string, unknown> = {};
          if (existingP.class_label_snapshot === null && classLabelSnapshot !== null) patch.class_label_snapshot = classLabelSnapshot;
          if (existingP.selection_group_snapshot === null && selectionGroupSnapshot !== null) patch.selection_group_snapshot = selectionGroupSnapshot;
          if (!existingP.source_ref_id) patch.source_ref_id = partSourceRefId;
          if (existingP.participation_state === 'UNKNOWN' && participationState !== 'UNKNOWN') patch.participation_state = participationState;
          // historical_class_id is NEVER overwritten on existing participants.
          if (Object.keys(patch).length > 0) {
            updateRecorded('participant', participantId, { ...patch, updated_at: ts, revision: tx.nextRevision });
            counts.update++;
          } else {
            counts.unchanged++;
          }
        }
        studentIdToParticipantId.set(studentId, participantId);

        // participant_subject_state (composite PK -> direct SQL, not recorded in change_item).
        const subjectStatus = new Map<string, { valid: number; absent: number; notSel: number; total: number }>();
        for (const s of personScores) {
          const sc = s.candidate.subjectCode || (/^subject:([a-zA-Z0-9_]+):/.exec(s.candidate.metricCode)?.[1]);
          if (!sc) continue;
          const cur = subjectStatus.get(sc) || { valid: 0, absent: 0, notSel: 0, total: 0 };
          cur.total++;
          if (s.valueStatus === 'VALID') cur.valid++;
          else if (s.valueStatus === 'ABSENT') cur.absent++;
          else if (s.valueStatus === 'NOT_SELECTED') cur.notSel++;
          subjectStatus.set(sc, cur);
        }
        for (const [sc, st] of subjectStatus) {
          const es = ensureExamSubject(sc, DEFAULT_SUBJECT_MAX_U[sc]);
          if (!es) continue;
          const status = st.valid > 0 ? 'PRESENT' : st.absent === st.total && st.total > 0 ? 'ABSENT' : st.notSel === st.total && st.total > 0 ? 'NOT_SELECTED' : 'UNKNOWN';
          const existingSS = tx.db.prepare('SELECT status FROM participant_subject_state WHERE participant_id=? AND exam_subject_id=?').get(participantId, es.id) as { status: string } | undefined;
          if (!existingSS) {
            insertRowDirect('participant_subject_state', {
              participant_id: participantId, exam_subject_id: es.id, status, source_ref_id: partSourceRefId,
              revision: tx.nextRevision, created_at: ts, updated_at: ts
            });
          } else if (existingSS.status !== status && status !== 'UNKNOWN') {
            tx.db.prepare('UPDATE participant_subject_state SET status=?, source_ref_id=?, revision=?, updated_at=? WHERE participant_id=? AND exam_subject_id=?')
              .run(status, partSourceRefId, tx.nextRevision, ts, participantId, es.id);
          }
        }
      }
    }

    const getParticipantIdForStudent = (studentId: string): string | undefined => {
      if (studentIdToParticipantId.has(studentId)) return studentIdToParticipantId.get(studentId);
      if (!examId) return undefined;
      const row = tx.db.prepare('SELECT id FROM participant WHERE exam_id=? AND student_id=?').get(examId, studentId) as { id: string } | undefined;
      if (row) { studentIdToParticipantId.set(studentId, row.id); return row.id; }
      return undefined;
    };

    // 5. score_metric + score_fact.
    const metricCache = new Map<string, { id: string; score_basis: string; max_u: number | null }>();
    const ensureMetric = (opts: {
      metricCode: string; basis: string; kind: string; subjectCode?: string | null; maxU?: number | null; label: string;
    }): { id: string; score_basis: string; max_u: number | null } | null => {
      if (!examId || !examExists) return null;
      let code = opts.metricCode || 'metric:custom';
      let row = tx.db.prepare('SELECT id, score_basis, max_u FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, code) as { id: string; score_basis: string; max_u: number | null } | undefined;
      if (row && row.score_basis !== opts.basis) {
        code = `${code}:${opts.basis === 'OTHER' ? 'unconfirmed' : opts.basis.toLowerCase()}`;
        row = tx.db.prepare('SELECT id, score_basis, max_u FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, code) as { id: string; score_basis: string; max_u: number | null } | undefined;
      }
      const cacheKey = `${code}|${opts.basis}`;
      if (metricCache.has(cacheKey)) return metricCache.get(cacheKey)!;
      if (row) { metricCache.set(cacheKey, row); return row; }

      const kind = opts.kind === 'TOTAL' || opts.kind === 'COMBINATION' || opts.kind === 'SUBJECT' ? opts.kind : 'SUBJECT';
      const basis = ['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER'].includes(opts.basis) ? opts.basis : 'OTHER';
      const sc = opts.subjectCode || null;
      const es = kind === 'SUBJECT' && sc ? ensureExamSubject(sc, opts.maxU) : null;
      const maxU = opts.maxU && opts.maxU > 0 ? opts.maxU : (kind === 'SUBJECT' && sc ? (DEFAULT_SUBJECT_MAX_U[sc] ?? null) : null);
      const id = newId();
      insertRowDirect('score_metric', {
        id, exam_id: examId, exam_subject_id: es ? es.id : null, metric_code: code, kind, score_basis: basis,
        max_u: maxU && maxU > 0 ? maxU : null, definition_json: JSON.stringify({ sourceMetricCode: opts.metricCode, scoreBasis: basis }),
        display_name: (opts.label || code).slice(0, 120), created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
      const created = { id, score_basis: basis, max_u: maxU && maxU > 0 ? maxU : null };
      metricCache.set(cacheKey, created);
      return created;
    };

    const scoreFactIdByStudentMetric = new Map<string, string>();
    for (const e of job.scoreEntries) {
      if (e.skipped) continue;
      const studentId = personKeyToStudentId.get(e.personKey) || e.studentId || undefined;
      if (!studentId || !examId) continue;
      const participantId = getParticipantIdForStudent(studentId);
      if (!participantId) continue;
      const metric = ensureMetric({
        metricCode: e.effectiveMetricCode, basis: e.effectiveBasis, kind: e.candidate.kind,
        subjectCode: e.candidate.subjectCode || null, maxU: e.candidate.maxU, label: e.candidate.metricLabel
      });
      if (!metric) continue;

      const valueStatus = VALUE_STATUSES.has(e.valueStatus) ? e.valueStatus : 'MISSING';
      const pointsU = valueStatus === 'VALID' ? e.pointsU : null;
      if (valueStatus === 'VALID' && (pointsU === null || !Number.isInteger(pointsU) || pointsU < 0 || (metric.max_u !== null && pointsU > metric.max_u))) {
        throw new AppError('CONFLICT', '存在非法分数（越界或精度非法），提交已回滚');
      }
      const quality = e.effectiveBasis === 'OTHER' || valueStatus === 'MISSING' || valueStatus === 'PENDING' ? 'UNVERIFIED' : 'VERIFIED';
      const sourceRefId = ensureSourceRef(e.file.fileId, e.candidate.sourceLocator, { description: e.candidate.metricLabel });

      const existing = tx.db.prepare('SELECT * FROM score_fact WHERE participant_id=? AND metric_id=?').get(participantId, metric.id) as DbRow | undefined;
      let scoreFactId: string;
      if (!existing) {
        scoreFactId = newId();
        insertRecorded('score_fact', {
          id: scoreFactId, participant_id: participantId, metric_id: metric.id, points_u: pointsU,
          value_status: valueStatus, quality, source_ref_id: sourceRefId, batch_id: batchId,
          origin: 'IMPORTED', active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision
        });
        counts.insert++;
      } else {
        scoreFactId = String(existing.id);
        const same = existing.value_status === valueStatus && (existing.points_u ?? null) === pointsU;
        if (same && existing.active === 1) {
          counts.unchanged++;
          linkSourceRefsSafe(sourceRefId, String(existing.source_ref_id), 'CONFIRMED_BY');
        } else if (same && existing.active === 0) {
          updateRecorded('score_fact', scoreFactId, { active: 1, source_ref_id: sourceRefId, updated_at: ts, revision: tx.nextRevision });
          counts.update++;
        } else if (e.conflictAction === 'useNew') {
          updateRecorded('score_fact', scoreFactId, {
            points_u: pointsU, value_status: valueStatus, quality, source_ref_id: sourceRefId,
            batch_id: batchId, origin: 'IMPORTED', active: 1, updated_at: ts, revision: tx.nextRevision
          });
          counts.update++;
        } else {
          throw new AppError('CONFLICT', '成绩与已存在事实不一致且未确认采用新值，拒绝静默覆盖并回滚整批');
        }
      }
      scoreFactIdByStudentMetric.set(`${studentId}|${e.effectiveMetricCode}`, scoreFactId);
      if (!scoreFactIdByStudentMetric.has(`${studentId}|${e.candidate.metricCode}`)) {
        scoreFactIdByStudentMetric.set(`${studentId}|${e.candidate.metricCode}`, scoreFactId);
      }
    }

    // 6. rank_fact (no batch_id column; tied to score_fact + cohort + origin='SOURCE').
    for (const r of job.rankEntries) {
      if (r.skipped) continue;
      const studentId = personKeyToStudentId.get(r.personKey) || r.studentId || undefined;
      if (!studentId || !examId) continue;
      const participantId = getParticipantIdForStudent(studentId);
      if (!participantId) continue;
      const scopeType = SCOPE_TYPES.has(r.candidate.scopeType) ? r.candidate.scopeType : 'OTHER';
      const populationKey = r.candidate.populationKey || `${scopeType}:${r.candidate.scopeLabel}`;
      const cohortId = ensureCohort(scopeType, r.candidate.scopeLabel || scopeType, populationKey, r.candidate.stream);
      if (!cohortId) continue;

      let scoreFactId = scoreFactIdByStudentMetric.get(`${studentId}|${r.effectiveMetricCode}`)
        || scoreFactIdByStudentMetric.get(`${studentId}|${r.candidate.metricCode}`);
      if (!scoreFactId) {
        const sfRow = tx.db.prepare(`
          SELECT sf.id FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
          WHERE sf.participant_id=? AND sf.active=1 AND (sm.metric_code=? OR sm.metric_code=?) LIMIT 1
        `).get(participantId, r.effectiveMetricCode, r.candidate.metricCode) as { id: string } | undefined;
        scoreFactId = sfRow?.id;
      }
      if (!scoreFactId) {
        commitWarnings.push(`指标 ${r.effectiveMetricCode} 缺少对应成绩事实，1 条 ${scopeType} 排名已跳过（未硬造分数）`);
        continue;
      }

      const status = r.status === 'MISSING' || r.status === 'NOT_APPLICABLE' ? r.status : 'VALID';
      const rankValue = status === 'VALID' ? r.rankValue : null;
      if (status === 'VALID' && (rankValue === null || !Number.isInteger(rankValue) || rankValue < 1)) {
        throw new AppError('CONFLICT', '存在非法名次（小于1或非整数），提交已回滚');
      }
      const sourceRefId = ensureSourceRef(r.file.fileId, r.candidate.sourceLocator, { description: r.candidate.scopeLabel || '排名来源' });
      const existing = tx.db.prepare(`SELECT * FROM rank_fact WHERE score_fact_id=? AND cohort_id=? AND origin='SOURCE'`).get(scoreFactId, cohortId) as DbRow | undefined;

      if (!existing) {
        insertRecorded('rank_fact', {
          id: newId(), score_fact_id: scoreFactId, cohort_id: cohortId, rank_value: rankValue,
          status, origin: 'SOURCE', source_ref_id: sourceRefId, active: 1,
          created_at: ts, updated_at: ts, revision: tx.nextRevision
        });
        counts.insert++;
      } else {
        const same = existing.rank_value === rankValue && existing.status === status;
        if (same && existing.active === 1) {
          counts.unchanged++;
        } else if (same && existing.active === 0) {
          updateRecorded('rank_fact', String(existing.id), { active: 1, source_ref_id: sourceRefId, updated_at: ts, revision: tx.nextRevision });
          counts.update++;
        } else if (r.conflictAction === 'useNew') {
          updateRecorded('rank_fact', String(existing.id), {
            rank_value: rankValue, status, source_ref_id: sourceRefId, active: 1, updated_at: ts, revision: tx.nextRevision
          });
          counts.update++;
        } else {
          throw new AppError('CONFLICT', '排名与已存在事实冲突且未确认采用新值，拒绝静默覆盖并回滚整批');
        }
      }
    }

    // 7. Questions, question_score, question_reconcile, group_metric.
    const questionIdBySubjectExt = new Map<string, string>();
    const questionMaxU = new Map<string, number | null>();
    const questionIdByExternal = new Map<string, string>();
    const questionParentLinks: Array<{ id: string; subjectCode: string; parentExternalCode: string }> = [];

    if (examId && examExists) {
      for (const q of job.questions) {
        const es = ensureExamSubject(q.subjectCode, q.candidate.nodeKind === 'LEAF' ? q.candidate.maxU : (DEFAULT_SUBJECT_MAX_U[q.subjectCode] ?? null));
        if (!es) continue;
        const qidKey = `${q.subjectCode}|${q.candidate.externalCode}`;
        const countInTotal = q.candidate.nodeKind === 'LEAF' ? 1 : q.candidate.nodeKind === 'PAPER_SUMMARY' ? 0 : (q.candidate.countInTotal ? 1 : 0);
        const maxU = q.candidate.maxU !== null && q.candidate.maxU !== undefined && q.candidate.maxU >= 0 ? q.candidate.maxU : null;
        const sourceRefId = ensureSourceRef(q.file.fileId, q.candidate.sourceLocator, { description: `题目 ${q.candidate.externalCode} 来源` });
        const existing = tx.db.prepare('SELECT * FROM question WHERE exam_subject_id=? AND external_code=?').get(es.id, q.candidate.externalCode) as DbRow | undefined;
        let qid: string;
        if (!existing) {
          qid = newId();
          insertRecorded('question', {
            id: qid, exam_subject_id: es.id, external_code: q.candidate.externalCode,
            display_number: String(q.candidate.displayNumber || q.candidate.externalCode).slice(0, 60),
            parent_id: null, node_kind: q.candidate.nodeKind, section_key: q.candidate.sectionKey || null,
            max_u: maxU, count_in_total: countInTotal, display_order: q.candidate.displayOrder || 0,
            source_ref_id: sourceRefId, active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision
          });
          counts.insert++;
        } else {
          qid = String(existing.id);
          const patch: Record<string, unknown> = {};
          const fields: Record<string, unknown> = {
            display_number: String(q.candidate.displayNumber || q.candidate.externalCode).slice(0, 60),
            node_kind: q.candidate.nodeKind, section_key: q.candidate.sectionKey || null,
            max_u: maxU, count_in_total: countInTotal, display_order: q.candidate.displayOrder || 0
          };
          for (const [k, v] of Object.entries(fields)) {
            if (existing[k] !== v) patch[k] = v;
          }
          if (existing.active !== 1) patch.active = 1;
          if (Object.keys(patch).length > 0) {
            updateRecorded('question', qid, { ...patch, updated_at: ts, revision: tx.nextRevision });
            counts.update++;
          } else {
            counts.unchanged++;
          }
        }
        questionIdBySubjectExt.set(qidKey, qid);
        questionMaxU.set(qid, maxU);
        if (!questionIdByExternal.has(q.candidate.externalCode)) questionIdByExternal.set(q.candidate.externalCode, qid);
        if (q.candidate.parentExternalCode) questionParentLinks.push({ id: qid, subjectCode: q.subjectCode, parentExternalCode: q.candidate.parentExternalCode });
      }

      // Pass 2: parent linkage.
      for (const link of questionParentLinks) {
        const parentId = questionIdBySubjectExt.get(`${link.subjectCode}|${link.parentExternalCode}`);
        if (!parentId || parentId === link.id) continue;
        const cur = selectById('question', link.id);
        if (cur.parent_id !== parentId) {
          updateRecorded('question', link.id, { parent_id: parentId, updated_at: ts, revision: tx.nextRevision });
          counts.update++;
        }
      }

      // question_score plans: explicit first, derived fills gaps.
      interface QScorePlan {
        participantId: string;
        questionId: string;
        pointsU: number | null;
        status: string;
        origin: string;
        quality: string;
        sourceRefId: string;
      }
      const qScorePlans = new Map<string, QScorePlan>();
      for (const qs of job.explicitQuestionScores) {
        if (qs.skipped) continue;
        const studentId = personKeyToStudentId.get(qs.personKey) || qs.studentId;
        if (!studentId) continue;
        const participantId = getParticipantIdForStudent(studentId);
        if (!participantId) continue;
        const qid = questionIdByExternal.get(qs.candidate.questionExternalCode);
        if (!qid) continue;
        const st = Q_STATUS.has(qs.status) ? qs.status : 'MISSING';
        qScorePlans.set(`${participantId}|${qid}`, {
          participantId, questionId: qid, pointsU: st === 'VALID' ? qs.pointsU : null, status: st,
          origin: Q_ORIGINS.has(qs.candidate.origin) ? qs.candidate.origin : 'IMPORTED',
          quality: Q_QUALITY.has(qs.candidate.quality) ? qs.candidate.quality : 'VERIFIED',
          sourceRefId: ensureSourceRef(qs.file.fileId, qs.candidate.sourceLocator, { description: `逐题分 ${qs.candidate.questionExternalCode}` })
        });
      }

      const derivedSourceRefCache = new Map<string, string>();
      for (const d of job.derivedQuestionScores) {
        const studentId = studentKeyToRealStudentId.get(d.studentKey) || (d.studentKey.startsWith('new:') ? undefined : d.studentKey);
        if (!studentId) continue;
        const participantId = getParticipantIdForStudent(studentId);
        if (!participantId) continue;
        const qid = questionIdBySubjectExt.get(`${d.subjectCode}|${d.externalCode}`);
        if (!qid) continue;
        const planKey = `${participantId}|${qid}`;
        if (qScorePlans.has(planKey)) continue; // explicit verified score takes precedence over derived

        const listFile = fileByFileId.get(d.listFileId) || persistedFiles[0];
        const listLoc = listFile?.candidates.sourceRefs.find((x) => x.id === d.listSourceRefId) || null;
        const listSourceRefId = ensureSourceRef(listFile?.fileId || d.listFileId, listLoc, {
          keySuffix: `list-src:${d.listSourceRefId}`,
          sourceKind: 'DIRECT_CELL',
          description: `题 ${d.externalCode} 未满分名单来源`,
          fallback: {
            sheetName: listLoc?.sheetName || listFile?.regionsSummary?.[0]?.sheetName || null,
            rowNumber: d.listRowNumber ?? listLoc?.rowNumber ?? null,
            cellRange: d.listCellRange ?? listLoc?.cellRange ?? null,
            columnLabel: '答错名单'
          },
          locatorExtra: { externalCode: d.externalCode, listLocatorId: d.listSourceRefId }
        });

        let sourceRefId = listSourceRefId;
        if (d.ruleDerived) {
          const ruleKey = `${d.externalCode}|${d.fullMarkU}|${listSourceRefId}`;
          let derivedRefId = derivedSourceRefCache.get(ruleKey);
          if (!derivedRefId) {
            derivedRefId = ensureSourceRef(listFile?.fileId || d.listFileId, null, {
              keySuffix: `rule-derived:${d.externalCode}:${d.fullMarkU}`,
              sourceKind: 'RULE_DERIVED',
              description: `按已确认实考集合与未满分名单规则推定题 ${d.externalCode} 满分`,
              fallback: { sheetName: listLoc?.sheetName || null, rowNumber: d.listRowNumber ?? null, cellRange: null, columnLabel: null },
              locatorExtra: {
                rule: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED',
                fullMarkU: d.fullMarkU,
                externalCode: d.externalCode,
                listSourceRefId
              }
            });
            derivedSourceRefCache.set(ruleKey, derivedRefId);
          }
          linkSourceRefsSafe(listSourceRefId, derivedRefId, 'LIST_SOURCE');
          sourceRefId = derivedRefId;
        }

        const st = d.status === 'VALID' && d.pointsU !== null ? 'VALID' : (Q_STATUS.has(d.status) ? d.status : 'MISSING');
        qScorePlans.set(planKey, {
          participantId, questionId: qid, pointsU: st === 'VALID' ? d.pointsU : null, status: st,
          origin: d.ruleDerived ? 'RECONSTRUCTED' : 'IMPORTED',
          quality: d.quality, sourceRefId
        });
      }

      for (const plan of qScorePlans.values()) {
        const maxU = questionMaxU.get(plan.questionId) ?? null;
        if (plan.status === 'VALID' && (plan.pointsU === null || plan.pointsU < 0 || (maxU !== null && plan.pointsU > maxU))) {
          throw new AppError('CONFLICT', '逐题分超出合法范围，提交回滚');
        }
        const existing = tx.db.prepare('SELECT * FROM question_score WHERE participant_id=? AND question_id=?').get(plan.participantId, plan.questionId) as DbRow | undefined;
        if (!existing) {
          insertRecorded('question_score', {
            id: newId(), participant_id: plan.participantId, question_id: plan.questionId,
            points_u: plan.pointsU, status: plan.status, origin: plan.origin, quality: plan.quality,
            source_ref_id: plan.sourceRefId, batch_id: batchId, active: 1,
            created_at: ts, updated_at: ts, revision: tx.nextRevision
          });
          counts.insert++;
        } else {
          const same = existing.status === plan.status && (existing.points_u ?? null) === (plan.pointsU ?? null);
          if (same && existing.active === 1) {
            counts.unchanged++;
          } else if (plan.origin === 'RECONSTRUCTED' && existing.origin !== 'RECONSTRUCTED' && existing.active === 1) {
            counts.unchanged++; // never overwrite explicit verified score with inferred mark
          } else {
            updateRecorded('question_score', String(existing.id), {
              points_u: plan.pointsU, status: plan.status, origin: plan.origin, quality: plan.quality,
              source_ref_id: plan.sourceRefId, batch_id: batchId, active: 1, updated_at: ts, revision: tx.nextRevision
            });
            counts.update++;
          }
        }
      }

      // question_reconcile (no active column).
      for (const r of job.derivedReconciles) {
        const studentId = studentKeyToRealStudentId.get(r.studentKey) || (r.studentKey.startsWith('new:') ? undefined : r.studentKey);
        if (!studentId) continue;
        const participantId = getParticipantIdForStudent(studentId);
        if (!participantId) continue;
        const es = ensureExamSubject(r.subjectCode, DEFAULT_SUBJECT_MAX_U[r.subjectCode]);
        if (!es) continue;
        const existing = tx.db.prepare('SELECT * FROM question_reconcile WHERE participant_id=? AND exam_subject_id=?').get(participantId, es.id) as DbRow | undefined;
        if (!existing) {
          insertRecorded('question_reconcile', {
            id: newId(), participant_id: participantId, exam_subject_id: es.id,
            leaf_sum_u: r.leafSumU, official_raw_u: r.officialRawU, delta_u: r.deltaU,
            state: r.state, revision: tx.nextRevision, method_version: '1.0.0', created_at: ts, updated_at: ts
          });
        } else {
          updateRecorded('question_reconcile', String(existing.id), {
            leaf_sum_u: r.leafSumU, official_raw_u: r.officialRawU, delta_u: r.deltaU,
            state: r.state, updated_at: ts
          });
        }
      }

      // group_metric (CLASS and SCHOOL separated by cohort scope_type; school 109 people never touch personal tables).
      for (const gs of job.groupStats) {
        if (gs.skipped) continue;
        const g = gs.candidate;
        const populationKey = g.populationKey || `${g.cohortScope}:${g.cohortLabel}`;
        const cohortId = ensureCohort(g.cohortScope, g.cohortLabel || g.cohortScope, populationKey);
        if (!cohortId) continue;
        const subjectCode = g.subjectCode || job.subjectCode || 'history';
        const questionId = g.questionExternalCode
          ? (questionIdBySubjectExt.get(`${subjectCode}|${g.questionExternalCode}`) || questionIdByExternal.get(g.questionExternalCode) || null)
          : null;
        const metricId = g.metricCode
          ? ((tx.db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, g.metricCode) as { id: string } | undefined)?.id || null)
          : null;
        const thresholdJson = JSON.stringify(g.threshold || '');
        const naturalKey = [metricId || '', cohortId, questionId || '', g.metricKind, JSON.stringify(g.threshold || '')].join('|');
        const sourceRefId = ensureSourceRef(gs.file.fileId, g.sourceLocator, { description: `群体统计 ${g.cohortScope} ${g.metricKind}` });

        const existing = tx.db.prepare('SELECT * FROM group_metric WHERE natural_key=?').get(naturalKey) as DbRow | undefined;
        if (!existing) {
          insertRecorded('group_metric', {
            id: newId(), exam_id: examId, metric_id: metricId, cohort_id: cohortId, question_id: questionId,
            metric_kind: g.metricKind, value_num: g.valueNum ?? null, unit: g.unit || '', valid_count: g.validCount ?? null,
            threshold_json: thresholdJson, natural_key: naturalKey, source_ref_id: sourceRefId, active: 1,
            created_at: ts, updated_at: ts, revision: tx.nextRevision
          });
          counts.insert++;
        } else {
          if (existing.value_num !== (g.valueNum ?? null) || (existing.valid_count ?? null) !== (g.validCount ?? null) || existing.active !== 1) {
            updateRecorded('group_metric', String(existing.id), {
              value_num: g.valueNum ?? null, valid_count: g.validCount ?? null, unit: g.unit || '',
              source_ref_id: sourceRefId, active: 1, updated_at: ts, revision: tx.nextRevision
            });
            counts.update++;
          } else {
            counts.unchanged++;
          }
        }
      }
    }

    // Skipped records counted in skip bucket.
    counts.skip += job.scoreEntries.filter((e) => e.skipped).length + job.rankEntries.filter((e) => e.skipped).length;

    // 8. import_issue persistence (warnings/info + resolved blockers; messages redacted of student names).
    const issueInsert = (opts: { code: string; severity: 'BLOCKER' | 'WARNING' | 'INFO'; message: string; locatorText?: string | null; sourceRefId?: string | null; resolution?: string | null; resolvedAt?: string | null }) => {
      insertRowDirect('import_issue', {
        id: newId(), batch_id: batchId, code: opts.code.slice(0, 80), severity: opts.severity,
        source_ref_id: opts.sourceRefId || null, candidate_locator: (opts.locatorText || '').slice(0, 200) || null,
        message: redactStudentNames(opts.message, allStudentNames),
        resolution: opts.resolution || null, resolved_at: opts.resolvedAt || null,
        created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
    };

    for (const ii of job.internalIssues) {
      if (ii.issue.severity === 'BLOCKER') continue;
      const locText = ii.locator ? locatorDisplayText(ii.locator) : (ii.fileId ? `文件 ${fileByFileId.get(ii.fileId)?.displayName || ''}`.trim() : '');
      const srUuid = (ii.fileId && ii.issue.sourceRef ? sourceRefUuidByFileLoc.get(`${ii.fileId}|${ii.issue.sourceRef}`) : undefined)
        || (ii.issue.sourceRef ? sourceRefUuidByLocOnly.get(ii.issue.sourceRef) : undefined)
        || null;
      issueInsert({
        code: ii.issue.code, severity: ii.issue.severity, message: ii.issue.message,
        locatorText: locText, sourceRefId: srUuid
      });
    }
    for (const rl of job.resolutionLog) {
      issueInsert({
        code: rl.code, severity: 'BLOCKER', message: rl.message,
        locatorText: rl.candidateLocator || null, resolution: rl.resolution, resolvedAt: ts
      });
    }
    for (const w of commitWarnings) {
      issueInsert({ code: 'COMMIT_WARNING', severity: 'WARNING', message: w, locatorText: null });
    }

    // 9. Finalize batch row inside transaction (atomic with all business facts & change_items).
    const hasChangeItems = tx.changeItems.length > 0;
    const effectiveCommitRevision = hasChangeItems ? tx.nextRevision : tx.currentRevision;
    tx.db.prepare(`
      UPDATE import_batch SET state='COMMITTED', commit_revision=?, counts_json=?, finished_at=?, revision=?, updated_at=? WHERE id=?
    `).run(effectiveCommitRevision, JSON.stringify(counts), ts, effectiveCommitRevision, ts, batchId);

    // 10. Test-only hook for G-17 mid-transaction failure simulation (runs INSIDE transaction after partial writes).
    testHook?.beforeCommit?.('after_scores');

    return { batchId, counts, commitWarnings };
  }, { batchId });

  const workResult = txOut.result;
  const commitResult: JobCommitResult = {
    batchId: workResult.batchId,
    counts: workResult.counts,
    dataRevision: txOut.dataRevision,
    revision: txOut.dataRevision,
    unchanged: workResult.counts.unchanged,
    changeSetId: txOut.changeSetId,
    ...(workResult.commitWarnings.length ? { warnings: workResult.commitWarnings } : {})
  };
  return { commitResult, dataRevision: txOut.dataRevision };
}

/** Read latest batch state after undo for callers/tests. */
export function getBatchStateRaw(db: ServiceContext['dbm']['db'], batchId: string): string | undefined {
  return (db.prepare('SELECT state FROM import_batch WHERE id=?').get(batchId) as { state: string } | undefined)?.state;
}
