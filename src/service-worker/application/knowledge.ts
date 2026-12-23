import crypto from 'node:crypto';
import { AppError, METRIC_VERSION, newId, nowIso, type WriteGuard } from '../../shared/contracts/common';
import type { AnalysisScope } from '../../shared/contracts/analysis';
import type { QuestionTagDto, TagDto } from '../../shared/contracts/domain';
import { knowledgeOverlapSummary } from '../../shared/metrics/advanced';
import type { ServiceContext } from './context';
import { notifyMutation } from './context';
import type { TxContext } from '../database/connection';
import { loadQuestionTags } from './questions';

type Row = Record<string, any>;
type TagNamespace = 'QUESTION_TYPE' | 'KNOWLEDGE' | 'SKILL';
const NAMESPACES: TagNamespace[] = ['QUESTION_TYPE', 'KNOWLEDGE', 'SKILL'];

function qall(ctx: ServiceContext, sql: string, ...params: unknown[]): Row[] {
  return ctx.dbm.db.prepare(sql).all(...params) as Row[];
}
function qget(ctx: ServiceContext, sql: string, ...params: unknown[]): Row | undefined {
  return ctx.dbm.db.prepare(sql).get(...params) as Row | undefined;
}
function inClause(ids: unknown[]): string {
  return ids.map(() => '?').join(',');
}
function cached<T>(ctx: ServiceContext, namespace: string, params: unknown, compute: () => T): T {
  const rev = ctx.dbm.getDataRevision();
  const hit = ctx.cache.get<T>(namespace, params, rev);
  if (hit !== undefined) return hit;
  const value = compute();
  ctx.cache.set(namespace, params, rev, value);
  return value;
}

function rowToTag(r: Row): TagDto {
  return {
    id: r.id, subjectCode: r.subject_code, namespace: r.namespace, code: r.code, label: r.label,
    parentId: r.parent_id ?? null, taxonomyVersion: r.taxonomy_version, active: r.active === 1
  };
}

export function getTagCatalog(ctx: ServiceContext, input?: {
  subjectCode?: string; namespace?: TagNamespace; taxonomyVersion?: string; includeInactive?: boolean;
}): { items: TagDto[]; versions: string[]; tree: Array<TagDto & { children: unknown[] }>; suggestedDefaults: Row[]; dataRevision: number; metricVersion: string } {
  const paramsInput = input || {};
  if (paramsInput.namespace && !NAMESPACES.includes(paramsInput.namespace)) throw new AppError('INVALID_ARGUMENT', 'tag namespace 不合法');
  return cached(ctx, 'knowledge.getTagCatalog', paramsInput, () => {
    const where: string[] = ['1=1'];
    const params: unknown[] = [];
    if (paramsInput.subjectCode) { where.push('subject_code=?'); params.push(paramsInput.subjectCode); }
    if (paramsInput.namespace) { where.push('namespace=?'); params.push(paramsInput.namespace); }
    if (paramsInput.taxonomyVersion) { where.push('taxonomy_version=?'); params.push(paramsInput.taxonomyVersion); }
    if (!paramsInput.includeInactive) where.push('active=1');
    const rows = qall(ctx, `SELECT * FROM tag WHERE ${where.join(' AND ')} ORDER BY taxonomy_version ASC, code ASC, id ASC`, ...params);
    const items = rows.map(rowToTag);

    const vWhere: string[] = ['1=1'];
    const vParams: unknown[] = [];
    if (paramsInput.subjectCode) { vWhere.push('subject_code=?'); vParams.push(paramsInput.subjectCode); }
    if (paramsInput.namespace) { vWhere.push('namespace=?'); vParams.push(paramsInput.namespace); }
    const versions = (qall(ctx, `SELECT DISTINCT taxonomy_version FROM tag WHERE ${vWhere.join(' AND ')}`, ...vParams).map((r) => String(r.taxonomy_version)) as string[])
      .sort((a, b) => (Number(a) - Number(b)) || a.localeCompare(b));

    const nodes = new Map<string, TagDto & { children: unknown[] }>();
    for (const item of items) nodes.set(item.id, { ...item, children: [] });
    const tree: Array<TagDto & { children: unknown[] }> = [];
    for (const node of nodes.values()) {
      if (node.parentId && nodes.has(node.parentId)) (nodes.get(node.parentId)!.children as unknown[]).push(node);
      else tree.push(node);
    }
    const sortTree = (list: unknown[]) => {
      list.sort((a, b) => String((a as Row).code).localeCompare(String((b as Row).code)) || String((a as Row).id).localeCompare(String((b as Row).id)));
      for (const n of list as Array<{ children: unknown[] }>) sortTree(n.children);
    };
    sortTree(tree);
    const suggestedDefaults = !paramsInput.namespace || paramsInput.namespace === 'QUESTION_TYPE'
      ? [
          { namespace: 'QUESTION_TYPE', code: 'objective', label: '客观题', taxonomyVersion: paramsInput.taxonomyVersion || '1', suggestedOnly: true },
          { namespace: 'QUESTION_TYPE', code: 'subjective', label: '主观题', taxonomyVersion: paramsInput.taxonomyVersion || '1', suggestedOnly: true }
        ]
      : [];
    return { items, versions, tree, suggestedDefaults, dataRevision: ctx.dbm.getDataRevision(), metricVersion: METRIC_VERSION };
  });
}

function assertParentChain(ctx: ServiceContext, parentId: string | null | undefined, selfId: string, subjectCode: string, namespace: TagNamespace, version: string): void {
  if (!parentId) return;
  const visited = new Set<string>();
  let cursor: string | null = parentId;
  let depth = 0;
  while (cursor) {
    if (cursor === selfId) throw new AppError('INVALID_ARGUMENT', '标签父级调整会形成循环引用');
    if (visited.has(cursor)) throw new AppError('INVALID_ARGUMENT', '标签现有父链已存在循环，拒绝写入');
    visited.add(cursor);
    if (++depth > 100) throw new AppError('INVALID_ARGUMENT', '标签层级超过最大允许深度 100');
    const parent = qget(ctx, 'SELECT * FROM tag WHERE id=?', cursor);
    if (!parent) throw new AppError('INVALID_ARGUMENT', `父标签不存在：${cursor}`);
    if (parent.subject_code !== subjectCode || parent.namespace !== namespace || parent.taxonomy_version !== version) {
      throw new AppError('INVALID_ARGUMENT', '父标签必须与当前标签属于同一学科、namespace 和 taxonomy_version');
    }
    cursor = parent.parent_id || null;
  }
}

function recordTagInsert(tx: TxContext, row: Row): void {
  tx.insertRow('tag', row);
  tx.record({ entityType: 'tag', entityId: row.id, operation: 'INSERT', before: null, after: row });
}

function recordTagUpdate(tx: TxContext, before: Row, patch: Row): void {
  tx.updateRow('tag', before.id, patch);
  const after = tx.db.prepare('SELECT * FROM tag WHERE id=?').get(before.id);
  tx.record({ entityType: 'tag', entityId: before.id, operation: 'UPDATE', before, after, beforeRevision: before.revision });
}

export function upsertTag(ctx: ServiceContext, input: {
  data: { id?: string; subjectCode: string; namespace: TagNamespace; code: string; label: string; parentId?: string | null; taxonomyVersion?: string };
  guard: WriteGuard;
}): { item: TagDto; dataRevision: number } {
  const data = input?.data;
  if (!data || !data.subjectCode || !NAMESPACES.includes(data.namespace) || !String(data.code || '').trim() || !String(data.label || '').trim()) {
    throw new AppError('INVALID_ARGUMENT', '标签学科、namespace、code、label 均必填且合法');
  }
  if (!qget(ctx, 'SELECT code FROM subject WHERE code=?', data.subjectCode)) throw new AppError('INVALID_ARGUMENT', `学科不存在：${data.subjectCode}`);
  const version = String(data.taxonomyVersion || '1').trim();
  if (!version) throw new AppError('INVALID_ARGUMENT', 'taxonomyVersion 不能为空');
  const code = data.code.trim();
  const label = data.label.trim();
  if (!input.guard || !Number.isInteger(input.guard.expectedRevision)) throw new AppError('INVALID_ARGUMENT', 'guard.expectedRevision 必填');

  const existing = data.id ? qget(ctx, 'SELECT * FROM tag WHERE id=?', data.id) : undefined;
  if (existing && existing.code !== code) throw new AppError('INVALID_ARGUMENT', '已存在标签的 code 不可修改，保持稳定 code');
  if (existing && (existing.subject_code !== data.subjectCode || existing.namespace !== data.namespace || existing.taxonomy_version !== version)) {
    throw new AppError('INVALID_ARGUMENT', '已有标签的学科、namespace、taxonomy_version 不可静默变更，请新建版本标签');
  }
  const conflict = qget(ctx, 'SELECT * FROM tag WHERE subject_code=? AND namespace=? AND code=? AND taxonomy_version=?', data.subjectCode, data.namespace, code, version);
  if (conflict && conflict.id !== (data.id || '')) throw new AppError('CONFLICT', `同版本下标签 code 已存在：${code}`);
  const id = existing?.id || data.id || newId();
  const parentId = data.parentId === undefined ? (existing?.parent_id ?? null) : data.parentId;
  assertParentChain(ctx, parentId, id, data.subjectCode, data.namespace, version);

  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || (existing ? '更新标签' : '创建标签'), (tx) => {
    const ts = nowIso();
    const current = tx.db.prepare('SELECT * FROM tag WHERE id=?').get(id) as Row | undefined;
    if (current) {
      const patch: Row = { label, parent_id: parentId ?? null, updated_at: ts, revision: tx.nextRevision };
      if (current.label !== label || (current.parent_id || null) !== (parentId || null)) recordTagUpdate(tx, current, patch);
    } else {
      const dup = tx.db.prepare('SELECT id FROM tag WHERE subject_code=? AND namespace=? AND code=? AND taxonomy_version=?').get(data.subjectCode, data.namespace, code, version);
      if (dup) throw new AppError('CONFLICT', `同版本下标签 code 已存在：${code}`);
      recordTagInsert(tx, {
        id, subject_code: data.subjectCode, namespace: data.namespace, code, label, parent_id: parentId ?? null,
        taxonomy_version: version, active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, existing ? '标签已更新' : '标签已创建');
  const fresh = qget(ctx, 'SELECT * FROM tag WHERE id=?', id);
  if (!fresh) throw new AppError('IO_ERROR', '标签写入后读取失败');
  return { item: rowToTag(fresh), dataRevision: res.dataRevision };
}

export function archiveTag(ctx: ServiceContext, input: { tagId: string; guard: WriteGuard & { reason: string } }): { item: TagDto; dataRevision: number } {
  if (!input?.tagId) throw new AppError('INVALID_ARGUMENT', 'tagId 必填');
  const tag = qget(ctx, 'SELECT * FROM tag WHERE id=?', input.tagId);
  if (!tag) throw new AppError('NOT_FOUND', '标签不存在');
  if (!input.guard?.reason?.trim()) throw new AppError('INVALID_ARGUMENT', '归档标签必须填写原因');
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason, (tx) => {
    const current = tx.db.prepare('SELECT * FROM tag WHERE id=?').get(input.tagId) as Row;
    if (current.active === 0) return true;
    tx.updateRow('tag', current.id, { active: 0, updated_at: nowIso(), revision: tx.nextRevision });
    const after = tx.db.prepare('SELECT * FROM tag WHERE id=?').get(current.id);
    tx.record({ entityType: 'tag', entityId: current.id, operation: 'ARCHIVE', before: current, after, beforeRevision: current.revision });
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '标签已归档（历史映射保留）');
  return { item: rowToTag(qget(ctx, 'SELECT * FROM tag WHERE id=?', input.tagId)!), dataRevision: res.dataRevision };
}

function mapTagRowsById(rows: Row[]): Map<string, Row> {
  return new Map(rows.map((r) => [r.tag_id, r]));
}

function txRetireOtherPrimaryTypes(tx: TxContext, questionId: string, keepTagIds: Set<string>, reason: string): void {
  const ts = nowIso();
  const others = tx.db.prepare(`
    SELECT qt.* FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
    WHERE qt.question_id=? AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
      AND t.namespace='QUESTION_TYPE'`).all(questionId) as Row[];
  for (const old of others) {
    if (keepTagIds.has(old.tag_id)) continue;
    tx.updateRow('question_tag', old.id, { status: 'REJECTED', active: 1, note: reason, updated_at: ts, revision: tx.nextRevision });
    const after = tx.db.prepare('SELECT * FROM question_tag WHERE id=?').get(old.id);
    tx.record({ entityType: 'question_tag', entityId: old.id, operation: 'UPDATE', before: old, after, beforeRevision: old.revision });
  }
}

function recordQuestionTagUpsert(
  tx: TxContext,
  existing: Row | undefined, desired: { questionId: string; tagId: string; role: 'PRIMARY' | 'SECONDARY'; status: 'PROPOSED' | 'CONFIRMED' | 'REJECTED'; origin: 'MANUAL' | 'TEMPLATE' | 'AI'; note?: string | null }
): void {
  const ts = nowIso();
  if (existing) {
    const patch = {
      role: desired.role, status: desired.status, origin: desired.origin, active: 1,
      note: desired.note === undefined ? existing.note : desired.note, updated_at: ts, revision: tx.nextRevision
    };
    if (existing.role === patch.role && existing.status === patch.status && existing.origin === patch.origin && existing.active === 1 && (existing.note || null) === (patch.note || null)) return;
    tx.updateRow('question_tag', existing.id, patch);
    const after = tx.db.prepare('SELECT * FROM question_tag WHERE id=?').get(existing.id);
    tx.record({ entityType: 'question_tag', entityId: existing.id, operation: 'UPDATE', before: existing, after, beforeRevision: existing.revision });
  } else {
    const row = {
      id: newId(), question_id: desired.questionId, tag_id: desired.tagId, role: desired.role, weight: null,
      status: desired.status, origin: desired.origin, note: desired.note ?? null, source_ref_id: null, active: 1,
      created_at: ts, updated_at: ts, revision: tx.nextRevision
    };
    tx.insertRow('question_tag', row);
    tx.record({ entityType: 'question_tag', entityId: row.id, operation: 'INSERT', before: null, after: row });
  }
}

export function mapQuestionTags(ctx: ServiceContext, input: {
  questionId: string; tagIds: string[]; status?: 'PROPOSED' | 'CONFIRMED'; origin?: 'MANUAL' | 'TEMPLATE' | 'AI';
  role?: 'PRIMARY' | 'SECONDARY'; note?: string; guard: WriteGuard & { reason?: string };
}): { tags: QuestionTagDto[]; items: QuestionTagDto[]; dataRevision: number } {
  if (!input?.questionId || !Array.isArray(input.tagIds) || !input.tagIds.length) throw new AppError('INVALID_ARGUMENT', 'questionId 与非空 tagIds 必填');
  const q = qget(ctx, 'SELECT q.*, es.subject_code FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE q.id=?', input.questionId);
  if (!q) throw new AppError('NOT_FOUND', '题目不存在');
  const uniqueTagIds = [...new Set(input.tagIds)];
  const tagRows = qall(ctx, `SELECT * FROM tag WHERE id IN (${inClause(uniqueTagIds)})`, ...uniqueTagIds);
  const tagMap = new Map(tagRows.map((t) => [t.id, t]));
  for (const tid of uniqueTagIds) {
    const t = tagMap.get(tid);
    if (!t) throw new AppError('NOT_FOUND', `标签不存在（不会自动创建）：${tid}`);
    if (t.active !== 1) throw new AppError('INVALID_ARGUMENT', `标签已归档，不能映射：${tid}`);
    if (t.subject_code !== q.subject_code) throw new AppError('INVALID_ARGUMENT', `标签学科与题目学科不一致：${tid}`);
  }
  const origin = input.origin || 'MANUAL';
  if (!['MANUAL', 'TEMPLATE', 'AI'].includes(origin)) throw new AppError('INVALID_ARGUMENT', 'origin 不合法');
  const status = input.status || (origin === 'AI' ? 'PROPOSED' : 'CONFIRMED');
  if (!['PROPOSED', 'CONFIRMED'].includes(status)) throw new AppError('INVALID_ARGUMENT', 'mapQuestionTags 的 status 仅允许 PROPOSED 或 CONFIRMED；拒绝请用 confirmQuestionTag');
  if (origin === 'AI' && status === 'CONFIRMED') throw new AppError('INVALID_ARGUMENT', 'AI 建议须以 PROPOSED 保存，再由教师通过 confirmQuestionTag 确认');
  if (input.note !== undefined && input.note.length > 1000) throw new AppError('INVALID_ARGUMENT', '映射备注过长');

  const desired = uniqueTagIds.map((tid) => {
    const t = tagMap.get(tid)!;
    const role: 'PRIMARY' | 'SECONDARY' = input.role || (t.namespace === 'QUESTION_TYPE' && uniqueTagIds.length === 1 ? 'PRIMARY' : 'SECONDARY');
    return { questionId: input.questionId, tagId: tid, role, status, origin: origin as 'MANUAL' | 'TEMPLATE' | 'AI', note: input.note, namespace: t.namespace as string };
  });
  const confirmedPrimaryTypes = desired.filter((d) => d.namespace === 'QUESTION_TYPE' && d.role === 'PRIMARY' && d.status === 'CONFIRMED');
  if (confirmedPrimaryTypes.length > 1) throw new AppError('INVALID_ARGUMENT', '一题只能有一个确认主题型，不能同时确认多个 PRIMARY 题型标签');

  const reason = input.guard?.reason || input.note || '映射题目标签';
  const res = ctx.dbm.transact(input.guard?.expectedRevision ?? ctx.dbm.getDataRevision(), 'MANUAL', reason, (tx) => {
    const existingRows = tx.db.prepare('SELECT * FROM question_tag WHERE question_id=?').all(input.questionId) as Row[];
    const existingByTag = mapTagRowsById(existingRows);
    const keepPrimaryIds = new Set(confirmedPrimaryTypes.map((d) => d.tagId));
    // Only retire other confirmed PRIMARY question-type tags when this call explicitly sets a new confirmed PRIMARY type;
    // mapping a SECONDARY or PROPOSED tag must never wipe existing confirmed primary classification.
    if (confirmedPrimaryTypes.length > 0) {
      txRetireOtherPrimaryTypes(tx, input.questionId, keepPrimaryIds, `主题型变更：${reason}`);
    }
    // Non-primary updates/inserts first, then confirmed PRIMARY last so the unique-primary trigger always passes.
    const ordered = desired.slice().sort((a, b) => Number(a.role === 'PRIMARY' && a.status === 'CONFIRMED') - Number(b.role === 'PRIMARY' && b.status === 'CONFIRMED'));
    for (const d of ordered) {
      const existing = existingByTag.get(d.tagId);
      // AI suggestions / PROPOSED mappings must never downgrade or overwrite a teacher-confirmed mapping (service-level guard).
      if (existing && existing.status === 'CONFIRMED' && (d.status === 'PROPOSED' || d.origin === 'AI')) continue;
      recordQuestionTagUpsert(tx, existing, d);
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '题目标签映射已更新');
  const tags = loadQuestionTags(ctx, [input.questionId]).get(input.questionId) || [];
  return { tags, items: tags, dataRevision: res.dataRevision };
}

export function confirmQuestionTag(ctx: ServiceContext, input: {
  questionId: string; tagId: string; decision: 'CONFIRM' | 'REJECT'; guard: WriteGuard & { reason?: string };
}): { tag: QuestionTagDto; item: QuestionTagDto; tags: QuestionTagDto[]; dataRevision: number } {
  if (!input?.questionId || !input.tagId || !['CONFIRM', 'REJECT'].includes(input.decision)) throw new AppError('INVALID_ARGUMENT', '确认参数不合法');
  const mapping = qget(ctx, 'SELECT * FROM question_tag WHERE question_id=? AND tag_id=?', input.questionId, input.tagId);
  if (!mapping) throw new AppError('NOT_FOUND', '标签映射不存在，不能确认未知 tagId，也不会自动创建标签');
  const tagRow = qget(ctx, 'SELECT * FROM tag WHERE id=?', input.tagId);
  if (!tagRow) throw new AppError('NOT_FOUND', '标签不存在');
  if (input.decision === 'CONFIRM' && tagRow.active !== 1) throw new AppError('INVALID_ARGUMENT', '不能确认已归档的标签');

  const targetStatus = input.decision === 'CONFIRM' ? 'CONFIRMED' : 'REJECTED';
  const reason = input.guard?.reason || (input.decision === 'CONFIRM' ? '教师确认标签建议' : '教师拒绝标签建议');
  const res = ctx.dbm.transact(input.guard?.expectedRevision ?? ctx.dbm.getDataRevision(), 'MANUAL', reason, (tx) => {
    const current = tx.db.prepare('SELECT * FROM question_tag WHERE id=?').get(mapping.id) as Row;
    const isPrimaryType = tagRow.namespace === 'QUESTION_TYPE' && current.role === 'PRIMARY' && targetStatus === 'CONFIRMED';
    if (isPrimaryType) txRetireOtherPrimaryTypes(tx, input.questionId, new Set([input.tagId]), `确认主题型：${reason}`);
    const ts = nowIso();
    const note = input.guard?.reason ? (current.note ? `${current.note}；${input.guard.reason}` : input.guard.reason) : current.note;
    if (current.status !== targetStatus || current.active !== 1 || (note || null) !== (current.note || null) || (isPrimaryType && current.role !== 'PRIMARY')) {
      tx.updateRow('question_tag', current.id, { status: targetStatus, active: 1, note: note ?? null, updated_at: ts, revision: tx.nextRevision });
      const after = tx.db.prepare('SELECT * FROM question_tag WHERE id=?').get(current.id);
      tx.record({ entityType: 'question_tag', entityId: current.id, operation: 'UPDATE', before: current, after, beforeRevision: current.revision });
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '题目标签确认状态已更新');
  const tags = loadQuestionTags(ctx, [input.questionId]).get(input.questionId) || [];
  const item = tags.find((t) => t.tagId === input.tagId) || ({} as QuestionTagDto);
  return { tag: item, item, tags, dataRevision: res.dataRevision };
}

function knowledgeTargetParticipants(ctx: ServiceContext, examId: string, scope: AnalysisScope, input: { studentId?: string; classId?: string }): Row[] {
  if (input.studentId) {
    const p = qget(ctx, 'SELECT * FROM participant WHERE exam_id=? AND student_id=?', examId, input.studentId);
    return p ? [p] : [];
  }
  const classIds = input.classId ? [input.classId] : (scope.classIds || []);
  const w = ['exam_id=?'];
  const params: unknown[] = [examId];
  if (classIds.length) { w.push(`historical_class_id IN (${inClause(classIds)})`); params.push(...classIds); }
  if (scope.studentIds?.length) { w.push(`student_id IN (${inClause(scope.studentIds)})`); params.push(...scope.studentIds); }
  return qall(ctx, `SELECT * FROM participant WHERE ${w.join(' AND ')} AND participation_state NOT IN ('ABSENT','NOT_SELECTED') ORDER BY student_id ASC, id ASC`, ...params);
}

export interface KnowledgeTrendTagItem {
  tagId: string; tagCode: string; tagLabel: string; subjectCode: string; taxonomyVersion: string;
  examCount: number; questionCount: number; totalItemOccurrences: number;
  observedScoreU: number; observedMaxU: number; scoreRate: number | null; lossU: number; coverage: number | null;
  sampleInsufficient: boolean; statusLabel: string; sourceRefIds: string[];
  validQuestionCount: number; expectedMaxU: number | null;
}

export function getKnowledgeTrend(ctx: ServiceContext, input: {
  scope: AnalysisScope; tagIds: string[]; studentId?: string; classId?: string; minItems?: number; minExams?: number;
}): Row {
  if (!input?.scope || !Array.isArray(input.tagIds)) throw new AppError('INVALID_ARGUMENT', 'scope 与 tagIds 数组必填');
  const minItems = input.minItems ?? 5;
  const minExams = input.minExams ?? 2;
  if (!Number.isInteger(minItems) || minItems < 1 || !Number.isInteger(minExams) || minExams < 1) throw new AppError('INVALID_ARGUMENT', 'minItems/minExams 必须是正整数');

  return cached(ctx, 'knowledge.getKnowledgeTrend', { ...input, minItems, minExams }, () => {
    const scope = input.scope;
    const dataRevision = ctx.dbm.getDataRevision();
    const tagIds = [...new Set(input.tagIds)];
    let tags: Row[] = [];
    if (tagIds.length) {
      const rows = qall(ctx, `SELECT * FROM tag WHERE id IN (${inClause(tagIds)})`, ...tagIds);
      const map = new Map(rows.map((r) => [r.id, r]));
      for (const id of tagIds) {
        const t = map.get(id);
        if (!t) throw new AppError('NOT_FOUND', `知识点标签不存在：${id}`);
        if (t.namespace !== 'KNOWLEDGE') throw new AppError('INVALID_ARGUMENT', `标签 ${id} 不是 KNOWLEDGE namespace`);
      }
      tags = tagIds.map((id) => map.get(id)!);
    } else {
      // When caller omits tagIds, discover tags that actually have confirmed active mappings (never invent mappings).
      const w = ["t.namespace='KNOWLEDGE'", 't.active=1', "qt.status='CONFIRMED'", 'qt.active=1'];
      const params: unknown[] = [];
      if (scope.subjectCodes?.length) { w.push(`t.subject_code IN (${inClause(scope.subjectCodes)})`); params.push(...scope.subjectCodes); }
      tags = qall(ctx, `
        SELECT DISTINCT t.* FROM tag t JOIN question_tag qt ON qt.tag_id=t.id
        WHERE ${w.join(' AND ')} ORDER BY t.code ASC, t.id ASC`, ...params);
    }

    const subjectFilter = tags.length ? [...new Set(tags.map((t) => t.subject_code))] : (scope.subjectCodes || []);
    const eWhere: string[] = [];
    const eParams: unknown[] = [];
    if (scope.examIds?.length) { eWhere.push(`e.id IN (${inClause(scope.examIds)})`); eParams.push(...scope.examIds); }
    if (!scope.includeArchived) eWhere.push("e.status <> 'ARCHIVED'");
    if (scope.startDate) { eWhere.push('e.exam_date>=?'); eParams.push(scope.startDate); }
    if (scope.endDate) { eWhere.push('e.exam_date<=?'); eParams.push(scope.endDate); }
    const subjectExists = subjectFilter.length
      ? `EXISTS (SELECT 1 FROM exam_subject es WHERE es.exam_id=e.id AND es.subject_code IN (${inClause(subjectFilter)}))`
      : '1=1';
    const exams = qall(ctx, `SELECT e.* FROM exam e WHERE ${subjectExists} ${eWhere.length ? 'AND ' + eWhere.join(' AND ') : ''} ORDER BY e.exam_date ASC, e.id ASC`, ...subjectFilter, ...eParams);
    const examIds = exams.map((e) => e.id);

    const targetPByExam = new Map<string, Row[]>();
    const targetPSetByExam = new Map<string, Set<string>>();
    const allTargetPIds = new Set<string>();
    for (const exam of exams) {
      const ps = knowledgeTargetParticipants(ctx, exam.id, scope, input);
      targetPByExam.set(exam.id, ps);
      targetPSetByExam.set(exam.id, new Set(ps.map((p) => p.id)));
      for (const p of ps) allTargetPIds.add(p.id);
    }

    const perTagQuestions: Array<{ tag: Row; questions: Row[] }> = [];
    const unionQuestions = new Map<string, Row>();
    for (const tag of tags) {
      const questions = examIds.length ? qall(ctx, `
        SELECT DISTINCT q.*, es.exam_id, es.subject_code, qt.source_ref_id AS tag_source_ref_id
        FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
        JOIN question_tag qt ON qt.question_id=q.id
        WHERE qt.tag_id=? AND qt.status='CONFIRMED' AND qt.active=1
          AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1
          AND es.exam_id IN (${inClause(examIds)}) AND es.subject_code=?
        ORDER BY es.exam_id ASC, q.display_order ASC, q.id ASC`, tag.id, ...examIds, tag.subject_code) : [];
      perTagQuestions.push({ tag, questions });
      for (const q of questions) if (!unionQuestions.has(q.id)) unionQuestions.set(q.id, q);
    }

    // Load effective item facts once for all target (exam, student) participants, then attribute by exam/question exactly once.
    const unionQIds = [...unionQuestions.keys()];
    const allPIds = [...allTargetPIds];
    const allFacts = unionQIds.length && allPIds.length ? qall(ctx, `
      SELECT * FROM question_score
      WHERE active=1 AND status='VALID' AND quality<>'CONFLICT'
        AND question_id IN (${inClause(unionQIds)}) AND participant_id IN (${inClause(allPIds)})`, ...unionQIds, ...allPIds) : [];
    const factsByQuestion = new Map<string, Row[]>();
    for (const qid of unionQIds) factsByQuestion.set(qid, []);
    const participantExam = new Map<string, string>();
    for (const [examId, ps] of targetPByExam) for (const p of ps) participantExam.set(p.id, examId);
    for (const f of allFacts) {
      const q = unionQuestions.get(f.question_id);
      if (!q || q.exam_id !== participantExam.get(f.participant_id)) continue;
      if (!targetPSetByExam.get(q.exam_id)?.has(f.participant_id)) continue;
      if (q.max_u === null || Number(q.max_u) <= 0 || f.points_u === null) continue;
      factsByQuestion.get(q.id)?.push(f);
    }

    // Deduplicated loss by question ID: each target student's loss on that question is summed at most once regardless of tag count.
    const lossByQuestionU: Record<string, number> = {};
    for (const q of unionQuestions.values()) {
      lossByQuestionU[q.id] = (factsByQuestion.get(q.id) || []).reduce((s, f) => s + (Number(q.max_u) - Number(f.points_u)), 0);
    }

    const items: KnowledgeTrendTagItem[] = [];
    const byExam: Array<Row> = [];
    const seriesByTag: Record<string, Row[]> = {};
    const sourceSet = new Set<string>();
    const perTagForOverlap = perTagQuestions.map(({ tag, questions }) => ({ tagId: tag.id, questionIds: questions.map((q) => q.id) }));

    for (const { tag, questions } of perTagQuestions) {
      const expectedExamIds = new Set(questions.map((q) => q.exam_id));
      const expectedPairs = new Set(questions.map((q) => `${q.exam_id}|${q.id}`));
      const expectedQuestionIds = new Set(questions.map((q) => q.id));
      const examCount = expectedExamIds.size;
      const questionCount = expectedQuestionIds.size;
      const totalItemOccurrences = expectedPairs.size;
      const observedQuestions = new Set<string>();
      let observedScoreU = 0;
      let observedMaxU = 0;
      let expectedTotalMaxU = 0;
      let expectedMaxKnown = questions.length > 0;
      const srefs = new Set<string>();

      for (const q of questions) {
        const slots = input.studentId ? 1 : (targetPByExam.get(q.exam_id)?.length || 0);
        if (q.max_u === null || Number(q.max_u) <= 0) expectedMaxKnown = false;
        else expectedTotalMaxU += Number(q.max_u) * slots;
      }
      for (const q of questions) {
        const fs = factsByQuestion.get(q.id) || [];
        for (const f of fs) {
          observedScoreU += Number(f.points_u);
          observedMaxU += Number(q.max_u);
          observedQuestions.add(q.id);
          if (f.source_ref_id) srefs.add(f.source_ref_id);
        }
        if (q.source_ref_id) srefs.add(q.source_ref_id);
        if (q.tag_source_ref_id) srefs.add(q.tag_source_ref_id);
      }
      for (const sr of srefs) sourceSet.add(sr);
      const scoreRate = observedMaxU > 0 ? (observedScoreU / observedMaxU) * 100 : null;
      const lossU = observedMaxU - observedScoreU;
      const coverage = expectedMaxKnown && expectedTotalMaxU > 0 ? observedMaxU / expectedTotalMaxU : null;
      const sampleInsufficient = questionCount < minItems || examCount < minExams;
      const statusLabel = sampleInsufficient ? '待验证（样本不足）' : '得分表现（非掌握概率）';
      items.push({
        tagId: tag.id, tagCode: tag.code, tagLabel: tag.label, subjectCode: tag.subject_code, taxonomyVersion: tag.taxonomy_version,
        examCount, questionCount, totalItemOccurrences, observedScoreU, observedMaxU, scoreRate, lossU, coverage,
        sampleInsufficient, statusLabel, sourceRefIds: [...srefs].sort(), validQuestionCount: observedQuestions.size,
        expectedMaxU: expectedMaxKnown ? expectedTotalMaxU : null
      });

      const tagExamSeries: Row[] = [];
      for (const exam of exams.filter((e) => expectedExamIds.has(e.id))) {
        const qs = questions.filter((q) => q.exam_id === exam.id);
        let oScore = 0; let oMax = 0; let eMax = 0; let eKnown = qs.length > 0;
        const qSrc = new Set<string>();
        for (const q of qs) {
          const slots = input.studentId ? 1 : (targetPByExam.get(q.exam_id)?.length || 0);
          if (q.max_u === null || Number(q.max_u) <= 0) eKnown = false;
          else eMax += Number(q.max_u) * slots;
          for (const f of factsByQuestion.get(q.id) || []) {
            oScore += Number(f.points_u); oMax += Number(q.max_u);
            if (f.source_ref_id) qSrc.add(f.source_ref_id);
          }
        }
        const row = {
          examId: exam.id, examName: exam.name, examDate: exam.exam_date, tagId: tag.id, tagCode: tag.code,
          observedScoreU: oScore, observedMaxU: oMax, scoreRate: oMax > 0 ? (oScore / oMax) * 100 : null,
          lossU: oMax - oScore, coverage: eKnown && eMax > 0 ? oMax / eMax : null,
          questionCount: qs.length, sourceRefIds: [...qSrc]
        };
        tagExamSeries.push(row);
        byExam.push(row);
      }
      seriesByTag[tag.id] = tagExamSeries;
    }

    const overlapRaw = knowledgeOverlapSummary(perTagForOverlap, lossByQuestionU);
    const questionTagSets = new Map<string, string[]>();
    for (const entry of perTagForOverlap) {
      for (const qid of entry.questionIds) {
        if (!questionTagSets.has(qid)) questionTagSets.set(qid, []);
        questionTagSets.get(qid)!.push(entry.tagId);
      }
    }
    const overlapDetails = overlapRaw.overlappingQuestionIds.map((qid) => ({ questionId: qid, tagIds: questionTagSets.get(qid) || [] }));
    const overlap = {
      ...overlapRaw, overlappingQuestions: overlapDetails,
      overlapWarning: '知识点标签可重叠，不可跨标签累加失分', sumAcrossTagsIsMeaningful: false as const
    };

    let unmappedQuestionCount = 0;
    if (examIds.length) {
      const uWhere = [`es.exam_id IN (${inClause(examIds)})`, 'q.active=1', "q.node_kind='LEAF'", 'q.count_in_total=1'];
      const uParams: unknown[] = [...examIds];
      if (subjectFilter.length) { uWhere.push(`es.subject_code IN (${inClause(subjectFilter)})`); uParams.push(...subjectFilter); }
      unmappedQuestionCount = Number(qget(ctx, `
        SELECT COUNT(*) AS n FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
        WHERE ${uWhere.join(' AND ')} AND NOT EXISTS (
          SELECT 1 FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
          WHERE qt.question_id=q.id AND qt.status='CONFIRMED' AND qt.active=1 AND t.namespace='KNOWLEDGE'
        )`, ...uParams)?.n || 0);
    }

    const warnings: string[] = [];
    const hasConfirmedTags = items.some((it) => it.totalItemOccurrences > 0);
    if (!hasConfirmedTags) warnings.push('暂无已确认知识点标签，不出具诊断');
    if (items.some((it) => it.sampleInsufficient)) warnings.push('部分知识点题目数或考试次数不足，标为待验证（样本不足）；得分率不是掌握概率');
    warnings.push('知识点得分表现不等同于掌握概率；多标签题目失分不可跨标签直接累加');

    return {
      items, tagSummaries: items, seriesByTag, byExam, overlap,
      overlapWarning: overlap.overlapWarning, sumAcrossTagsIsMeaningful: false as const,
      totalLossU: overlap.totalLossU ?? 0, unmappedQuestionCount, hasConfirmedTags,
      minItems, minExams, warnings, sourceRefIds: [...sourceSet],
      unitNote: 'scoreRate 为0..100百分比；observedScoreU/observedMaxU/lossU 为 points_u；coverage 为0..1比例',
      dataRevision, metricVersion: METRIC_VERSION
    };
  });
}

export function saveQuestionText(ctx: ServiceContext, input: {
  questionId: string; excerpt?: string | null; answerExcerpt?: string | null; sourceAttachmentId?: string | null;
  locator?: string | null; status?: 'DRAFT' | 'CONFIRMED' | 'ARCHIVED'; guard: WriteGuard & { reason?: string };
}): { item: Row | null; dataRevision: number } {
  if (!input?.questionId) throw new AppError('INVALID_ARGUMENT', 'questionId 必填');
  const q = qget(ctx, `SELECT q.*, es.exam_id FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE q.id=?`, input.questionId);
  if (!q) throw new AppError('NOT_FOUND', '题目不存在');
  for (const [field, val] of [['excerpt', input.excerpt], ['answerExcerpt', input.answerExcerpt], ['locator', input.locator]] as Array<[string, string | null | undefined]>) {
    if (val !== undefined && val !== null && typeof val !== 'string') throw new AppError('INVALID_ARGUMENT', `${field} 必须是字符串或 null`);
    if (typeof val === 'string' && (field === 'locator' ? val.length > 2000 : val.length > 20000)) {
      throw new AppError('INVALID_ARGUMENT', `${field} 超过长度上限`);
    }
  }
  if (input.status && !['DRAFT', 'CONFIRMED', 'ARCHIVED'].includes(input.status)) throw new AppError('INVALID_ARGUMENT', '题干状态不合法');
  if (input.sourceAttachmentId) {
    const att = qget(ctx, 'SELECT id, exam_id FROM exam_attachment WHERE id=?', input.sourceAttachmentId);
    if (!att) throw new AppError('NOT_FOUND', '关联试卷附件不存在');
    if (att.exam_id !== q.exam_id) throw new AppError('INVALID_ARGUMENT', '附件所属考试与题目不一致');
  }

  const res = ctx.dbm.transact(input.guard?.expectedRevision ?? ctx.dbm.getDataRevision(), 'MANUAL', input.guard?.reason || '保存题干/答案片段', (tx) => {
    const ts = nowIso();
    const current = tx.db.prepare('SELECT * FROM question_text WHERE question_id=?').get(input.questionId) as Row | undefined;
    if (current) {
      const patch = {
        excerpt: input.excerpt !== undefined ? input.excerpt : current.excerpt,
        answer_excerpt: input.answerExcerpt !== undefined ? input.answerExcerpt : current.answer_excerpt,
        source_attachment_id: input.sourceAttachmentId !== undefined ? input.sourceAttachmentId : current.source_attachment_id,
        locator: input.locator !== undefined ? input.locator : current.locator,
        status: input.status || current.status, updated_at: ts, revision: tx.nextRevision
      };
      tx.updateRow('question_text', input.questionId, patch);
      const after = tx.db.prepare('SELECT * FROM question_text WHERE question_id=?').get(input.questionId);
      tx.record({ entityType: 'question_text', entityId: input.questionId, operation: 'UPDATE', before: current, after, beforeRevision: current.revision });
    } else {
      const row = {
        question_id: input.questionId, excerpt: input.excerpt ?? null, answer_excerpt: input.answerExcerpt ?? null,
        source_attachment_id: input.sourceAttachmentId ?? null, locator: input.locator ?? null,
        status: input.status || 'DRAFT', created_at: ts, updated_at: ts, revision: tx.nextRevision
      };
      tx.insertRow('question_text', row);
      tx.record({ entityType: 'question_text', entityId: input.questionId, operation: 'INSERT', before: null, after: row });
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '题干片段已保存');
  return { item: getQuestionText(ctx, { questionId: input.questionId }), dataRevision: res.dataRevision };
}

export function getQuestionText(ctx: ServiceContext, input: { questionId: string }): Row | null {
  if (!input?.questionId) throw new AppError('INVALID_ARGUMENT', 'questionId 必填');
  const r = qget(ctx, 'SELECT * FROM question_text WHERE question_id=?', input.questionId);
  if (!r) return null;
  return {
    questionId: r.question_id, excerpt: r.excerpt ?? null, answerExcerpt: r.answer_excerpt ?? null,
    sourceAttachmentId: r.source_attachment_id ?? null, locator: r.locator ?? null,
    status: r.status, revision: r.revision, createdAt: r.created_at, updatedAt: r.updated_at
  };
}

interface CurriculumInputNode { code: string; label: string; parentCode?: string | null; description?: string }
interface NormalizedCurriculumNode { code: string; label: string; parentCode: string | null; description?: string }
interface PreviewEntry {
  expiresAt: number; previewHash: string; baseRevision: number; subjectCode: string; namespace: 'KNOWLEDGE' | 'SKILL';
  curriculum: string; textbookVersion: string; version: string; sourceLabel: string;
  rawTree: CurriculumInputNode[]; tree: NormalizedCurriculumNode[]; valid: boolean; errors: string[];
}

const curriculumPreviewTokens = new Map<string, PreviewEntry>();
const PREVIEW_TTL_MS = 30 * 60 * 1000;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const obj = value as Row;
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function pruneExpiredPreviews(): void {
  const now = Date.now();
  for (const [token, entry] of curriculumPreviewTokens) if (entry.expiresAt <= now) curriculumPreviewTokens.delete(token);
}

function validateCurriculumTree(tree: NormalizedCurriculumNode[]): { errors: string[]; conflicts: Array<{ code: string; reason: string }> } {
  const errors: string[] = [];
  const conflicts: Array<{ code: string; reason: string }> = [];
  const codes = new Map<string, NormalizedCurriculumNode>();
  const addError = (code: string, reason: string) => { errors.push(reason); conflicts.push({ code, reason }); };
  for (const n of tree) {
    if (!n.code) { errors.push('存在空 code 节点'); continue; }
    if (codes.has(n.code)) addError(n.code, `节点 code 重复：${n.code}`);
    codes.set(n.code, n);
    if (!n.label.trim()) addError(n.code, `节点 label 为空：${n.code}`);
  }
  for (const n of tree) {
    if (!n.parentCode) continue;
    if (n.parentCode === n.code) addError(n.code, `节点自指为父：${n.code}`);
    else if (!codes.has(n.parentCode)) addError(n.code, `节点父 code 不存在：${n.code} -> ${n.parentCode}`);
  }
  // DFS three-color marking on parent edges: 0 unvisited, 1 visiting, 2 completed.
  const color = new Map<string, number>();
  const stack: string[] = [];
  const visit = (code: string): void => {
    const c = color.get(code) || 0;
    if (c === 2) return;
    if (c === 1) {
      const start = stack.indexOf(code);
      const cycle = [...stack.slice(Math.max(0, start)), code].join(' -> ');
      addError(code, `知识体系存在循环引用：${cycle}`);
      return;
    }
    color.set(code, 1);
    stack.push(code);
    const parent = codes.get(code)?.parentCode;
    if (parent && codes.has(parent)) visit(parent);
    stack.pop();
    color.set(code, 2);
  };
  for (const code of codes.keys()) visit(code);
  return { errors: [...new Set(errors)], conflicts };
}

export function previewCurriculumImport(ctx: ServiceContext, input: {
  subjectCode: string; namespace?: 'KNOWLEDGE' | 'SKILL'; curriculum?: string; textbookVersion?: string;
  version: string; sourceLabel: string; tree: CurriculumInputNode[];
}): Row {
  const namespace = input?.namespace || 'KNOWLEDGE';
  const errors: string[] = [];
  if (namespace !== 'KNOWLEDGE' && namespace !== 'SKILL') errors.push('namespace 仅支持 KNOWLEDGE 或 SKILL');
  const subjectCode = String(input?.subjectCode || '').trim();
  if (!subjectCode || !qget(ctx, 'SELECT code FROM subject WHERE code=?', subjectCode)) errors.push(`学科不存在：${subjectCode || '(空)'}`);
  const version = String(input?.version || '').trim();
  if (!version || version.length > 80) errors.push('version（将作为 taxonomy_version）必填且不超过80字符');
  const sourceLabel = String(input?.sourceLabel || '').trim();
  if (!sourceLabel) errors.push('sourceLabel（资料来源说明）必填，不声称自动获取版权材料');

  const rawTree = Array.isArray(input?.tree) ? input.tree : [];
  if (!rawTree.length) errors.push('课程知识树 tree 不能为空');
  if (rawTree.length > 10000) errors.push('单次导入节点数不能超过10000');
  const tree: NormalizedCurriculumNode[] = rawTree.slice(0, 10000).map((n) => ({
    code: String(n?.code ?? '').trim(), label: String(n?.label ?? '').trim(),
    parentCode: n?.parentCode === undefined || n?.parentCode === null || String(n.parentCode).trim() === '' ? null : String(n.parentCode).trim(),
    ...(n?.description !== undefined ? { description: String(n.description).slice(0, 2000) } : {})
  }));
  const validation = validateCurriculumTree(tree);
  const allErrors = [...new Set([...errors, ...validation.errors])];
  const conflicts = validation.conflicts;

  // Compare against latest existing tag taxonomy_version (or latest package version if no tags yet).
  let baseVersion: string | null = qget(ctx, `
    SELECT taxonomy_version FROM tag WHERE subject_code=? AND namespace=?
    GROUP BY taxonomy_version ORDER BY CAST(taxonomy_version AS INTEGER) DESC, taxonomy_version DESC LIMIT 1`, subjectCode, namespace)?.taxonomy_version ?? null;
  if (!baseVersion) baseVersion = qget(ctx, 'SELECT version FROM curriculum_package WHERE subject_code=? AND namespace=? AND active=1 ORDER BY created_at DESC LIMIT 1', subjectCode, namespace)?.version ?? null;

  const existingTags = baseVersion ? qall(ctx, 'SELECT * FROM tag WHERE subject_code=? AND namespace=? AND taxonomy_version=?', subjectCode, namespace, baseVersion) : [];
  const existingById = new Map(existingTags.map((t) => [t.id, t]));
  const existingByCode = new Map(existingTags.map((t) => [t.code, t]));
  const incomingCodes = new Set(tree.map((n) => n.code));
  const summaryNode = (n: NormalizedCurriculumNode) => ({ code: n.code, label: n.label, parentCode: n.parentCode });
  const added = tree.filter((n) => !existingByCode.has(n.code)).map(summaryNode);
  const removed = existingTags.filter((t) => !incomingCodes.has(t.code)).map((t) => {
    const p = t.parent_id ? existingById.get(t.parent_id) : undefined;
    return { code: t.code, label: t.label, parentCode: p?.code ?? null };
  });
  const unchanged: Array<{ code: string; label: string; parentCode: string | null }> = [];
  const changed: Row[] = [];
  for (const n of tree) {
    const ex = existingByCode.get(n.code);
    if (!ex) continue;
    const exParent = ex.parent_id ? existingById.get(ex.parent_id) : undefined;
    const exParentCode = exParent?.code ?? null;
    if (ex.label === n.label && exParentCode === n.parentCode) unchanged.push(summaryNode(n));
    else changed.push({ code: n.code, before: { label: ex.label, parentCode: exParentCode }, after: summaryNode(n), reason: '与基准版本相比名称或父级变化（将在新 taxonomy_version 独立建标签，不改旧版本）' });
  }

  const valid = allErrors.length === 0;
  const contentHash = crypto.createHash('sha256').update(canonicalJson({ subjectCode, namespace, version, tree })).digest('hex');
  pruneExpiredPreviews();
  const previewToken = newId();
  curriculumPreviewTokens.set(previewToken, {
    expiresAt: Date.now() + PREVIEW_TTL_MS, previewHash: contentHash, baseRevision: ctx.dbm.getDataRevision(),
    subjectCode, namespace, curriculum: String(input?.curriculum || ''), textbookVersion: String(input?.textbookVersion || ''),
    version, sourceLabel, rawTree, tree, valid, errors: allErrors
  });
  return {
    previewToken, valid, errors: allErrors, nodeCount: tree.length,
    diff: { baseVersion, added, removed, unchanged, changed, conflicts, addedCodes: added.map((x) => x.code), removedCodes: removed.map((x) => x.code), unchangedCodes: unchanged.map((x) => x.code) },
    tree, version, taxonomyVersion: version, namespace, subjectCode, contentHash, previewHash: contentHash
  };
}

export function commitCurriculumImport(ctx: ServiceContext, input: {
  previewToken: string; mode?: 'CREATE_TAGS_DRAFT' | 'REGISTER_PACKAGE_ONLY'; guard: WriteGuard & { reason: string };
}): { packageId: string; tagIds: string[]; createdCount: number; dataRevision: number; taxonomyVersion: string } {
  pruneExpiredPreviews();
  const entry = input?.previewToken ? curriculumPreviewTokens.get(input.previewToken) : undefined;
  if (!entry) throw new AppError('INVALID_ARGUMENT', 'previewToken 无效或已过期，请重新预览');
  const mode = input.mode || 'CREATE_TAGS_DRAFT';
  if (mode !== 'CREATE_TAGS_DRAFT' && mode !== 'REGISTER_PACKAGE_ONLY') throw new AppError('INVALID_ARGUMENT', '导入模式不合法');
  if (!entry.valid) throw new AppError('INVALID_ARGUMENT', `课程体系预览未通过：${entry.errors.join('；')}`);
  if (!input.guard || !Number.isInteger(input.guard.expectedRevision) || !input.guard.reason?.trim()) {
    throw new AppError('INVALID_ARGUMENT', '提交课程包必须提供 guard.expectedRevision 与非空 reason');
  }

  const res = ctx.dbm.transact(input.guard.expectedRevision, 'IMPORT', input.guard.reason, (tx) => {
    if (mode === 'CREATE_TAGS_DRAFT' && tx.currentRevision !== entry.baseRevision) {
      throw new AppError('STALE_REVISION', '预览后工作区 revision 已变化，请重新预览再创建新标签');
    }
    const ts = nowIso();
    const existingPkg = tx.db.prepare('SELECT * FROM curriculum_package WHERE subject_code=? AND namespace=? AND version=?').get(entry.subjectCode, entry.namespace, entry.version) as Row | undefined;
    let packageId: string;
    if (existingPkg) {
      if (existingPkg.preview_hash && existingPkg.preview_hash !== entry.previewHash) {
        throw new AppError('CONFLICT', '同学科/namespace/version 的课程包已存在且内容不同，请使用新版本号');
      }
      packageId = existingPkg.id;
    } else {
      packageId = newId();
      const row = {
        id: packageId, subject_code: entry.subjectCode, namespace: entry.namespace,
        curriculum: entry.curriculum, textbook_version: entry.textbookVersion, version: entry.version,
        source_label: entry.sourceLabel, tree_json: JSON.stringify(entry.tree), preview_hash: entry.previewHash,
        active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision
      };
      tx.insertRow('curriculum_package', row);
      tx.record({ entityType: 'curriculum_package', entityId: packageId, operation: 'INSERT', before: null, after: row });
    }

    const tagIds: string[] = [];
    let createdCount = 0;
    if (mode === 'CREATE_TAGS_DRAFT') {
      const existingTags = tx.db.prepare('SELECT * FROM tag WHERE subject_code=? AND namespace=? AND taxonomy_version=?').all(entry.subjectCode, entry.namespace, entry.version) as Row[];
      const byCode = new Map(existingTags.map((t) => [t.code, t]));
      const nodeTagId = new Map<string, string>();

      // First pass inserts all missing tag rows with parent_id NULL, then second pass resolves parent links.
      for (const node of entry.tree) {
        const ex = byCode.get(node.code);
        if (ex) {
          if (ex.label !== node.label) throw new AppError('CONFLICT', `同版本标签 code=${node.code} 已存在但 label 不一致（${ex.label} != ${node.label}）`);
          nodeTagId.set(node.code, ex.id);
          tagIds.push(ex.id);
        } else {
          const id = newId();
          recordTagInsert(tx, {
            id, subject_code: entry.subjectCode, namespace: entry.namespace, code: node.code, label: node.label,
            parent_id: null, taxonomy_version: entry.version, active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision
          });
          nodeTagId.set(node.code, id);
          byCode.set(node.code, { id, code: node.code, label: node.label, parent_id: null });
          tagIds.push(id);
          createdCount++;
        }
      }
      for (const node of entry.tree) {
        const id = nodeTagId.get(node.code)!;
        const parentId = node.parentCode ? (nodeTagId.get(node.parentCode) || null) : null;
        if (node.parentCode && !parentId) throw new AppError('INVALID_ARGUMENT', `父 code 未解析：${node.code} -> ${node.parentCode}`);
        const current = tx.db.prepare('SELECT * FROM tag WHERE id=?').get(id) as Row;
        if ((current.parent_id || null) !== parentId) recordTagUpdate(tx, current, { parent_id: parentId, updated_at: ts, revision: tx.nextRevision });
      }
      // Final cycle guard over the committed graph for this version.
      const finalRows = tx.db.prepare('SELECT * FROM tag WHERE subject_code=? AND namespace=? AND taxonomy_version=?').all(entry.subjectCode, entry.namespace, entry.version) as Row[];
      const finalById = new Map(finalRows.map((r) => [r.id, r]));
      for (const node of entry.tree) {
        const start = nodeTagId.get(node.code)!;
        const seen = new Set<string>();
        let cur: string | null = start;
        while (cur) {
          if (seen.has(cur)) throw new AppError('INVALID_ARGUMENT', `提交后标签父链出现循环：${node.code}`);
          seen.add(cur);
          cur = (finalById.get(cur)?.parent_id as string | undefined) || null;
        }
      }
    }
    return { packageId, tagIds, createdCount, taxonomyVersion: entry.version };
  });

  if (res.changed) notifyMutation(ctx, res.dataRevision, mode === 'CREATE_TAGS_DRAFT' ? '课程标准标签新版本已导入' : '课程标准包已登记');
  curriculumPreviewTokens.delete(input.previewToken);
  return { ...res.result, dataRevision: res.dataRevision };
}

