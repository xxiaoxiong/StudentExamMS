import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { AppError, METRIC_VERSION, newId, nowIso } from '../../shared/contracts/common';
import { LATEST_SCHEMA_VERSION, METRIC_VERSION as DB_METRIC_VERSION, MIGRATIONS } from './migrations';

export type ChangeSetKind = 'IMPORT' | 'MANUAL' | 'PARTICIPANT_EDIT' | 'UNDO' | 'MERGE' | 'MIGRATE' | 'OTHER';

export interface ChangeItemInput {
  entityType: string;
  entityId: string;
  operation: 'INSERT' | 'UPDATE' | 'ARCHIVE';
  before: unknown | null;
  after: unknown;
  beforeRevision?: number | null;
}

export interface TxContext {
  db: Database.Database;
  currentRevision: number;
  nextRevision: number;
  changeItems: ChangeItemInput[];
  record: (item: ChangeItemInput) => void;
  insertRow: (table: string, row: Record<string, unknown>) => void;
  updateRow: (table: string, id: string, patch: Record<string, unknown>) => void;
}

const ALLOWED_ENTITY_TABLES = new Set([
  'class', 'student', 'student_identifier', 'class_membership', 'student_note', 'subject',
  'exam', 'exam_subject', 'exam_cohort', 'participant', 'score_metric', 'metric_population', 'exam_attachment',
  'score_fact', 'rank_fact', 'group_metric', 'participant_subject_state',
  'question', 'question_score', 'question_reconcile', 'tag', 'question_tag', 'question_template', 'question_text', 'curriculum_package',
  'import_rule', 'import_batch', 'import_file', 'source_ref', 'import_issue',
  'followup', 'followup_entry', 'app_setting', 'ai_session', 'ai_message', 'ai_evidence', 'ai_draft', 'report_record', 'file_object'
]);

export class DatabaseManager {
  readonly db: Database.Database;
  readonly dbPath: string;
  readonly workspaceId: string;
  maintenanceMode = false;
  maintenanceReason: string | null = null;

  constructor(dbPath: string, workspaceId: string, options?: { skipMigrations?: boolean; beforeMigrate?: (dbPath: string, verifiedBackupPath: string) => void }) {
    this.dbPath = dbPath;
    this.workspaceId = workspaceId;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { timeout: 5000 });
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    try {
      if (!options?.skipMigrations) this.runMigrationsSync(options?.beforeMigrate);
      this.ensureMeta();
      this.verifyIntegrity();
    } catch (err) {
      this.maintenanceMode = true;
      this.maintenanceReason = err instanceof Error ? err.message : String(err);
      try { this.db.close(); } catch { /* already closed */ }
      if (err instanceof AppError) throw err;
      throw new AppError('MIGRATION_FAILED', '数据库初始化或迁移失败，已进入维护状态，原有备份未受影响', { cause: err });
    }
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
  }

  private ensureMeta(): void {
    const row = this.db.prepare('SELECT workspace_id, schema_version, data_revision FROM workspace_meta LIMIT 1').get() as { workspace_id: string; schema_version: number } | undefined;
    if (!row) {
      const ts = nowIso();
      this.db.prepare('INSERT INTO workspace_meta(workspace_id, schema_version, data_revision, created_at, metric_version) VALUES(?,?,0,?,?)').run(this.workspaceId, LATEST_SCHEMA_VERSION, ts, METRIC_VERSION);
    }
  }

  private runMigrationsSync(beforeMigrate?: (dbPath: string, verifiedBackupPath: string) => void): void {
    const applied = new Map<number, string>();
    if (this.hasTable('schema_migration')) {
      for (const r of this.db.prepare('SELECT version, checksum FROM schema_migration').all() as Array<{ version: number; checksum: string }>) {
        applied.set(r.version, r.checksum);
      }
    }
    const pending = MIGRATIONS.filter((m) => !applied.has(m.version));
    for (const m of MIGRATIONS) {
      const existing = applied.get(m.version);
      if (existing && existing !== m.checksum) {
        throw new AppError('MIGRATION_FAILED', `迁移版本 ${m.version} 校验值不一致，拒绝继续写入`);
      }
    }
    if (!pending.length) {
      const maxV = this.hasTable('schema_migration')
        ? (this.db.prepare('SELECT COALESCE(MAX(version),0) v FROM schema_migration').get() as { v: number }).v
        : 0;
      if (maxV > LATEST_SCHEMA_VERSION) throw new AppError('MIGRATION_FAILED', '数据库版本高于当前应用支持版本，请升级应用');
      if (this.hasTable('workspace_meta')) this.db.prepare('UPDATE workspace_meta SET schema_version=?').run(LATEST_SCHEMA_VERSION);
      return;
    }

    // For an existing non-empty database, make a real online SQLite backup before migration.
    const existingSize = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;
    if (existingSize > 0 && applied.size > 0) {
      const backupDir = path.join(path.dirname(this.dbPath), 'backups', 'pre-migration');
      fs.mkdirSync(backupDir, { recursive: true });
      const target = path.join(backupDir, `pre-migration-v${Math.max(0, ...applied.keys())}-to-v${LATEST_SCHEMA_VERSION}-${Date.now()}.sqlite`);
      // better-sqlite3 backup() is async; block on it via Atomics.wait on a non-main worker thread is unsafe on main thread of worker?
      // Inside service-worker thread Atomics.wait is permitted (not browser main thread). However simpler synchronous file copy after checkpoint is consistent for closed WAL.
      this.db.pragma('wal_checkpoint(TRUNCATE)');
      const tmp = `${target}.tmp`;
      if (fs.existsSync(tmp)) fs.rmSync(tmp);
      const escapedTmp = tmp.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escapedTmp}'`);
      const checkDb = new Database(tmp, { readonly: true });
      const integrity = checkDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
      checkDb.close();
      if (integrity[0]?.integrity_check !== 'ok') { fs.rmSync(tmp, { force: true }); throw new AppError('MIGRATION_FAILED', '迁移前备份校验失败'); }
      fs.renameSync(tmp, target);
      if (beforeMigrate) beforeMigrate(this.dbPath, target);
    }

    for (const m of pending) {
      try {
        const apply = this.db.transaction(() => {
          this.db.exec(m.sql);
          this.db.prepare('INSERT INTO schema_migration(version, name, checksum, applied_at) VALUES(?,?,?,?)').run(m.version, m.name, m.checksum, nowIso());
          if (this.hasTable('workspace_meta')) this.db.prepare('UPDATE workspace_meta SET schema_version=? WHERE rowid=1').run(m.version);
        });
        apply.immediate();
      } catch (err) {
        this.maintenanceMode = true;
        throw new AppError('MIGRATION_FAILED', `数据库迁移 v${m.version} 失败并已回滚`, { cause: err });
      }
    }
  }

  verifyIntegrity(): void {
    const fk = this.db.pragma('foreign_key_check') as unknown[];
    if (fk.length > 0) throw new AppError('MIGRATION_FAILED', '数据库外键完整性检查失败');
  }

  getDataRevision(): number {
    return (this.db.prepare('SELECT data_revision FROM workspace_meta WHERE workspace_id=?').get(this.workspaceId) as { data_revision: number } | undefined)?.data_revision ?? 0;
  }

  getSchemaVersion(): number {
    return (this.db.prepare('SELECT schema_version FROM workspace_meta WHERE workspace_id=?').get(this.workspaceId) as { schema_version: number } | undefined)?.schema_version ?? LATEST_SCHEMA_VERSION;
  }

  getMeta(): { workspaceId: string; schemaVersion: number; dataRevision: number; metricVersion: string } {
    const row = this.db.prepare('SELECT workspace_id, schema_version, data_revision, metric_version FROM workspace_meta WHERE workspace_id=?').get(this.workspaceId) as { workspace_id: string; schema_version: number; data_revision: number; metric_version: string };
    return { workspaceId: row.workspace_id, schemaVersion: row.schema_version, dataRevision: row.data_revision, metricVersion: row.metric_version || DB_METRIC_VERSION };
  }

  assertWritable(expectedRevision?: number | null): void {
    if (this.maintenanceMode) throw new AppError('MIGRATION_FAILED', `数据库处于维护状态：${this.maintenanceReason || '需恢复备份'}`);
    if (expectedRevision !== undefined && expectedRevision !== null) {
      const current = this.getDataRevision();
      if (current !== expectedRevision) throw new AppError('STALE_REVISION', `数据已更新（当前版本 ${current}，期望 ${expectedRevision}），请刷新后重试`);
    }
  }

  transact<T>(
    expectedRevision: number | null,
    kind: ChangeSetKind,
    reason: string | undefined,
    work: (ctx: TxContext) => T,
    options?: { alwaysBump?: boolean; batchId?: string; beforeCommit?: () => void }
  ): { result: T; dataRevision: number; changed: boolean; changeSetId: string | null } {
    this.assertWritable(expectedRevision);
    const run = this.db.transaction((): { result: T; dataRevision: number; changed: boolean; changeSetId: string | null } => {
      const current = this.getDataRevision();
      if (expectedRevision !== null && current !== expectedRevision) {
        throw new AppError('STALE_REVISION', `数据版本已变化（当前 ${current}，预期 ${expectedRevision}）`);
      }
      const ctx: TxContext = {
        db: this.db,
        currentRevision: current,
        nextRevision: current + 1,
        changeItems: [],
        record: (item) => { ctx.changeItems.push(item); },
        insertRow: (table, row) => {
          assertSafeTable(table);
          const cols = Object.keys(row);
          for (const c of cols) assertSafeIdent(c);
          const sql = `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
          this.db.prepare(sql).run(...cols.map((c) => serializeVal(row[c])));
        },
        updateRow: (table, id, patch) => {
          assertSafeTable(table);
          const cols = Object.keys(patch);
          for (const c of cols) assertSafeIdent(c);
          const idCol = table === 'app_setting' ? 'key' : table === 'file_object' ? 'sha256' : table === 'question_text' ? 'question_id' : 'id';
          const sql = `UPDATE "${table}" SET ${cols.map((c) => `"${c}"=?`).join(',')} WHERE "${idCol}"=?`;
          this.db.prepare(sql).run(...cols.map((c) => serializeVal(patch[c])), id);
        }
      };
      const result = work(ctx);
      options?.beforeCommit?.();
      const changed = ctx.changeItems.length > 0 || Boolean(options?.alwaysBump);
      if (!changed) return { result, dataRevision: current, changed: false, changeSetId: null };

      const next = current + 1;
      let changeSetId: string | null = null;
      if (ctx.changeItems.length > 0) {
        changeSetId = newId();
        this.db.prepare('INSERT INTO change_set(id, kind, batch_id, base_revision, commit_revision, reason, created_at) VALUES(?,?,?,?,?,?,?)')
          .run(changeSetId, kind, options?.batchId ?? null, current, next, reason ?? null, nowIso());
        const ins = this.db.prepare('INSERT INTO change_item(id, change_set_id, entity_type, entity_id, operation, before_json, after_json, before_revision, after_revision, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
        for (const item of ctx.changeItems) {
          ins.run(newId(), changeSetId, item.entityType, item.entityId, item.operation, item.before === null || item.before === undefined ? null : JSON.stringify(item.before), JSON.stringify(item.after), item.beforeRevision ?? current, next, nowIso());
        }
      }
      this.db.prepare('UPDATE workspace_meta SET data_revision=? WHERE workspace_id=?').run(next, this.workspaceId);
      return { result, dataRevision: next, changed: true, changeSetId };
    });
    return run.immediate();
  }

  close(): void {
    try { this.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    this.db.close();
  }
}

function assertSafeIdent(name: string): void {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new AppError('INVALID_ARGUMENT', '非法字段名');
}

function assertSafeTable(table: string): void {
  if (!ALLOWED_ENTITY_TABLES.has(table) || !/^[a-z][a-z0-9_]{0,62}$/.test(table)) throw new AppError('INVALID_ARGUMENT', '不允许写入未授权表');
}

function serializeVal(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

export function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
