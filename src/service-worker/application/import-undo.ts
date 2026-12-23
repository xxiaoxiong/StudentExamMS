import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { AppError, newId, nowIso } from '../../shared/contracts/common';
import type { TxContext } from '../database/connection';
import { stableStringify } from '../database/revision';
import { notifyMutation, type ServiceContext } from './context';
import { emitJobProgress, jobsById, persistJob, undoTokens } from './import-runtime';

const UNDO_BUSINESS_TABLES = new Set([
  'student', 'student_identifier', 'class_membership', 'participant',
  'score_fact', 'rank_fact', 'question_score', 'question', 'group_metric',
  'question_reconcile', 'participant_subject_state'
]);

interface ChangeItemRow {
  id: string;
  rowid: number;
  entity_type: string;
  entity_id: string;
  operation: 'INSERT' | 'UPDATE' | 'ARCHIVE';
  before_json: string | null;
  after_json: string;
  after_revision: number;
}

export interface CollapsedItem {
  entityType: string;
  entityId: string;
  operation: 'INSERT' | 'UPDATE' | 'ARCHIVE';
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  afterRevision: number;
  lastRowid: number;
}

export interface UndoDependency {
  entityType: string;
  entityId: string;
  reason: string;
  currentRevision?: number;
  expectedRevision?: number;
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function selectRowById(db: Database.Database, table: string, id: string): Record<string, unknown> | undefined {
  if (!UNDO_BUSINESS_TABLES.has(table) && table !== 'import_batch') throw new Error('非法撤回表名');
  return db.prepare(`SELECT * FROM "${table}" WHERE id=?`).get(id) as Record<string, unknown> | undefined;
}

/** Compare row contents ignoring audit revision/timestamp fields. */
function rowsContentEqual(a: Record<string, unknown>, b: Record<string, unknown> | null): boolean {
  if (!b) return false;
  for (const k of Object.keys(b)) {
    if (k === 'revision' || k === 'updated_at') continue;
    if (!Object.prototype.hasOwnProperty.call(a, k)) return false;
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function loadBatchChangeItems(db: Database.Database, batchId: string): ChangeItemRow[] {
  return db.prepare(`
    SELECT ci.id, ci.rowid AS rowid, ci.entity_type, ci.entity_id, ci.operation, ci.before_json, ci.after_json, ci.after_revision
    FROM change_item ci
    JOIN change_set cs ON cs.id = ci.change_set_id
    WHERE cs.batch_id = ? AND cs.kind = 'IMPORT'
    ORDER BY ci.after_revision ASC, ci.rowid ASC
  `).all(batchId) as ChangeItemRow[];
}

/** Collapse multiple change_items of the same row inside one batch into a single net effect. */
function collapseChangeItems(items: ChangeItemRow[]): CollapsedItem[] {
  const map = new Map<string, CollapsedItem>();
  for (const item of items) {
    if (!UNDO_BUSINESS_TABLES.has(item.entity_type)) continue;
    const after = parseJsonObject(item.after_json) || {};
    const before = parseJsonObject(item.before_json);
    const key = `${item.entity_type}|${item.entity_id}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        entityType: item.entity_type, entityId: item.entity_id, operation: item.operation,
        before, after, afterRevision: item.after_revision, lastRowid: item.rowid
      });
    } else {
      existing.after = after;
      existing.afterRevision = Math.max(existing.afterRevision, item.after_revision);
      existing.lastRowid = Math.max(existing.lastRowid, item.rowid);
      if (existing.operation !== 'INSERT') existing.operation = item.operation;
    }
  }
  return [...map.values()].sort((a, b) => a.lastRowid - b.lastRowid);
}

function collectUndoDependencies(db: Database.Database, items: CollapsedItem[], batchId: string): UndoDependency[] {
  const deps: UndoDependency[] = [];
  const seen = new Set<string>();
  const pushDep = (d: UndoDependency) => {
    const k = `${d.entityType}|${d.entityId}|${d.reason}`;
    if (seen.has(k)) return;
    seen.add(k);
    deps.push(d);
  };

  for (const item of items) {
    const cur = selectRowById(db, item.entityType, item.entityId);
    const currentRev = cur && typeof cur.revision === 'number' ? cur.revision : undefined;
    if (item.operation === 'INSERT') {
      if (!cur) {
        pushDep({ entityType: item.entityType, entityId: item.entityId, reason: '本批新增记录已不存在（可能被后续操作删除）' });
      } else if ((currentRev !== undefined && currentRev !== item.afterRevision) || !rowsContentEqual(cur, item.after)) {
        pushDep({
          entityType: item.entityType, entityId: item.entityId,
          reason: '本批新增记录在提交后已被后续修改',
          ...(currentRev !== undefined ? { currentRevision: currentRev } : {}),
          expectedRevision: item.afterRevision
        });
      }
    } else {
      if (!cur) {
        pushDep({ entityType: item.entityType, entityId: item.entityId, reason: '被修改记录已不存在，无法安全恢复原值' });
      } else if (!rowsContentEqual(cur, item.after) || ((currentRev !== undefined && currentRev !== item.afterRevision) && !rowsContentEqual(cur, item.before))) {
        pushDep({
          entityType: item.entityType, entityId: item.entityId,
          reason: '该行在本批次之后发生了后续修订，撤回将覆盖后续修改',
          ...(currentRev !== undefined ? { currentRevision: currentRev } : {}),
          expectedRevision: item.afterRevision
        });
      }
    }

    if (item.operation === 'INSERT' && item.entityType === 'student') {
      const r = db.prepare(`
        SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id = sf.participant_id
        WHERE p.student_id = ? AND sf.active = 1 AND (sf.batch_id IS NULL OR sf.batch_id <> ?)
      `).get(item.entityId, batchId) as { c: number };
      if (Number(r.c) > 0) {
        pushDep({ entityType: 'student', entityId: item.entityId, reason: `本批新建学生已产生 ${Number(r.c)} 条本批之外的有效成绩事实` });
      }
    }
    if (item.operation === 'INSERT' && item.entityType === 'participant') {
      const r = db.prepare(`
        SELECT COUNT(*) AS c FROM score_fact WHERE participant_id = ? AND active = 1 AND (batch_id IS NULL OR batch_id <> ?)
      `).get(item.entityId, batchId) as { c: number };
      if (Number(r.c) > 0) {
        pushDep({ entityType: 'participant', entityId: item.entityId, reason: `本批新建参评记录在本批之外已有 ${Number(r.c)} 条有效成绩` });
      }
    }
  }
  return deps;
}

function computeAffectedDigest(db: Database.Database, items: CollapsedItem[]): string {
  const snapshot = items.map((it) => {
    const cur = selectRowById(db, it.entityType, it.entityId) || null;
    return { entityType: it.entityType, entityId: it.entityId, current: cur };
  });
  return crypto.createHash('sha256').update(stableStringify(snapshot)).digest('hex');
}

export function previewUndoForBatch(ctx: ServiceContext, input: { batchId: string }) {
  const db = ctx.dbm.db;
  const batchId = input?.batchId;
  if (typeof batchId !== 'string' || !batchId) throw new AppError('INVALID_ARGUMENT', '缺少 batchId');
  const batch = db.prepare('SELECT id, state, exam_id FROM import_batch WHERE id=?').get(batchId) as { id: string; state: string } | undefined;
  if (!batch) throw new AppError('NOT_FOUND', '导入批次不存在');

  const rawItems = loadBatchChangeItems(db, batchId);
  const items = collapseChangeItems(rawItems);
  const dependencies = collectUndoDependencies(db, items, batchId);
  const baseRevision = ctx.dbm.getDataRevision();
  const warnings: string[] = [];

  let canUndo = true;
  if (batch.state !== 'COMMITTED') {
    canUndo = false;
    warnings.push(`批次当前状态为 ${batch.state}，仅 COMMITTED 状态的批次可撤回`);
  }
  if (!items.length) {
    canUndo = false;
    warnings.push('该批次没有可撤回的业务变更记录');
  }
  if (dependencies.length > 0) {
    canUndo = false;
    warnings.push(`检测到 ${dependencies.length} 项后续修订或跨批引用依赖，禁止盲撤；请先处理后续批次或手工修正`);
  }

  const expiresAtMs = Date.now() + 10 * 60 * 1000;
  const expiresAt = canUndo ? new Date(expiresAtMs).toISOString() : null;
  let undoToken: string | null = null;
  if (canUndo) {
    undoToken = newId();
    undoTokens.set(undoToken, {
      token: undoToken, batchId, db: ctx.dbm.db, baseRevision,
      dependencyDigest: computeAffectedDigest(db, items), expiresAt: expiresAtMs, used: false
    });
  }

  return {
    undoToken,
    batchId,
    canUndo,
    affectedCount: items.length,
    dependencies,
    warnings,
    expiresAt,
    baseRevision,
    summary: canUndo
      ? `可安全撤回批次 ${batchId.slice(0, 8)}：涉及 ${items.length} 条业务记录变更，撤回将新增 UNDO 审计记录，不删除历史来源`
      : `批次不可直接撤回：影响记录 ${items.length} 条，依赖/状态问题 ${dependencies.length + warnings.length} 项`
  };
}

export function commitUndoForToken(
  ctx: ServiceContext,
  input: { undoToken: string; guard: { expectedRevision: number; reason: string } }
) {
  const tokenStr = input?.undoToken;
  const rec = tokenStr ? undoTokens.get(tokenStr) : undefined;
  if (!rec || rec.used) throw new AppError('CONFLICT', '撤回令牌无效或已被使用，不能重复撤回');
  if (rec.db !== ctx.dbm.db) throw new AppError('CONFLICT', '撤回令牌不属于当前数据库连接，请重新预览');
  if (Date.now() > rec.expiresAt) {
    undoTokens.delete(tokenStr);
    throw new AppError('STALE_REVISION', '撤回预览令牌已过期，请重新调用 previewImportUndo');
  }
  const guard = input?.guard;
  if (!guard || typeof guard.expectedRevision !== 'number' || !Number.isInteger(guard.expectedRevision) || guard.expectedRevision < 0) {
    throw new AppError('INVALID_ARGUMENT', '撤回操作必须提供合法的 expectedRevision 写守卫');
  }

  const batchId = rec.batchId;
  const res = ctx.dbm.transact(guard.expectedRevision, 'UNDO', guard.reason || '撤回导入批次', (tx: TxContext) => {
    const ts = nowIso();
    const batch = tx.db.prepare('SELECT * FROM import_batch WHERE id=?').get(batchId) as Record<string, unknown> | undefined;
    if (!batch) throw new AppError('NOT_FOUND', '导入批次不存在');
    if (batch.state !== 'COMMITTED') throw new AppError('CONFLICT', '批次已被撤回或状态已改变，拒绝重复撤回');

    // Transaction-internal re-check of dependencies and affected row state.
    const items = collapseChangeItems(loadBatchChangeItems(tx.db, batchId));
    const deps = collectUndoDependencies(tx.db, items, batchId);
    if (deps.length > 0) throw new AppError('CONFLICT', '存在后续修订依赖，拒绝盲撤回');
    const digest = computeAffectedDigest(tx.db, items);
    if (digest !== rec.dependencyDigest) throw new AppError('CONFLICT', '存在后续修订依赖（受影响行在预览后已变化），拒绝盲撤回');

    let restoredCount = 0;
    let archivedCount = 0;
    const ordered = [...items].sort((a, b) => b.lastRowid - a.lastRowid);

    const updateAndRecord = (table: string, id: string, patch: Record<string, unknown>, operation: 'UPDATE' | 'ARCHIVE' = 'UPDATE') => {
      const before = selectRowById(tx.db, table, id)!;
      const fullPatch: Record<string, unknown> = { ...patch, revision: tx.nextRevision };
      if ('updated_at' in before) fullPatch.updated_at = ts;
      tx.updateRow(table, id, fullPatch);
      const after = selectRowById(tx.db, table, id)!;
      tx.record({ entityType: table, entityId: id, operation, before, after, beforeRevision: (before.revision as number) ?? null });
    };

    for (const item of ordered) {
      const table = item.entityType;
      const id = item.entityId;
      const current = selectRowById(tx.db, table, id);

      if (item.operation === 'INSERT') {
        if (!current) continue;
        if (table === 'question_reconcile' || table === 'student_identifier') {
          tx.db.prepare(`DELETE FROM "${table}" WHERE id=?`).run(id);
          tx.record({ entityType: table, entityId: id, operation: 'ARCHIVE', before: current, after: { deleted: true }, beforeRevision: (current.revision as number) ?? null });
          restoredCount++;
        } else if (table === 'class_membership') {
          updateAndRecord(table, id, { status: 'ENDED', to_date: current.to_date || ts.slice(0, 10) });
          archivedCount++;
        } else if (table === 'student') {
          updateAndRecord(table, id, { status: 'ARCHIVED' });
          archivedCount++;
        } else if (table === 'participant') {
          updateAndRecord(table, id, { participation_state: 'UNKNOWN' });
          archivedCount++;
        } else if ('active' in current) {
          updateAndRecord(table, id, { active: 0 });
          archivedCount++;
        }
      } else {
        if (!current || !item.before) continue;
        const patch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(item.before)) {
          if (!/^[a-z][a-z0-9_]*$/.test(k) || k === 'id') continue;
          if (!Object.prototype.hasOwnProperty.call(current, k)) continue;
          patch[k] = v;
        }
        updateAndRecord(table, id, patch);
        restoredCount++;
      }
    }

    const undoMarker = `undo_${newId()}`;
    const oldBatch = selectRowById(tx.db, 'import_batch', batchId)!;
    tx.updateRow('import_batch', batchId, {
      state: 'REVERTED', reverted_by: undoMarker, revision: tx.nextRevision, updated_at: ts
    });
    const newBatch = selectRowById(tx.db, 'import_batch', batchId)!;
    tx.record({ entityType: 'import_batch', entityId: batchId, operation: 'UPDATE', before: oldBatch, after: newBatch, beforeRevision: (oldBatch.revision as number) ?? null });

    return { restoredCount, archivedCount };
  }, { alwaysBump: true });

  rec.used = true;
  undoTokens.delete(tokenStr);
  const dataRevision = res.dataRevision;
  notifyMutation(ctx, dataRevision, 'import_undo');

  for (const job of jobsById.values()) {
    if (job.dbm !== ctx.dbm) continue;
    if (job.commitResult?.batchId === batchId || job.batchId === batchId) {
      job.phase = 'REVERTED';
      job.baseRevision = dataRevision;
      job.message = '该导入批次已通过逆向撤回恢复（保留完整审计与原始来源）';
      job.updatedAt = nowIso();
      persistJob(job);
      emitJobProgress(ctx, job, { state: 'REVERTED', message: job.message, terminal: true });
    }
  }

  return {
    batchId,
    dataRevision,
    revision: dataRevision,
    restoredCount: res.result.restoredCount,
    archivedCount: res.result.archivedCount,
    undoChangeSetId: res.changeSetId
  };
}
