import { AppError, newId, nowIso } from '../../shared/contracts/common';
import type { ServiceContext } from './context';

/**
 * Local persistence bridge for AI sessions/messages/evidence/drafts.
 * Important: these auxiliary AI metadata writes intentionally do NOT advance workspace_meta.data_revision.
 * Otherwise persisting evidence mid-run would invalidate the run's frozen business revision (STALE_REVISION self-trigger).
 * Teacher-confirmed business writes go through followup/report/import services which do advance data_revision.
 */

function parseJsonSafe(text: string | null | undefined, fallback: unknown): unknown {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function mapEvidence(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: r.id,
    runId: r.run_id, run_id: r.run_id,
    sessionId: r.session_id, session_id: r.session_id,
    dataRevision: r.data_revision, data_revision: r.data_revision,
    metricVersion: r.metric_version, metric_version: r.metric_version,
    toolName: r.tool_name, tool_name: r.tool_name,
    scopeJson: r.scope_json, scope_json: r.scope_json,
    queryResultJson: r.query_result_json, query_result_json: r.query_result_json,
    sourceRefIdsJson: r.source_ref_ids_json, source_ref_ids_json: r.source_ref_ids_json,
    createdAt: r.created_at, created_at: r.created_at
  };
}

function mapSession(r: Record<string, unknown>): Record<string, unknown> {
  const ctx = parseJsonSafe(String(r.context_json || '{}'), {});
  return {
    id: r.id, title: r.title,
    createdAt: r.created_at, created_at: r.created_at,
    updatedAt: r.updated_at, updated_at: r.updated_at,
    contextJson: r.context_json, context_json: r.context_json, context: ctx,
    scopeMode: r.scope_mode, scope_mode: r.scope_mode,
    retentionPolicy: r.retention_policy,
    revision: r.revision
  };
}

function mapMessage(r: Record<string, unknown>): Record<string, unknown> {
  const evidenceIds = parseJsonSafe(String(r.evidence_ids_json || '[]'), []) as string[];
  const localContent = (r.local_content_nullable as string | null) ?? null;
  const sanitized = String(r.sanitized_content || '');
  return {
    id: r.id,
    sessionId: r.session_id, session_id: r.session_id,
    role: r.role,
    roleLower: String(r.role || '').toLowerCase(),
    sanitizedContent: sanitized, sanitized_content: sanitized,
    localContent, local_content_nullable: localContent,
    content: localContent || sanitized,
    requestId: r.request_id,
    contextSnapshotJson: r.context_snapshot_json, context_snapshot_json: r.context_snapshot_json,
    dataRevision: r.data_revision, data_revision: r.data_revision,
    status: r.status,
    evidenceIds, evidence_ids_json: r.evidence_ids_json,
    createdAt: r.created_at, created_at: r.created_at
  };
}

function mapDraft(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: r.id, sessionId: r.session_id, session_id: r.session_id,
    draftKind: r.draft_kind, draft_kind: r.draft_kind, kind: r.draft_kind,
    body: r.body,
    evidenceIds: parseJsonSafe(String(r.evidence_ids_json || '[]'), []),
    evidenceIdsJson: r.evidence_ids_json,
    state: r.state,
    createdAt: r.created_at, updatedAt: r.updated_at,
    revision: r.revision
  };
}

export function bridgeGetDataRevision(ctx: ServiceContext): number {
  return ctx.dbm.getDataRevision();
}

export async function bridgeToolQuery(ctx: ServiceContext, input: {
  canonicalTool: string; resolvedArgs: Record<string, unknown>;
  injected: { workspaceId: string; allowedClassIds?: string[]; allowCrossClass: boolean; dataRevision: number; maxRows: number };
}): Promise<unknown> {
  if (input.injected.workspaceId !== ctx.dbm.workspaceId) throw new AppError('NOT_AUTHORIZED', '工具查询工作区不匹配');
  const retrieval = await import('./ai-retrieval');
  if (retrieval.isModelRetrievalTool(input.canonicalTool)) {
    return retrieval.executeModelRetrievalQuery(ctx, input.canonicalTool, input.resolvedArgs, input.injected);
  }
  if (retrieval.isLocalRetrievalTool(input.canonicalTool)) {
    return retrieval.executeLocalRetrievalQuery(ctx, input.canonicalTool, input.resolvedArgs, input.injected);
  }
  const mod = await import('./tool-queries');
  return mod.executeDomainToolQuery(ctx, input.canonicalTool, input.resolvedArgs, input.injected);
}

export function bridgeEntityDirectory(ctx: ServiceContext, input: {
  query: { workspaceId: string; kinds: Array<'student' | 'exam' | 'class' | 'subject'>; text?: string; limit?: number };
}): Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }> {
  const q = input.query;
  if (q.workspaceId !== ctx.dbm.workspaceId) throw new AppError('NOT_AUTHORIZED', '实体目录查询超出当前工作区');
  const limit = Math.max(1, Math.min(q.limit ?? 50, 5000));
  const needle = (q.text || '').replace(/\s+/g, '').trim();
  const kinds = new Set(q.kinds || []);
  const out: Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }> = [];
  const db = ctx.dbm.db;
  const matches = (label: string, alt?: string) => {
    const l = label.replace(/\s+/g, '');
    if (!needle) return true;
    if (l && l.length >= 1 && needle.includes(l)) return true;
    if (l && needle.length <= 30 && l.includes(needle)) return true;
    if (alt) {
      const a = alt.replace(/\s+/g, '');
      if (a && ((a.length >= 2 && needle.includes(a)) || (needle.length <= 30 && a.includes(needle)))) return true;
    }
    return false;
  };

  if (kinds.has('student') && out.length < limit) {
    const rows = db.prepare(`
      SELECT s.id, s.display_name,
        (SELECT group_concat(c.name, '、') FROM class_membership cm JOIN class c ON c.id=cm.class_id WHERE cm.student_id=s.id AND cm.status='ACTIVE') class_names,
        (SELECT value_text FROM student_identifier si WHERE si.student_id=s.id AND si.verified=1 ORDER BY si.revision DESC LIMIT 1) verified_no
      FROM student s WHERE s.status='ACTIVE' ORDER BY s.display_name, s.id LIMIT 5000
    `).all() as Array<{ id: string; display_name: string; class_names: string | null; verified_no: string | null }>;
    for (const r of rows) {
      if (out.length >= limit) break;
      if (!matches(r.display_name)) continue;
      const hintParts: string[] = [];
      if (r.class_names) hintParts.push(`班级：${r.class_names}`);
      if (r.verified_no) hintParts.push(`已验证编号尾号：${r.verified_no.slice(-3)}`);
      out.push({
        kind: 'student', id: r.id, label: r.display_name,
        extra: { classNames: r.class_names ? r.class_names.split('、') : [], hint: hintParts.join('，') || '同校学生', localDistinguishLabel: `${r.display_name}${hintParts.length ? '（' + hintParts.join('，') + '）' : ''}` }
      });
    }
  }
  if (kinds.has('exam') && out.length < limit) {
    const subRows = db.prepare("SELECT exam_id, subject_code FROM exam_subject WHERE status='ACTIVE'").all() as Array<{ exam_id: string; subject_code: string }>;
    const subsByExam = new Map<string, string[]>();
    for (const sr of subRows) {
      const arr = subsByExam.get(String(sr.exam_id)) || [];
      if (!arr.includes(String(sr.subject_code))) arr.push(String(sr.subject_code));
      subsByExam.set(String(sr.exam_id), arr);
    }
    const rows = db.prepare(`SELECT id, name, exam_date, exam_type, status FROM exam WHERE status <> 'ARCHIVED' ORDER BY exam_date DESC, id LIMIT 2000`).all() as Array<{ id: string; name: string; exam_date: string; exam_type: string; status: string }>;
    for (const r of rows) {
      if (out.length >= limit) break;
      if (!matches(r.name)) continue;
      out.push({ kind: 'exam', id: r.id, label: r.name, extra: { examDate: r.exam_date, examType: r.exam_type, status: r.status, subjectCodes: subsByExam.get(String(r.id)) || [], localDistinguishLabel: `${r.name}（${r.exam_date}）` } });
    }
  }
  if (kinds.has('class') && out.length < limit) {
    const rows = db.prepare(`SELECT id, name, class_code, grade, academic_year, selection_group FROM class WHERE status='ACTIVE' ORDER BY name, id LIMIT 500`).all() as Array<{ id: string; name: string; class_code: string; grade: string; academic_year: string; selection_group: string | null }>;
    for (const r of rows) {
      if (out.length >= limit) break;
      if (!matches(r.name, r.class_code)) continue;
      out.push({ kind: 'class', id: r.id, label: r.name, extra: { grade: r.grade, academicYear: r.academic_year, selectionGroup: r.selection_group } });
    }
  }
  if (kinds.has('subject') && out.length < limit) {
    const rows = db.prepare(`SELECT code, display_name, group_name FROM subject WHERE is_active=1 ORDER BY code`).all() as Array<{ code: string; display_name: string; group_name: string }>;
    for (const r of rows) {
      if (out.length >= limit) break;
      if (!matches(r.display_name, r.code)) continue;
      out.push({ kind: 'subject', id: r.code, label: r.display_name, extra: { code: r.code, group: r.group_name } });
    }
  }
  return out;
}

export function bridgePersistEvidence(ctx: ServiceContext, input: { record: Record<string, unknown> }): void {
  const r = input.record;
  ctx.dbm.db.prepare(`INSERT OR REPLACE INTO ai_evidence(id, run_id, session_id, data_revision, metric_version, tool_name, scope_json, query_result_json, source_ref_ids_json, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    String(r.id), String(r.runId), String(r.sessionId), Number(r.dataRevision), String(r.metricVersion),
    String(r.toolName), String(r.scopeJson), String(r.queryResultJson), String(r.sourceRefIdsJson), String(r.createdAt || nowIso())
  );
}

export function bridgeGetEvidenceRecord(ctx: ServiceContext, input: { id: string }): Record<string, unknown> | null {
  const r = ctx.dbm.db.prepare('SELECT * FROM ai_evidence WHERE id=?').get(input.id) as Record<string, unknown> | undefined;
  if (!r) return null;
  const idsRaw = parseJsonSafe(String(r.source_ref_ids_json || '[]'), []);
  const ids = Array.isArray(idsRaw) ? idsRaw.filter((x): x is string => typeof x === 'string' && Boolean(x)).slice(0, 20) : [];
  let sourceDetails: Array<Record<string, unknown>> = [];
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const rows = ctx.dbm.db.prepare(
      `SELECT sr.id, sr.sheet_name, sr.cell_range, sr.row_number, sr.column_label, sr.source_kind, sr.description, im.display_name AS file_display_name
       FROM source_ref sr LEFT JOIN import_file im ON im.id=sr.import_file_id WHERE sr.id IN (${placeholders})`
    ).all(...ids) as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((x) => [String(x.id), x]));
    sourceDetails = ids.filter((id) => byId.has(id)).map((id) => {
      const x = byId.get(id)!;
      return {
        id,
        fileDisplayName: x.file_display_name ?? null,
        sheetName: x.sheet_name ?? null,
        cellRange: x.cell_range ?? null,
        rowNumber: x.row_number ?? null,
        columnLabel: x.column_label ?? null,
        sourceKind: x.source_kind ?? null,
        description: x.description ?? null
      };
    });
  }
  return { ...mapEvidence(r), sourceDetails };
}

export function bridgeListEvidenceByRun(ctx: ServiceContext, input: { runId: string }): Array<Record<string, unknown>> {
  const rows = ctx.dbm.db.prepare('SELECT * FROM ai_evidence WHERE run_id=? ORDER BY created_at ASC, rowid ASC').all(input.runId) as Array<Record<string, unknown>>;
  return rows.map(mapEvidence);
}

export function bridgeUpsertSession(ctx: ServiceContext, input: { record: { id: string; title: string; contextJson: string; scopeMode: string; updatedAt: string } }): void {
  const r = input.record;
  const ts = r.updatedAt || nowIso();
  const existing = ctx.dbm.db.prepare('SELECT id FROM ai_session WHERE id=?').get(r.id);
  if (existing) {
    ctx.dbm.db.prepare('UPDATE ai_session SET title=?, context_json=?, scope_mode=?, updated_at=?, revision=revision+1 WHERE id=?')
      .run(String(r.title || '学情会话').slice(0, 120), String(r.contextJson || '{}'), String(r.scopeMode || 'FOLLOW_PAGE'), ts, r.id);
  } else {
    ctx.dbm.db.prepare(`INSERT INTO ai_session(id, title, created_at, updated_at, context_json, scope_mode, retention_policy, revision)
      VALUES(?,?,?,?,?,?,'LOCAL_ONLY',1)`).run(r.id, String(r.title || '学情会话').slice(0, 120), ts, ts, String(r.contextJson || '{}'), String(r.scopeMode || 'FOLLOW_PAGE'));
  }
}

export function bridgeGetSession(ctx: ServiceContext, input: { id: string }): Record<string, unknown> | null {
  const r = ctx.dbm.db.prepare('SELECT * FROM ai_session WHERE id=?').get(input.id) as Record<string, unknown> | undefined;
  return r ? mapSession(r) : null;
}

export function bridgeAppendMessage(ctx: ServiceContext, input: { record: Record<string, unknown> }): void {
  const r = input.record;
  const ts = String(r.createdAt || nowIso());
  ctx.dbm.db.prepare(`INSERT OR IGNORE INTO ai_message(id, session_id, role, sanitized_content, local_content_nullable, request_id, context_snapshot_json, data_revision, status, evidence_ids_json, created_at, revision)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`).run(
    String(r.id || newId()), String(r.sessionId), String(r.role), String(r.sanitizedContent || ''), r.localContent === null || r.localContent === undefined ? null : String(r.localContent),
    String(r.requestId || r.id), String(r.contextSnapshotJson || '{}'), r.dataRevision === null || r.dataRevision === undefined ? null : Number(r.dataRevision),
    String(r.status || 'COMPLETE'), String(r.evidenceIdsJson || '[]'), ts
  );
}

export function bridgeListMessages(ctx: ServiceContext, input: { sessionId: string; page?: number; pageSize?: number }): { items: Array<Record<string, unknown>>; total: number } {
  const page = Math.max(1, input.page || 1);
  const pageSize = Math.max(1, Math.min(input.pageSize || 50, 200));
  const db = ctx.dbm.db;
  const total = (db.prepare('SELECT COUNT(*) c FROM ai_message WHERE session_id=?').get(input.sessionId) as { c: number }).c;
  const rows = db.prepare('SELECT * FROM ai_message WHERE session_id=? ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?').all(input.sessionId, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
  return { items: rows.map(mapMessage), total };
}

export function bridgeListSessions(ctx: ServiceContext, input?: { search?: string; limit?: number }): Array<Record<string, unknown>> {
  const limit = Math.max(1, Math.min(input?.limit || 100, 200));
  const rows = ctx.dbm.db.prepare('SELECT * FROM ai_session ORDER BY updated_at DESC, created_at DESC LIMIT ?').all(limit * 3) as Array<Record<string, unknown>>;
  const search = (input?.search || '').trim();
  const filtered = search ? rows.filter((r) => String(r.title || '').includes(search)) : rows;
  return filtered.slice(0, limit).map((r) => ({
    ...mapSession(r),
    messageCount: (ctx.dbm.db.prepare('SELECT COUNT(*) c FROM ai_message WHERE session_id=?').get(r.id) as { c: number }).c
  }));
}

export function bridgeRenameSession(ctx: ServiceContext, input: { sessionId: string; title: string }): void {
  const title = input.title.trim().slice(0, 80);
  if (!title) throw new AppError('INVALID_ARGUMENT', '会话名称不能为空');
  ctx.dbm.db.prepare('UPDATE ai_session SET title=?, updated_at=?, revision=revision+1 WHERE id=?').run(title, nowIso(), input.sessionId);
}

export function bridgeDeleteSessionData(ctx: ServiceContext, input: { sessionIds: string[] }): { deletedSessions: number; deletedMessages: number; deletedEvidence: number } {
  const ids = [...new Set(input.sessionIds || [])].filter(Boolean).slice(0, 1000);
  if (!ids.length) return { deletedSessions: 0, deletedMessages: 0, deletedEvidence: 0 };
  const ph = ids.map(() => '?').join(',');
  const run = ctx.dbm.db.transaction(() => {
    const sessions = (ctx.dbm.db.prepare(`SELECT COUNT(*) c FROM ai_session WHERE id IN (${ph})`).get(...ids) as { c: number }).c;
    const messages = (ctx.dbm.db.prepare(`SELECT COUNT(*) c FROM ai_message WHERE session_id IN (${ph})`).get(...ids) as { c: number }).c;
    const evidence = (ctx.dbm.db.prepare(`SELECT COUNT(*) c FROM ai_evidence WHERE session_id IN (${ph})`).get(...ids) as { c: number }).c;
    ctx.dbm.db.prepare(`DELETE FROM ai_draft WHERE session_id IN (${ph})`).run(...ids);
    ctx.dbm.db.prepare(`DELETE FROM ai_message WHERE session_id IN (${ph})`).run(...ids);
    ctx.dbm.db.prepare(`DELETE FROM ai_evidence WHERE session_id IN (${ph})`).run(...ids);
    ctx.dbm.db.prepare(`DELETE FROM ai_session WHERE id IN (${ph})`).run(...ids);
    return { deletedSessions: sessions, deletedMessages: messages, deletedEvidence: evidence };
  });
  return run();
}

export function bridgeSaveDraft(ctx: ServiceContext, input: { record: { id: string; sessionId: string | null; draftKind: 'REPORT' | 'FOLLOWUP'; body: string; evidenceIdsJson: string; state: string } }): void {
  const r = input.record;
  const ts = nowIso();
  ctx.dbm.db.prepare(`INSERT INTO ai_draft(id, session_id, draft_kind, body, evidence_ids_json, state, created_at, updated_at, revision)
    VALUES(?,?,?,?,?,?,?,?,1)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body, state=excluded.state, updated_at=excluded.updated_at, revision=ai_draft.revision+1`)
    .run(r.id || newId(), r.sessionId, r.draftKind, String(r.body).slice(0, 50000), r.evidenceIdsJson || '[]', r.state || 'DRAFT', ts, ts);
}

export function bridgeUpdateDraft(ctx: ServiceContext, input: { id: string; patch: { body?: string; state?: 'DRAFT' | 'CONFIRMED' | 'ARCHIVED' } }): void {
  const cur = ctx.dbm.db.prepare('SELECT body, state FROM ai_draft WHERE id=?').get(input.id) as { body: string; state: string } | undefined;
  if (!cur) throw new AppError('NOT_FOUND', '草稿不存在或已清理');
  ctx.dbm.db.prepare('UPDATE ai_draft SET body=?, state=?, updated_at=?, revision=revision+1 WHERE id=?')
    .run(input.patch.body !== undefined ? input.patch.body.slice(0, 50000) : cur.body, input.patch.state ?? cur.state, nowIso(), input.id);
}

export function bridgeListDrafts(ctx: ServiceContext, input?: { sessionId?: string; state?: string }): Array<Record<string, unknown>> {
  let sql = 'SELECT * FROM ai_draft WHERE 1=1';
  const params: unknown[] = [];
  if (input?.sessionId) { sql += ' AND session_id=?'; params.push(input.sessionId); }
  if (input?.state) { sql += ' AND state=?'; params.push(input.state); }
  sql += ' ORDER BY created_at DESC LIMIT 200';
  return (ctx.dbm.db.prepare(sql).all(...params) as Array<Record<string, unknown>>).map(mapDraft);
}
