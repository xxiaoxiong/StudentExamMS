import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import unzipper from 'unzipper';
import { DatabaseManager } from '@service/database/connection';
import { LATEST_SCHEMA_VERSION } from '@service/database/migrations';
import { sha256File } from '@service/files/object-store';
import {
  createStudyBackup,
  previewStudyBackup,
  executeRestoreToNewWorkspace,
  executeRestoreOverwriteCurrent,
  recoverRestoreJournal,
  getRestorePreviewContext,
  type StudyBackupManifest
} from '@main/system/backup';
import { WorkspaceManager } from '@main/system/workspace';

const SENTINEL_SESSION = 'SENTINEL_SESSION_TITLE_9f8e7d6c';
const SENTINEL_MSG = 'SENTINEL_MSG_CONTENT_abcd1234efgh';
const SENTINEL_EVIDENCE = 'SENTINEL_EVIDENCE_777888999';
const SENTINEL_KEY = 'sk-' + 'SUPERSECRET0123456789abcdef';
const STUDENT_NAME_A = '学生姓名甲敏感';
const STUDENT_NAME_B = '学生姓名乙普通';

const BUSINESS_TABLES = [
  'student', 'class', 'subject', 'exam', 'exam_subject', 'score_metric', 'participant',
  'score_fact', 'rank_fact', 'import_rule', 'import_batch', 'import_file', 'file_object',
  'source_ref', 'followup', 'followup_entry'
];

let tmp = '';
const openedManagers: DatabaseManager[] = [];

function track(m: DatabaseManager): DatabaseManager {
  openedManagers.push(m);
  return m;
}

function closeTracked(m: DatabaseManager): void {
  const i = openedManagers.indexOf(m);
  if (i >= 0) openedManagers.splice(i, 1);
  try { m.close(); } catch { /* already closed */ }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-backup-test-'));
});

afterEach(() => {
  for (const m of openedManagers.splice(0)) {
    try { m.close(); } catch { /* ignore */ }
  }
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      break;
    } catch (err) {
      if (attempt === 5) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60 * attempt);
    }
  }
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface RawZipItem {
  name: string;
  data: Buffer;
  compress?: boolean;
  externalAttrs?: number;
}

function buildRawZip(items: RawZipItem[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const method = item.compress ? 8 : 0;
    const body = item.compress ? zlib.deflateRawSync(item.data) : item.data;
    const crc = crc32(item.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x0021, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(item.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x0314, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x0021, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(item.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE((item.externalAttrs ?? (((0o100644 << 16) | 0x20) >>> 0)) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + body.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function readZipEntries(zipPath: string): Promise<Map<string, Buffer>> {
  const dir = await unzipper.Open.file(zipPath);
  const out = new Map<string, Buffer>();
  for (const f of dir.files) {
    out.set(f.path, await f.buffer());
  }
  return out;
}

async function readZipEntryList(zipPath: string): Promise<Array<{ name: string; buffer: Buffer }>> {
  const dir = await unzipper.Open.file(zipPath);
  const out: Array<{ name: string; buffer: Buffer }> = [];
  for (const f of dir.files) out.push({ name: f.path, buffer: await f.buffer() });
  return out;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface SeededWorkspace {
  workspaceDir: string;
  dbPath: string;
  workspaceId: string;
  dbm: DatabaseManager;
  hash1: string;
  hash2: string;
  unrefHash: string;
  revision: number;
}

function seedWorkspace(baseDir: string, wsName: string, opts?: { studentPrefix?: string; scoreNormal?: number }): SeededWorkspace {
  const workspaceDir = path.join(baseDir, wsName);
  fs.mkdirSync(path.join(workspaceDir, 'objects', 'sha256'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'reports'), { recursive: true });
  const workspaceId = `ws-${wsName.replace(/[^a-zA-Z0-9]/g, '')}-01`.slice(0, 40);
  const dbPath = path.join(workspaceDir, 'academic.sqlite');
  const dbm = track(new DatabaseManager(dbPath, workspaceId));

  const ts = new Date().toISOString();
  const buf1 = Buffer.from(`REFERENCED_SOURCE_FILE_CONTENT_${wsName}_01`);
  const buf2 = Buffer.from(`REFERENCED_ATTACHMENT_CONTENT_${wsName}_02`);
  const bufUnref = Buffer.from(`UNREFERENCED_ORPHAN_FILE_${wsName}_SHOULD_NOT_BE_PACKED`);
  const hash1 = sha256Hex(buf1);
  const hash2 = sha256Hex(buf2);
  const unrefHash = sha256Hex(bufUnref);

  for (const [h, b] of [[hash1, buf1], [hash2, buf2], [unrefHash, bufUnref]] as Array<[string, Buffer]>) {
    const dir = path.join(workspaceDir, 'objects', 'sha256', h.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, h), b);
  }

  const scoreNormal = opts?.scoreNormal ?? 920000;
  const nameA = opts?.studentPrefix ? `${opts.studentPrefix}甲` : STUDENT_NAME_A;
  const nameB = opts?.studentPrefix ? `${opts.studentPrefix}乙` : STUDENT_NAME_B;

  const seed = dbm.db.transaction(() => {
    dbm.db.prepare("INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES('sub1','math','数学','统考',1,?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO \"class\"(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES('c1','示例中学','2026','高一','14','高一14班','ACTIVE',?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES('st1',?,'ACTIVE',?,?,0),('st2',?,'ACTIVE',?,?,0)")
      .run(nameA, ts, ts, nameB, ts, ts);

    dbm.db.prepare("INSERT INTO file_object(sha256,size_bytes,mime,relative_path,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,0),(?,?,?,?,?,?,0)")
      .run(hash1, buf1.length, 'application/octet-stream', `objects/sha256/${hash1.slice(0, 2)}/${hash1}`, ts, ts,
        hash2, buf2.length, 'application/octet-stream', `objects/sha256/${hash2.slice(0, 2)}/${hash2}`, ts, ts);

    dbm.db.prepare("INSERT INTO exam(id,name,exam_date,status,created_at,updated_at,revision) VALUES('e1','期中联考','2026-04-01','ACTIVE',?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES('es1','e1','math',1500000,'ACTIVE',?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES('p1','e1','st1','c1','PARTICIPATING',?,?,0),('p2','e1','st2','c1','PARTICIPATING',?,?,0)").run(ts, ts, ts, ts);
    dbm.db.prepare("INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES('m1','e1','es1','subject:math:raw','SUBJECT','RAW',1500000,'数学原始分',?,?,0)").run(ts, ts);

    dbm.db.prepare("INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,commit_revision,manifest_json,rule_versions_json,counts_json,created_at,updated_at,revision) VALUES('b1','e1','EXAM','COMMITTED','fp-001',0,5,'{}','{}','{}',?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,status,created_at,updated_at,revision) VALUES('if1','b1',?,'成绩导入表.xlsx','成绩导入表.xlsx','SCORE','COMMITTED',?,?,0)").run(hash1, ts, ts);
    dbm.db.prepare("INSERT INTO exam_attachment(id,exam_id,exam_subject_id,object_hash,kind,created_at,updated_at,revision) VALUES('att1','e1','es1',?,'PAPER',?,?,0)").run(hash2, ts, ts);
    dbm.db.prepare("INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,source_kind,locator_json,created_at,updated_at,revision) VALUES('src1','if1','Sheet1','A1:B2',1,'DIRECT_CELL','{}',?,?,0)").run(ts, ts);

    dbm.db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES('sf-zero','p1','m1',0,'VALID','VERIFIED','src1','IMPORTED',1,?,?,0),('sf-normal','p2','m1',?,'VALID','VERIFIED','src1','IMPORTED',1,?,?,0)")
      .run(ts, ts, scoreNormal, ts, ts);
    dbm.db.prepare("INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,rank_policy,created_at,updated_at,revision) VALUES('co1','e1','SCHOOL','全校','grade1','STANDARD_COMPETITION',?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES('rf1','sf-normal','co1',1,'VALID','SOURCE','src1',1,?,?,0)").run(ts, ts);

    dbm.db.prepare("INSERT INTO import_rule(id,kind,name,fingerprint_schema,rule_json,version,adapter_version,active,created_at,updated_at,revision) VALUES('r1','EXAM_SCORE','默认映射规则','fp-schema','{\"colA\":\"score\"}',1,'1.0.0',1,?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO followup(id,student_id,class_id,exam_id,metric_ref,reason,state,created_at,updated_at,revision) VALUES('fu1','st1','c1','e1','subject:math:raw','需要关注基础题型','OPEN',?,?,0)").run(ts, ts);
    dbm.db.prepare("INSERT INTO followup_entry(id,followup_id,entry_date,kind,text,created_at,updated_at,revision) VALUES('fe1','fu1','2026-04-03','OBSERVATION','已单独辅导订正',?,?,0)").run(ts, ts);

    dbm.db.prepare("INSERT INTO ai_session(id,title,created_at,updated_at,context_json,scope_mode,retention_policy,revision) VALUES('ais1',?,?,?,'{}','FOLLOW_PAGE','LOCAL_ONLY',0)").run(SENTINEL_SESSION, ts, ts);
    dbm.db.prepare("INSERT INTO ai_message(id,session_id,role,sanitized_content,local_content_nullable,request_id,status,evidence_ids_json,created_at,revision) VALUES('aim1','ais1','USER',?,?, 'req-1','COMPLETED','[\"aie1\"]',?,0)")
      .run(`${SENTINEL_MSG} ${SENTINEL_EVIDENCE}`, SENTINEL_MSG, ts);
    dbm.db.prepare("INSERT INTO ai_evidence(id,run_id,session_id,data_revision,metric_version,tool_name,scope_json,query_result_json,source_ref_ids_json,created_at) VALUES('aie1','run-1','ais1',1,'1.0.0','score_query','{}',?,'[]',?)")
      .run(JSON.stringify({ marker: SENTINEL_EVIDENCE }), ts);
    dbm.db.prepare("INSERT INTO ai_draft(id,session_id,draft_kind,body,evidence_ids_json,state,created_at,updated_at,revision) VALUES('aid1','ais1','REPORT',?,'[\"aie1\"]','DRAFT',?,?,0)")
      .run(`草稿含 ${SENTINEL_MSG}`, ts, ts);

    dbm.db.prepare('INSERT INTO app_setting(key,value_json,revision,created_at,updated_at) VALUES(?,?,0,?,?),(?,?,0,?,?),(?,?,0,?,?)')
      .run('custom_api_key', JSON.stringify(SENTINEL_KEY), ts, ts,
        'ui.theme', '"dark"', ts, ts,
        'ai_last_session_id', '"ais1"', ts, ts);
    dbm.db.prepare('UPDATE workspace_meta SET data_revision=5 WHERE workspace_id=?').run(workspaceId);
  });
  seed();

  return { workspaceDir, dbPath, workspaceId, dbm, hash1, hash2, unrefHash, revision: 5 };
}

function onlineSnapshotOf(dbm: DatabaseManager) {
  return async (dest: string): Promise<{ dataRevision: number }> => {
    await dbm.db.backup(dest);
    return { dataRevision: dbm.getDataRevision() };
  };
}

function previewWithIso(filePath: string, extra?: Parameters<typeof previewStudyBackup>[1]) {
  return previewStudyBackup(filePath, {
    isolatedRootDir: path.join(tmp, 'iso-previews'),
    ...extra
  });
}

function expectCountsEqual(a: Record<string, number>, b: Record<string, number>): void {
  for (const [k, v] of Object.entries(a)) expect(b[k], `count mismatch for ${k}`).toBe(v);
}

function tableCount(db: Database.Database, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c);
}

describe('一致性备份、加密、G-23 排除与恢复校验', () => {
  it('默认排除会话与凭据且 VACUUM 消除页残留；恢复到独立工作区业务数据/分数/规则/跟进/对象完全一致', async () => {
    const src = seedWorkspace(tmp, 'srcA');
    const outDir = path.join(tmp, 'backups-outside');
    const res = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: path.join(outDir, 'default-pack'),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });

    expect(res.targetPath.endsWith('.studybackup')).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.sha256).toBe(sha256File(res.targetPath));
    expect(res.sizeBytes).toBe(fs.statSync(res.targetPath).size);
    expect(res.manifest.encrypted).toBe(false);
    expect(res.manifest.includesAiConversations).toBe(false);
    expect(res.manifest.includesReports).toBe(false);
    expect(res.manifest.excludedKinds).toEqual(expect.arrayContaining(['AI_CREDENTIALS', 'AI_CONVERSATIONS', 'REPORTS']));
    expect(res.manifest.includedKinds).not.toContain('AI_CONVERSATIONS');
    expect(res.manifest.dataRevision).toBe(5);
    expect(res.manifest.snapshotRevision).toBe(5);
    expect(res.manifest.storedHashes).toEqual(res.manifest.fileHashes);
    expect(res.manifest.coverageCounts.students).toBe(2);
    expect(res.manifest.coverageCounts.scoreFacts).toBe(2);
    expect(res.manifest.coverageCounts.rules).toBe(1);
    expect(res.manifest.coverageCounts.followups).toBe(1);
    expect(Object.keys(res.manifest.coverageCounts).some((k) => k.startsWith('ai') || k.toLowerCase().includes('session'))).toBe(false);

    const entries = await readZipEntries(res.targetPath);
    const names = Array.from(entries.keys());
    expect(names).toEqual(expect.arrayContaining(['manifest.json', 'checksums.json', 'preferences.json', 'database/academic.sqlite']));
    expect(names).toContain(`objects/sha256/${src.hash1.slice(0, 2)}/${src.hash1}`);
    expect(names).toContain(`objects/sha256/${src.hash2.slice(0, 2)}/${src.hash2}`);
    expect(names.some((n) => n.includes(src.unrefHash))).toBe(false);

    const dbBytes = entries.get('database/academic.sqlite')!;
    expect(dbBytes.includes(Buffer.from('SQLite format 3'))).toBe(true);
    for (const s of [SENTINEL_SESSION, SENTINEL_MSG, SENTINEL_EVIDENCE, 'sk-SUPERSECRET', 'custom_api_key', 'ai_last_session_id']) {
      expect(dbBytes.includes(Buffer.from(s, 'utf8')), `raw sqlite must not contain ${s}`).toBe(false);
    }
    expect(dbBytes.includes(Buffer.from('ui.theme'))).toBe(true);

    const manifestInZip = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as StudyBackupManifest;
    expect(manifestInZip.fileHashes).toEqual(res.manifest.fileHashes);
    const checksumsInZip = JSON.parse(entries.get('checksums.json')!.toString('utf8')) as Record<string, string>;
    expect(checksumsInZip['manifest.json']).toBe(sha256Hex(entries.get('manifest.json')!));
    expect(checksumsInZip['database/academic.sqlite']).toBe(sha256Hex(dbBytes));

    const preview = await previewWithIso(res.targetPath);
    expect(preview.manifest.workspaceId).toBe(src.workspaceId);
    expect(preview.actualCounts.students).toBe(2);
    expect('isoDir' in preview).toBe(false);
    expect(typeof preview.expiresAt).toBe('string');
    const ctx = getRestorePreviewContext(preview.previewToken);
    expect(ctx).not.toBeNull();
    expect(ctx!.isoDir).toContain('st-restore-');
    expect(path.resolve(ctx!.isoDir).startsWith(path.resolve(src.workspaceDir) + path.sep)).toBe(false);

    const targetWsRoot = path.join(tmp, 'restored-ws-root');
    const restored = await executeRestoreToNewWorkspace(preview.previewToken, targetWsRoot, {
      targetWorkspaceId: 'restored-target-01'
    });
    expect(restored.verified).toBe(true);
    expect(restored.workspaceDir).toBe(path.join(targetWsRoot, 'restored-target-01'));
    expectCountsEqual(restored.counts, preview.manifest.coverageCounts);
    expectCountsEqual(preview.actualCounts, preview.manifest.coverageCounts);

    const newDbm = track(new DatabaseManager(restored.dbPath, restored.workspaceId));
    for (const t of BUSINESS_TABLES) {
      expect(tableCount(newDbm.db, t), `table ${t} count`).toBe(tableCount(src.dbm.db, t));
    }
    expect((newDbm.db.prepare("SELECT points_u, value_status FROM score_fact WHERE id='sf-zero'").get() as { points_u: number; value_status: string })).toEqual({ points_u: 0, value_status: 'VALID' });
    expect((newDbm.db.prepare("SELECT points_u FROM score_fact WHERE id='sf-normal'").get() as { points_u: number }).points_u).toBe(920000);
    expect((newDbm.db.prepare("SELECT rule_json FROM import_rule WHERE id='r1'").get() as { rule_json: string }).rule_json).toBe('{"colA":"score"}');
    expect((newDbm.db.prepare("SELECT text FROM followup_entry WHERE id='fe1'").get() as { text: string }).text).toBe('已单独辅导订正');

    for (const t of ['ai_session', 'ai_message', 'ai_evidence', 'ai_draft']) {
      expect(tableCount(newDbm.db, t)).toBe(0);
    }
    expect(newDbm.db.prepare("SELECT key FROM app_setting WHERE key='custom_api_key'").get()).toBeUndefined();
    expect(newDbm.db.prepare("SELECT value_json FROM app_setting WHERE key='ui.theme'").get()).toEqual({ value_json: '"dark"' });
    expect(newDbm.db.pragma('foreign_key_check')).toEqual([]);

    for (const h of [src.hash1, src.hash2]) {
      const p = path.join(restored.workspaceDir, 'objects', 'sha256', h.slice(0, 2), h);
      expect(fs.existsSync(p)).toBe(true);
      expect(sha256File(p)).toBe(h);
    }
    expect(fs.existsSync(path.join(restored.workspaceDir, 'objects', 'sha256', src.unrefHash.slice(0, 2), src.unrefHash))).toBe(false);
  });

  it('includeConversations:true 恢复后保留会话但密钥绝不入包；includeReports:true 打包安全报告文件', async () => {
    const src = seedWorkspace(tmp, 'srcB');
    const reportDir = path.join(src.workspaceDir, 'reports');
    fs.writeFileSync(path.join(reportDir, 'report-ok.pdf'), Buffer.from('LOCAL_REPORT_PDF_BYTES'));
    fs.writeFileSync(path.join(src.workspaceDir, 'staging', 'outside-report.txt'), Buffer.from('OUTSIDE_REPORT_SECRET'));
    const ts = new Date().toISOString();
    src.dbm.db.prepare("INSERT INTO report_record(id,type,filter_json,data_revision,metric_version,created_at,file_ref_nullable,status,revision) VALUES('rep1','STUDENT','{}',5,'1.0.0',?,?,'SAVED',0)")
      .run(ts, path.join(reportDir, 'report-ok.pdf'));
    src.dbm.db.prepare("INSERT INTO report_record(id,type,filter_json,data_revision,metric_version,created_at,file_ref_nullable,status,revision) VALUES('rep2','STUDENT','{}',5,'1.0.0',?,?,'SAVED',0)")
      .run(ts, path.join(src.workspaceDir, 'staging', 'outside-report.txt'));

    const res = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: path.join(tmp, 'conv.studybackup'),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      options: { includeConversations: true, includeReports: true },
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });
    expect(res.manifest.includesAiConversations).toBe(true);
    expect(res.manifest.includesReports).toBe(true);
    expect(res.manifest.excludedKinds).toContain('AI_CREDENTIALS');
    expect(res.manifest.excludedKinds).not.toContain('AI_CONVERSATIONS');
    expect(res.manifest.excludedKinds).not.toContain('REPORTS');
    expect(res.warnings.some((w) => w.includes('会话'))).toBe(true);

    const entries = await readZipEntries(res.targetPath);
    expect(entries.get('optional/reports/report-ok.pdf')?.toString()).toBe('LOCAL_REPORT_PDF_BYTES');
    expect(Array.from(entries.keys()).some((n) => n.includes('outside-report'))).toBe(false);
    const rawDb = entries.get('database/academic.sqlite')!;
    expect(rawDb.includes(Buffer.from(SENTINEL_SESSION))).toBe(true);
    expect(rawDb.includes(Buffer.from('sk-SUPERSECRET'))).toBe(false);

    const preview = await previewWithIso(res.targetPath);
    const restored = await executeRestoreToNewWorkspace(preview.previewToken, path.join(tmp, 'ws-restore-conv'));
    const dbm = track(new DatabaseManager(restored.dbPath, restored.workspaceId));
    expect(tableCount(dbm.db, 'ai_session')).toBe(1);
    expect(tableCount(dbm.db, 'ai_message')).toBe(1);
    expect(tableCount(dbm.db, 'ai_evidence')).toBe(1);
    expect(tableCount(dbm.db, 'ai_draft')).toBe(1);
    expect((dbm.db.prepare('SELECT title FROM ai_session WHERE id=?').get('ais1') as { title: string }).title).toBe(SENTINEL_SESSION);
    expect(dbm.db.prepare("SELECT key FROM app_setting WHERE key='custom_api_key'").get()).toBeUndefined();
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
  });

  it('AES-256-GCM 加密备份：条目无 SQLite header/姓名，口令缺失或错误拒绝，正确口令恢复完整，篡改拒绝', async () => {
    const src = seedWorkspace(tmp, 'srcEnc');
    const res = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: path.join(tmp, 'enc.studybackup'),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      options: { passphrase: 'correct-horse-123', includeConversations: true },
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });
    expect(res.manifest.encrypted).toBe(true);
    expect(res.manifest.encryption).toMatchObject({ algo: 'AES-256-GCM', kdf: 'scrypt', N: 16384, r: 8, p: 1 });
    expect(res.manifest.storedHashes).not.toEqual(res.manifest.fileHashes);

    const encDbEntry = (await readZipEntries(res.targetPath)).get('database/academic.sqlite')!;
    expect(encDbEntry.includes(Buffer.from('SQLite format 3'))).toBe(false);
    expect(encDbEntry.includes(Buffer.from(STUDENT_NAME_A))).toBe(false);
    expect(encDbEntry.includes(Buffer.from(STUDENT_NAME_B))).toBe(false);
    expect(encDbEntry.includes(Buffer.from(SENTINEL_MSG))).toBe(false);
    expect(encDbEntry.length).toBeGreaterThan(28);

    await expect(previewWithIso(res.targetPath)).rejects.toMatchObject({ code: 'BACKUP_INVALID', message: '备份已加密，请提供备份口令' });
    await expect(previewWithIso(res.targetPath, { passphrase: 'wrong-horse-999' })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    const okPreview = await previewWithIso(res.targetPath, { passphrase: 'correct-horse-123' });
    const restored = await executeRestoreToNewWorkspace(okPreview.previewToken, path.join(tmp, 'enc-restored'));
    const dbm = track(new DatabaseManager(restored.dbPath, restored.workspaceId));
    expect(tableCount(dbm.db, 'student')).toBe(2);
    expect(tableCount(dbm.db, 'score_fact')).toBe(2);
    expect(tableCount(dbm.db, 'ai_session')).toBe(1);
    expect(dbm.db.prepare("SELECT key FROM app_setting WHERE key='custom_api_key'").get()).toBeUndefined();
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
    expect(sha256File(path.join(restored.workspaceDir, 'objects', 'sha256', src.hash1.slice(0, 2), src.hash1))).toBe(src.hash1);

    // 1) Tamper stored entry bytes without updating checksums -> rejected.
    const allEntries = await readZipEntryList(res.targetPath);
    const tamperedDb = Buffer.from(allEntries.find((e) => e.name === 'database/academic.sqlite')!.buffer);
    tamperedDb[60] ^= 0xff;
    const tamperedZip1 = path.join(tmp, 'tampered1.studybackup');
    fs.writeFileSync(tamperedZip1, buildRawZip(allEntries.map((e) => ({
      name: e.name,
      data: e.name === 'database/academic.sqlite' ? tamperedDb : e.buffer
    }))));
    await expect(previewWithIso(tamperedZip1)).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // 2) Tamper ciphertext AND recompute stored hashes/checksums/manifest so only GCM tag fails -> rejected.
    const manifestObj = JSON.parse(allEntries.find((e) => e.name === 'manifest.json')!.buffer.toString('utf8')) as StudyBackupManifest;
    manifestObj.storedHashes['database/academic.sqlite'] = sha256Hex(tamperedDb);
    const newManifestBytes = Buffer.from(JSON.stringify(manifestObj), 'utf8');
    const newChecksums: Record<string, string> = { 'manifest.json': sha256Hex(newManifestBytes) };
    for (const e of allEntries) {
      if (e.name === 'manifest.json' || e.name === 'checksums.json') continue;
      newChecksums[e.name] = e.name === 'database/academic.sqlite' ? sha256Hex(tamperedDb) : sha256Hex(e.buffer);
    }
    const tamperedZip2 = path.join(tmp, 'tampered2.studybackup');
    fs.writeFileSync(tamperedZip2, buildRawZip([
      { name: 'manifest.json', data: newManifestBytes },
      { name: 'checksums.json', data: Buffer.from(JSON.stringify(newChecksums)) },
      ...allEntries.filter((e) => e.name !== 'manifest.json' && e.name !== 'checksums.json').map((e) => ({
        name: e.name,
        data: e.name === 'database/academic.sqlite' ? tamperedDb : e.buffer
      }))
    ]));
    await expect(previewWithIso(tamperedZip2, { passphrase: 'correct-horse-123' })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // Malicious KDF params (N too large) rejected before scrypt runs.
    const evilKdfManifest = JSON.parse(JSON.stringify(manifestObj)) as StudyBackupManifest;
    evilKdfManifest.encryption!.N = 1073741824 as 16384;
    const evilKdfBytes = Buffer.from(JSON.stringify(evilKdfManifest));
    const evilChecksums = { ...newChecksums, 'manifest.json': sha256Hex(evilKdfBytes) };
    const evilKdfZip = path.join(tmp, 'evil-kdf.studybackup');
    fs.writeFileSync(evilKdfZip, buildRawZip([
      { name: 'manifest.json', data: evilKdfBytes },
      { name: 'checksums.json', data: Buffer.from(JSON.stringify(evilChecksums)) },
      ...allEntries.filter((e) => e.name !== 'manifest.json' && e.name !== 'checksums.json').map((e) => ({ name: e.name, data: e.buffer }))
    ]));
    await expect(previewWithIso(evilKdfZip, { passphrase: 'correct-horse-123' })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    await expect(createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: path.join(tmp, 'short-pw.studybackup'),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      options: { passphrase: '1234567' },
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('恶意 ZIP（Zip Slip/绝对路径/盘符/重复条目/未知条目/symlink/篡改 fileHashes/超限）全部拒绝且不写越界文件', async () => {
    const src = seedWorkspace(tmp, 'srcMal');
    const good = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: path.join(tmp, 'good.studybackup'),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });
    const baseItems = Array.from((await readZipEntries(good.targetPath)).entries()).map(([name, data]) => ({ name, data }));
    const baseByName = new Map(baseItems.map((i) => [i.name, i.data]));
    const nestedDir = path.join(tmp, 'malicious-nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    const isoRoot = path.join(tmp, 'iso-malicious');

    const badEntriesList: Array<{ label: string; extra: RawZipItem[] }> = [
      { label: 'rel1', extra: [{ name: '../evil.txt', data: Buffer.from('PWNED') }] },
      { label: 'rel2', extra: [{ name: '../../evil.txt', data: Buffer.from('PWNED') }] },
      { label: 'abs', extra: [{ name: '/abs.txt', data: Buffer.from('PWNED') }] },
      { label: 'drive', extra: [{ name: 'C:/evil.txt', data: Buffer.from('PWNED') }] },
      { label: 'backslash', extra: [{ name: 'objects\\evil.txt', data: Buffer.from('PWNED') }] },
      { label: 'dup-manifest', extra: [{ name: 'manifest.json', data: baseByName.get('manifest.json')! }] },
      { label: 'exe', extra: [{ name: 'evil.exe', data: Buffer.from('MZ') }] },
      { label: 'dotdot-seg', extra: [{ name: 'objects/sha256/ab/../../evil.txt', data: Buffer.from('PWNED') }] },
      { label: 'report-dotdot', extra: [{ name: 'optional/reports/a..b.txt', data: Buffer.from('PWNED') }] }
    ];

    for (const item of badEntriesList) {
      const p = path.join(nestedDir, `${item.label}.studybackup`);
      fs.writeFileSync(p, buildRawZip([
        ...baseItems.map((b) => ({ name: b.name, data: b.data })),
        ...item.extra
      ]));
      await expect(previewStudyBackup(p, { isolatedRootDir: isoRoot })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
    }

    // Symlink attribute entry (S_IFLNK 0120777 in high 16 bits).
    const symlinkZip = path.join(nestedDir, 'symlink.studybackup');
    fs.writeFileSync(symlinkZip, buildRawZip([
      ...baseItems,
      { name: `objects/sha256/aa/${src.unrefHash}`, data: Buffer.from('evil-link'), externalAttrs: ((0o120777 << 16) | 0x20) >>> 0 }
    ]));
    await expect(previewStudyBackup(symlinkZip, { isolatedRootDir: isoRoot })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // Tamper fileHashes only (recompute checksums/manifest hash so only fileHashes mismatches plaintext).
    const m = JSON.parse(baseByName.get('manifest.json')!.toString('utf8')) as StudyBackupManifest;
    m.fileHashes['database/academic.sqlite'] = '0'.repeat(64);
    const tamperedM = Buffer.from(JSON.stringify(m));
    const c = JSON.parse(baseByName.get('checksums.json')!.toString('utf8')) as Record<string, string>;
    c['manifest.json'] = sha256Hex(tamperedM);
    const tamperedFHash = path.join(nestedDir, 'filehash.studybackup');
    fs.writeFileSync(tamperedFHash, buildRawZip(baseItems.map((b) => ({
      name: b.name,
      data: b.name === 'manifest.json' ? tamperedM : b.name === 'checksums.json' ? Buffer.from(JSON.stringify(c)) : b.data
    }))));
    await expect(previewStudyBackup(tamperedFHash, { isolatedRootDir: isoRoot })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // Unsupported schema_version.
    const highSchema = { ...m, schema_version: 99, fileHashes: (JSON.parse(baseByName.get('manifest.json')!.toString('utf8')) as StudyBackupManifest).fileHashes };
    const hsBytes = Buffer.from(JSON.stringify(highSchema));
    const hsC = { ...c, 'manifest.json': sha256Hex(hsBytes) };
    const highZip = path.join(nestedDir, 'high-schema.studybackup');
    fs.writeFileSync(highZip, buildRawZip(baseItems.map((b) => ({
      name: b.name,
      data: b.name === 'manifest.json' ? hsBytes : b.name === 'checksums.json' ? Buffer.from(JSON.stringify(hsC)) : b.data
    }))));
    await expect(previewStudyBackup(highZip, { isolatedRootDir: isoRoot })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // Compression ratio bomb (>10MB uncompressed, tiny compressed).
    const bombPayload = Buffer.alloc(12 * 1024 * 1024, 0);
    const bombZip = path.join(nestedDir, 'bomb.studybackup');
    fs.writeFileSync(bombZip, buildRawZip([
      ...baseItems.filter((b) => b.name !== 'preferences.json'),
      { name: 'preferences.json', data: bombPayload, compress: true }
    ]));
    await expect(previewStudyBackup(bombZip, { isolatedRootDir: isoRoot })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // Custom low maxUncompressedBytes limit.
    await expect(previewStudyBackup(good.targetPath, { isolatedRootDir: isoRoot, maxUncompressedBytes: 1024 })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // Truncated normal backup -> rejects and current business DB/revision untouched.
    const goodBuf = fs.readFileSync(good.targetPath);
    const truncPath = path.join(nestedDir, 'truncated.studybackup');
    fs.writeFileSync(truncPath, goodBuf.subarray(0, Math.floor(goodBuf.length / 2)));
    const revBefore = src.dbm.getDataRevision();
    await expect(previewStudyBackup(truncPath, { isolatedRootDir: isoRoot })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
    expect(src.dbm.getDataRevision()).toBe(revBefore);
    expect(tableCount(src.dbm.db, 'student')).toBe(2);

    expect(fs.existsSync(path.join(nestedDir, 'evil.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'evil.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, '..', 'evil.txt'))).toBe(false);
    expect(!fs.existsSync(isoRoot) || fs.readdirSync(isoRoot).length === 0).toBe(true);
  });

  it('缺件对象拒绝出包；corruptTempAfterBuild / failBeforeRename / 取消均不破坏同路径旧有效备份', async () => {
    const src = seedWorkspace(tmp, 'srcAtomic');
    const target = path.join(tmp, 'atomic-out', 'rebuild.studybackup');
    const first = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: target,
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });
    const oldSha = sha256File(first.targetPath);
    const firstBuf = fs.readFileSync(first.targetPath);

    // Missing referenced object -> reject without touching old target.
    const obj1 = path.join(src.workspaceDir, 'objects', 'sha256', src.hash1.slice(0, 2), src.hash1);
    const obj1Backup = Buffer.from(fs.readFileSync(obj1));
    fs.rmSync(obj1);
    await expect(createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: target,
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
    fs.writeFileSync(obj1, obj1Backup);
    expect(sha256File(target)).toBe(oldSha);

    // Corrupted temp zip hook -> old target unchanged.
    await expect(createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: target,
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm),
      testHooks: { corruptTempAfterBuild: true }
    })).rejects.toBeTruthy();
    expect(sha256File(target)).toBe(oldSha);

    // Fail before atomic rename hook -> old target unchanged.
    await expect(createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: target,
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm),
      testHooks: { failBeforeRename: true }
    })).rejects.toBeTruthy();
    expect(sha256File(target)).toBe(oldSha);

    // Aborted signal -> CANCELLED, old target unchanged.
    const ac = new AbortController();
    ac.abort();
    await expect(createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: target,
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      signal: ac.signal,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(sha256File(target)).toBe(oldSha);

    // Temp dirs all cleaned and old bytes bit-identical.
    expect(fs.readdirSync(path.dirname(target)).filter((n) => n.startsWith('.st-backup-tmp-'))).toEqual([]);
    expect(Buffer.compare(fs.readFileSync(target), firstBuf)).toBe(0);

    // Valid rebuild to same target atomically replaces after verification.
    src.dbm.db.prepare("INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES('sub2','eng','英语','统考',1,?,?,0)")
      .run(new Date().toISOString(), new Date().toISOString());
    const rebuilt = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: target,
      appVersion: '1.0.1',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });
    expect(rebuilt.manifest.coverageCounts.subjects).toBe(2);
    expect(rebuilt.targetPath).toBe(target);
    expect((await previewWithIso(target)).actualCounts.subjects).toBe(2);
  });
});

describe('覆盖恢复、自动回滚与崩溃恢复日志', () => {
  function makeOverwriteHooks(currentDir: string, currentWsId: string, preBackupPath: string) {
    let currentDbm = track(new DatabaseManager(path.join(currentDir, 'academic.sqlite'), currentWsId));
    const maintenance: boolean[] = [];
    return {
      getDbm: () => currentDbm,
      maintenance,
      hooks: {
        currentWorkspaceDir: currentDir,
        journalPath: path.join(tmp, `journal-${path.basename(currentDir)}.json`),
        confirmOverwrite: true,
        beforeOverwriteBackup: async () => {
          const b = await createStudyBackup({
            workspaceDir: currentDir,
            targetPath: preBackupPath,
            appVersion: '1.0.0',
            schemaVersion: LATEST_SCHEMA_VERSION,
            workspaceId: currentWsId,
            createOnlineSnapshot: onlineSnapshotOf(currentDbm)
          });
          return { verified: b.verified, targetPath: b.targetPath };
        },
        closeCurrentDb: async () => {
          closeTracked(currentDbm);
        },
        reopenDb: async (dbPath: string) => {
          currentDbm = track(new DatabaseManager(dbPath, currentWsId));
        },
        onMaintenance: (entering: boolean) => { maintenance.push(entering); }
      }
    };
  }

  it('正常覆盖恢复：真实关闭/重开连接、覆盖前真实备份验证、旧目录保留、journal 清除', async () => {
    const wsB = seedWorkspace(tmp, 'srcBackupBeta', { studentPrefix: '备份学生Beta' });
    const backupRes = await createStudyBackup({
      workspaceDir: wsB.workspaceDir,
      targetPath: path.join(tmp, 'beta-backup.studybackup'),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: wsB.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(wsB.dbm)
    });
    const preview = await previewWithIso(backupRes.targetPath);

    const wsA = seedWorkspace(tmp, 'curAlpha', { studentPrefix: '当前学生Alpha' });
    closeTracked(wsA.dbm);
    const h = makeOverwriteHooks(wsA.workspaceDir, wsA.workspaceId, path.join(tmp, 'pre-overwrite.studybackup'));

    const result = await executeRestoreOverwriteCurrent(preview.previewToken, h.hooks);
    expect(result.switched).toBe(true);
    expect(result.oldPreservedDir).toBeTruthy();
    expect(fs.existsSync(result.oldPreservedDir!)).toBe(true);
    expect(fs.existsSync(h.hooks.journalPath)).toBe(false);
    expect(h.maintenance).toEqual([true, false]);

    const dbm = h.getDbm();
    const names = dbm.db.prepare('SELECT display_name FROM student ORDER BY id').all() as Array<{ display_name: string }>;
    expect(names.map((r) => r.display_name)).toEqual(['备份学生Beta甲', '备份学生Beta乙']);
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);

    // Old preserved DB still holds original students.
    const oldDb = new Database(path.join(result.oldPreservedDir!, 'academic.sqlite'), { readonly: true, fileMustExist: true });
    try {
      const oldNames = oldDb.prepare('SELECT display_name FROM student ORDER BY id').all() as Array<{ display_name: string }>;
      expect(oldNames.map((r) => r.display_name)).toEqual(['当前学生Alpha甲', '当前学生Alpha乙']);
    } finally {
      oldDb.close();
    }
    // confirmOverwrite false rejects without touching current DB.
    await expect(executeRestoreOverwriteCurrent(preview.previewToken, {
      ...h.hooks,
      confirmOverwrite: false
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(tableCount(h.getDbm().db, 'student')).toBe(2);
  });

  it.each([
    ['failAfterOldRenamed', { failAfterOldRenamed: true }],
    ['failReopenNew', { failReopenNew: true }]
  ])('覆盖恢复注入故障 %s 自动回滚并重新打开原库，数据与 revision 完好', async (_label, testHooks) => {
    const wsBackup = seedWorkspace(tmp, `bak-${_label}`, { studentPrefix: '备份库学生' });
    const backupRes = await createStudyBackup({
      workspaceDir: wsBackup.workspaceDir,
      targetPath: path.join(tmp, `${_label}.studybackup`),
      appVersion: '1.0.0',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: wsBackup.workspaceId,
      createOnlineSnapshot: onlineSnapshotOf(wsBackup.dbm)
    });
    const preview = await previewWithIso(backupRes.targetPath);

    const wsCur = seedWorkspace(tmp, `cur-${_label}`, { studentPrefix: '原库学生' });
    wsCur.dbm.db.prepare('UPDATE workspace_meta SET data_revision=42 WHERE workspace_id=?').run(wsCur.workspaceId);
    closeTracked(wsCur.dbm);

    const h = makeOverwriteHooks(wsCur.workspaceDir, wsCur.workspaceId, path.join(tmp, `pre-${_label}.studybackup`));

    // First verify beforeOverwriteBackup verified:false refuses without closing DB.
    await expect(executeRestoreOverwriteCurrent(preview.previewToken, {
      ...h.hooks,
      beforeOverwriteBackup: async () => ({ verified: false, targetPath: path.join(tmp, 'never.studybackup') })
    })).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
    expect(h.getDbm().db.open).toBe(true);

    await expect(executeRestoreOverwriteCurrent(preview.previewToken, {
      ...h.hooks,
      testHooks
    })).rejects.toBeTruthy();

    expect(fs.existsSync(h.hooks.journalPath)).toBe(false);
    expect(h.maintenance).toEqual([true, false]);

    const restoredOldDbm = h.getDbm();
    expect(restoredOldDbm.db.open).toBe(true);
    expect(restoredOldDbm.dbPath).toBe(path.join(wsCur.workspaceDir, 'academic.sqlite'));
    const names = (restoredOldDbm.db.prepare('SELECT display_name FROM student ORDER BY id').all() as Array<{ display_name: string }>).map((r) => r.display_name);
    expect(names).toEqual(['原库学生甲', '原库学生乙']);
    expect(restoredOldDbm.getDataRevision()).toBe(42);
    expect(tableCount(restoredOldDbm.db, 'score_fact')).toBe(2);
    expect((restoredOldDbm.db.prepare("SELECT points_u FROM score_fact WHERE id='sf-normal'").get() as { points_u: number }).points_u).toBe(920000);
    expect(restoredOldDbm.db.pragma('foreign_key_check')).toEqual([]);
    expect(fs.existsSync(`${wsCur.workspaceDir}.old-${Date.now()}`)).toBe(false);
  });

  it('recoverRestoreJournal 处理中途崩溃回退、COMMITTED 清理、损坏 JSON，并由 WorkspaceManager 启动自动调用', async () => {
    // 1. Mid-state crash rollback via recoverRestoreJournal directly.
    const curRoot = path.join(tmp, 'crash-ws');
    const ws = seedWorkspace(curRoot, 'current');
    const dbPath = path.join(ws.workspaceDir, 'academic.sqlite');
    ws.dbm.close();
    closeTracked(ws.dbm);

    const oldDir = `${ws.workspaceDir}.old-111`;
    fs.renameSync(ws.workspaceDir, oldDir);
    // Simulate new dir already moved into currentDir.
    fs.cpSync(oldDir, ws.workspaceDir, { recursive: true });
    const preparedDir = path.join(curRoot, '.prepared-fake');
    fs.mkdirSync(preparedDir, { recursive: true });
    const journalPath = path.join(curRoot, 'restore-journal.json');
    fs.writeFileSync(journalPath, JSON.stringify({
      version: 1, state: 'NEW_RENAMING', currentDir: ws.workspaceDir, oldDir, preparedDir, startedAt: new Date().toISOString()
    }));

    const rec = await recoverRestoreJournal(journalPath);
    expect(rec).toMatchObject({ recovered: true, action: 'ROLLED_BACK_TO_OLD' });
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.existsSync(oldDir)).toBe(false);
    const reopened = track(new DatabaseManager(dbPath, ws.workspaceId));
    expect(tableCount(reopened.db, 'student')).toBe(2);

    // 2. COMMITTED journal cleaned without touching new DB.
    fs.writeFileSync(journalPath, JSON.stringify({
      version: 1, state: 'COMMITTED', currentDir: ws.workspaceDir, oldDir: `${ws.workspaceDir}.old-222`, preparedDir, startedAt: new Date().toISOString()
    }));
    closeTracked(reopened);
    const rec2 = await recoverRestoreJournal(journalPath);
    expect(rec2).toMatchObject({ recovered: true, action: 'CLEANED_COMMITTED' });
    expect(fs.existsSync(journalPath)).toBe(false);

    // 3. Corrupt journal renamed to .corrupt-*.
    fs.writeFileSync(journalPath, '{not-json');
    const rec3 = await recoverRestoreJournal(journalPath);
    expect(rec3.recovered).toBe(false);
    expect(fs.readdirSync(curRoot).some((n) => n.startsWith('restore-journal.json.corrupt-'))).toBe(true);

    // 4. WorkspaceManager.initialize picks up <userDataDir>/restore-journal.json before opening workspace.
    const userDataDir = path.join(tmp, 'ud-crash');
    const wsRoot = path.join(userDataDir, 'workspaces');
    fs.mkdirSync(wsRoot, { recursive: true });
    const managedWsId = 'ws-crash-managed-01';
    const managedDir = path.join(wsRoot, managedWsId);
    const origDirForOld = path.join(tmp, 'orig-managed-src');
    const srcSeed = seedWorkspace(origDirForOld, 'm');
    closeTracked(srcSeed.dbm);
    fs.cpSync(srcSeed.workspaceDir, `${managedDir}.old-seed`, { recursive: true });
    const managedOldDir = `${managedDir}.old-999`;
    fs.renameSync(`${managedDir}.old-seed`, managedOldDir);
    fs.cpSync(managedOldDir, managedDir, { recursive: true });

    fs.writeFileSync(path.join(userDataDir, 'restore-journal.json'), JSON.stringify({
      version: 1,
      state: 'REOPENING',
      currentDir: managedDir,
      oldDir: managedOldDir,
      preparedDir: path.join(wsRoot, '.prepared-crash'),
      startedAt: new Date().toISOString()
    }), 'utf8');

    const wm = new WorkspaceManager(userDataDir, { workspaceId: managedWsId });
    const init = await wm.initialize();
    expect(init.recoveredRestore).toMatchObject({ recovered: true, action: 'ROLLED_BACK_TO_OLD' });
    expect(fs.existsSync(path.join(userDataDir, 'restore-journal.json'))).toBe(false);
    const dbm = track(new DatabaseManager(init.dbPath, init.workspaceId));
    expect(tableCount(dbm.db, 'student')).toBe(2);
    wm.release();

    await expect(recoverRestoreJournal(path.join(tmp, 'does-not-exist.json'))).resolves.toEqual({ recovered: false, action: 'NONE' });
  });

  it('regression: restore NEW_WORKSPACE without explicit targetWorkspaceId aligns workspace_meta and works with getMeta/transact', async () => {
    const src = seedWorkspace(tmp, 'srcDefaultRestore');
    const res = await createStudyBackup({
      workspaceDir: src.workspaceDir,
      targetPath: path.join(tmp, 'default-restore.studybackup'),
      appVersion: '1.0.1',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: src.workspaceId,
      options: { includeConversations: false, includeReports: false },
      createOnlineSnapshot: onlineSnapshotOf(src.dbm)
    });
    const prev = await previewWithIso(res.targetPath);
    // Production AppRuntime calls without targetWorkspaceId (auto-generated new workspace UUID).
    const restored = await executeRestoreToNewWorkspace(prev.previewToken, path.join(tmp, 'default-restored-root'));
    expect(restored.workspaceId).not.toBe(src.workspaceId);

    const newDbm = track(new DatabaseManager(restored.dbPath, restored.workspaceId));
    const meta = newDbm.getMeta();
    expect(meta.workspaceId).toBe(restored.workspaceId);
    expect(meta.dataRevision).toBe(src.revision);
    expect(newDbm.getDataRevision()).toBe(src.revision);

    const firstStudentId = (newDbm.db.prepare('SELECT id FROM student LIMIT 1').get() as { id: string }).id;
    const nextRev = newDbm.transact(src.revision, 'MANUAL', '恢复后写入验证', (tc) => {
      const ts = new Date().toISOString();
      const row = { id: 'note_post_restore_1', student_id: firstStudentId, kind: 'TEST', text: '恢复后可写', author_label: '测试', created_at: ts, updated_at: ts, revision: tc.nextRevision };
      tc.insertRow('student_note', row);
      tc.record({ entityType: 'student_note', entityId: row.id, operation: 'INSERT', before: null, after: row });
      return tc.nextRevision;
    });
    expect(newDbm.getDataRevision()).toBe(src.revision + 1);
    void nextRev;
    expect(newDbm.db.prepare('SELECT text FROM student_note WHERE id=?').get('note_post_restore_1')).toEqual({ text: '恢复后可写' });
    // Source workspace_meta.workspace_id must remain unchanged.
    expect(src.dbm.getMeta().workspaceId).toBe(src.workspaceId);
  });
});
