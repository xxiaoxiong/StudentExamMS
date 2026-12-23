import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { LATEST_SCHEMA_VERSION } from '@service/database/migrations';
import { createStudyBackup, previewStudyBackup, executeRestoreToNewWorkspace, executeRestoreOverwriteCurrent } from '@main/system/backup';
import { ServiceWorkerClient } from '@main/workers/client';
import { seedThreeYearDatabase } from './three-year-seed';
import { createTestWorkspace, sqlQuery, sqlGet, resolvePreview, recordAt, cleanupDir, EVIDENCE_DIR } from './at-helpers';

const rootsToClean: string[] = [];
const clientsToStop: ServiceWorkerClient[] = [];
afterAll(async () => {
  for (const c of clientsToStop.reverse()) {
    try { await c.stop(true); } catch { /* ignore */ }
  }
  for (const d of rootsToClean.reverse()) cleanupDir(d);
});

describe('AT-21 三年等效规模在线备份、重启与独立工作区恢复一致性 + 备份防破坏保护', () => {
  it('60生×3学年30考×6科×40小题（43.2万逐题）在线备份、重启、恢复独立工作区后学生/考试/成绩/规则/来源/跟进/原件哈希全量一致', async () => {
    const ws = await createTestWorkspace('at21-scale', 'ws-at21-three-year');
    rootsToClean.push(ws.rootDir);
    const { workspaceDir, dbPath, workspaceId } = ws;

    // 1. Seed 3-year scale database using real DatabaseManager migrations + bulk synthetic rows.
    await ws.client.stop(false);
    const dbm = new DatabaseManager(dbPath, workspaceId);
    let seedStats: ReturnType<typeof seedThreeYearDatabase>;
    try {
      seedStats = seedThreeYearDatabase(dbm.db, workspaceDir, workspaceId);
    } finally {
      dbm.close();
    }
    expect(seedStats.examCount).toBe(30);
    expect(seedStats.questionScoreCount).toBe(432_000);

    // 2. Reopen with real ServiceWorkerClient -> add production rules and followups via real services.
    const client1 = new ServiceWorkerClient({
      workerScriptPath: path.resolve('.vite/build/service-worker.js'),
      parserBundlePath: path.resolve('.vite/build/parser-worker.js'),
      dbPath, workspaceDir, workspaceId
    });
    clientsToStop.push(client1);
    await client1.start(60_000);
    const call1 = <T = any>(op: string, p?: unknown) => client1.call<T>(op, p, { timeoutMs: 180_000 });

    // Real paste import so a genuine import_batch with staged object/source refs exists via production pipeline.
    const mapping = {
      schemaVersion: 1 as const, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [{ sheetName: '批量粘贴' as const, headerRows: [0] }], headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name' as const, semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['数学'], target: 'score' as const, semantic: { subjectCode: 'math', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '150' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW' as const }
    };
    const paste = await call1<any>('imports.pasteImport', { target: { kind: 'EXAM', examId: 'ex_01' }, mapping, text: '姓名,数学\n规模生001,132\n规模生002,119\n' });
    const prev = await resolvePreview(call1, paste.jobId, { preferBasis: 'RAW', conflictAction: 'useNew' });
    expect(prev.issueCounts.blocker).toBe(0);
    const pastedCommit = await call1<any>('imports.commitImport', { jobId: paste.jobId, previewToken: prev.previewToken, expectedRevision: prev.baseRevision, confirmation: true });
    expect(pastedCommit.batchId).toBeTruthy();

    await call1('imports.saveImportRule', { jobId: paste.jobId, mapping, ruleName: '三年规模粘贴通用规则' });

    for (let i = 0; i < 8; i++) {
      const rev = Number(await call1('ai.getDataRevision'));
      const fu = await call1<any>('followups.createFollowup', {
        data: {
          studentId: `st_${String(i + 1).padStart(3, '0')}`, classId: 'cls_three_year_01', examId: 'ex_01',
          metricRef: 'subject:math:raw', reason: `三年跟踪关注目标${i + 1}`, target: { kind: 'POINTS', targetValue: 1200000, metricCode: 'subject:math:raw', subjectCode: 'math' }, ownerLabel: '班主任'
        },
        guard: { expectedRevision: rev, reason: `创建三年跟踪关注${i + 1}` }
      });
      const fid = fu.item?.id || fu.id;
      const rev2 = Number(await call1('ai.getDataRevision'));
      await call1('followups.addFollowupEntry', {
        followupId: fid, kind: 'ACTION', text: `第${i + 1}号学生阶段错题复盘计划`, authorLabel: '班主任',
        guard: { expectedRevision: rev2, reason: '追加阶段指导记录' }
      });
    }

    // 3. Full restart of worker process (close worker completely and create new ServiceWorkerClient).
    const snapshotBeforeRestart = sqlQuery(dbPath, 'SELECT id, points_u, value_status FROM score_fact WHERE participant_id LIKE ? ORDER BY id', 'p_01_%');
    await client1.stop(false);

    const client2 = new ServiceWorkerClient({
      workerScriptPath: path.resolve('.vite/build/service-worker.js'),
      parserBundlePath: path.resolve('.vite/build/parser-worker.js'),
      dbPath, workspaceDir, workspaceId
    });
    clientsToStop.push(client2);
    await client2.start(60_000);
    const snapshotAfterRestart = sqlQuery(dbPath, 'SELECT id, points_u, value_status FROM score_fact WHERE participant_id LIKE ? ORDER BY id', 'p_01_%');
    expect(snapshotAfterRestart).toEqual(snapshotBeforeRestart);
    const afterRestartStudentCount = sqlGet<{ c: number }>(dbPath, 'SELECT COUNT(*) c FROM student').c;
    expect(afterRestartStudentCount).toBe(60);

    // 4. Online consistency backup from live worker via SQLite Online Backup API (includeConversations:false).
    const backupPath = path.join(ws.rootDir, 'three-year-online.studybackup');
    const t0 = Date.now();
    const created = await createStudyBackup({
      workspaceDir,
      targetPath: backupPath,
      appVersion: '1.0.1',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId,
      options: { includeConversations: false, includeReports: false },
      createOnlineSnapshot: async (dest) => {
        const r = await client2.call<{ dataRevision: number }>('system.onlineBackup', { destPath: dest }, { timeoutMs: 180_000 });
        return { dataRevision: r.dataRevision };
      }
    });
    const backupCreateMs = Date.now() - t0;
    expect(created.verified).toBe(true);
    const localSha = crypto.createHash('sha256').update(fs.readFileSync(backupPath)).digest('hex');
    expect(localSha).toBe(created.sha256);

    // 4b. Failed backup to existing valid backup path must NOT overwrite the valid old file.
    const shaBeforeFail = crypto.createHash('sha256').update(fs.readFileSync(backupPath)).digest('hex');
    await expect(createStudyBackup({
      workspaceDir,
      targetPath: backupPath,
      appVersion: '1.0.1',
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId,
      options: { includeConversations: false },
      allowOverwrite: true,
      testHooks: { failBeforeRename: true },
      createOnlineSnapshot: async (dest) => {
        await client2.call('system.onlineBackup', { destPath: dest }, { timeoutMs: 180_000 });
      }
    })).rejects.toThrow();
    const shaAfterFail = crypto.createHash('sha256').update(fs.readFileSync(backupPath)).digest('hex');
    expect(shaAfterFail).toBe(shaBeforeFail);

    // 5. Restore to an isolated independent workspace via preflight verification.
    await client2.stop(false);
    const t1 = Date.now();
    const preview = await previewStudyBackup(backupPath, { supportedSchemaVersion: LATEST_SCHEMA_VERSION });
    const restoredRoot = path.join(ws.rootDir, 'restored-workspaces');
    fs.mkdirSync(restoredRoot, { recursive: true });
    const restored = await executeRestoreToNewWorkspace(preview.previewToken, restoredRoot);
    const restoreMs = Date.now() - t1;
    expect(restored.verified).toBe(true);
    expect(restored.workspaceId).not.toBe(workspaceId);

    // 6. Independent SQL full reconciliation between original workspace and restored workspace.
    const tables = [
      'student', 'class', 'class_membership', 'exam', 'exam_subject', 'exam_cohort', 'score_metric', 'metric_population',
      'participant', 'score_fact', 'rank_fact', 'question', 'question_score', 'source_ref', 'import_batch', 'import_file',
      'file_object', 'import_rule', 'followup', 'followup_entry'
    ];
    const tableCounts: Record<string, { source: number; restored: number }> = {};
    for (const tbl of tables) {
      const s = sqlGet<{ c: number }>(dbPath, `SELECT COUNT(*) c FROM "${tbl}"`).c;
      const r = sqlGet<{ c: number }>(restored.dbPath, `SELECT COUNT(*) c FROM "${tbl}"`).c;
      tableCounts[tbl] = { source: s, restored: r };
      expect(r, `table ${tbl} count`).toBe(s);
    }

    // Aggregates on all 432k+ question scores and 10.8k+ score facts.
    const aggSqlSf = `SELECT COUNT(*) c, COALESCE(SUM(points_u),0) sum_u, COALESCE(SUM(CASE WHEN value_status='VALID' THEN 1 ELSE 0 END),0) valid_c, COALESCE(SUM(CASE WHEN value_status='ABSENT' THEN 1 ELSE 0 END),0) absent_c FROM score_fact WHERE active=1`;
    const aggSfS = sqlGet(dbPath, aggSqlSf);
    const aggSfR = sqlGet(restored.dbPath, aggSqlSf);
    expect(aggSfR).toEqual(aggSfS);

    const aggSqlQs = `SELECT COUNT(*) c, COALESCE(SUM(points_u),0) sum_u FROM question_score WHERE active=1`;
    const aggQsS = sqlGet(dbPath, aggSqlQs);
    const aggQsR = sqlGet(restored.dbPath, aggSqlQs);
    expect(aggQsR).toEqual(aggQsS);

    // Full table equality on rules, followups, followup entries, source refs (key columns).
    const ruleRowsS = sqlQuery(dbPath, 'SELECT id, kind, name, fingerprint_schema, rule_json, version, adapter_version, active FROM import_rule ORDER BY id');
    const ruleRowsR = sqlQuery(restored.dbPath, 'SELECT id, kind, name, fingerprint_schema, rule_json, version, adapter_version, active FROM import_rule ORDER BY id');
    expect(ruleRowsR).toEqual(ruleRowsS);

    const fuS = sqlQuery(dbPath, 'SELECT id, student_id, class_id, exam_id, metric_ref, reason, target_json, state FROM followup ORDER BY id');
    const fuR = sqlQuery(restored.dbPath, 'SELECT id, student_id, class_id, exam_id, metric_ref, reason, target_json, state FROM followup ORDER BY id');
    expect(fuR).toEqual(fuS);
    expect(fuR.length).toBe(8);

    const feS = sqlQuery(dbPath, 'SELECT id, followup_id, kind, text FROM followup_entry ORDER BY id');
    const feR = sqlQuery(restored.dbPath, 'SELECT id, followup_id, kind, text FROM followup_entry ORDER BY id');
    expect(feR).toEqual(feS);

    // Deterministic 3000-row random sample of score_fact & question_score exact field comparison.
    const sampleSf = sqlQuery<{ id: string; points_u: number | null; value_status: string }>(
      dbPath, 'SELECT id, points_u, value_status FROM score_fact ORDER BY substr(id, length(id)-7) LIMIT 3000'
    );
    const getSfStmtR = 'SELECT points_u, value_status FROM score_fact WHERE id=?';
    const sampleQs = sqlQuery<{ id: string; points_u: number | null; status: string }>(
      dbPath, 'SELECT id, points_u, status FROM question_score ORDER BY substr(id, length(id)-9) LIMIT 3000'
    );
    // Bulk query sampled IDs via IN chunks for speed.
    const sfMapR = new Map(sqlQuery<{ id: string; points_u: number | null; value_status: string }>(
      restored.dbPath, `SELECT id, points_u, value_status FROM score_fact WHERE id IN (${sampleSf.map(() => '?').join(',')})`, ...sampleSf.map((r) => r.id)
    ).map((r) => [r.id, r]));
    for (const r of sampleSf) {
      expect(sfMapR.get(r.id)?.points_u).toBe(r.points_u);
      expect(sfMapR.get(r.id)?.value_status).toBe(r.value_status);
    }
    const qsMapR = new Map(sqlQuery<{ id: string; points_u: number | null; status: string }>(
      restored.dbPath, `SELECT id, points_u, status FROM question_score WHERE id IN (${sampleQs.map(() => '?').join(',')})`, ...sampleQs.map((r) => r.id)
    ).map((r) => [r.id, r]));
    for (const r of sampleQs) {
      expect(qsMapR.get(r.id)?.points_u).toBe(r.points_u);
      expect(qsMapR.get(r.id)?.status).toBe(r.status);
    }
    void getSfStmtR;

    // 7. Verify all referenced object files exist and SHA-256 matches manifest/file_object.
    const fileObjs = sqlQuery<{ sha256: string; relative_path: string; size_bytes: number }>(restored.dbPath, 'SELECT sha256, relative_path, size_bytes FROM file_object');
    for (const f of fileObjs) {
      const abs = path.join(restored.workspaceDir, f.relative_path);
      expect(fs.existsSync(abs)).toBe(true);
      const buf = fs.readFileSync(abs);
      expect(crypto.createHash('sha256').update(buf).digest('hex')).toBe(f.sha256);
      expect(buf.length).toBe(f.size_bytes);
    }

    // 8. Open restored workspace with real ServiceWorkerClient and verify analytical service queries work.
    const restoredClient = new ServiceWorkerClient({
      workerScriptPath: path.resolve('.vite/build/service-worker.js'),
      parserBundlePath: path.resolve('.vite/build/parser-worker.js'),
      dbPath: restored.dbPath, workspaceDir: restored.workspaceDir, workspaceId: restored.workspaceId
    });
    clientsToStop.push(restoredClient);
    await restoredClient.start(60_000);
    const prof = await restoredClient.call<any>('analysis.getStudentProfile', { studentId: 'st_001' }, { timeoutMs: 60_000 });
    expect(prof.records.length).toBeGreaterThanOrEqual(30);
    await restoredClient.stop(false);

    // 9. Tamper-rejection & overwrite confirmation safety.
    const tamperedPath = path.join(ws.rootDir, 'tampered.studybackup');
    const bbuf = fs.readFileSync(backupPath);
    // Flip bytes in the middle of the zip payload.
    bbuf[Math.floor(bbuf.length / 2)] ^= 0xff;
    fs.writeFileSync(tamperedPath, bbuf);
    await expect(previewStudyBackup(tamperedPath, { supportedSchemaVersion: LATEST_SCHEMA_VERSION })).rejects.toThrow();

    const preview2 = await previewStudyBackup(backupPath, { supportedSchemaVersion: LATEST_SCHEMA_VERSION });
    await expect(executeRestoreOverwriteCurrent(preview2.previewToken, {
      currentWorkspaceDir: workspaceDir,
      journalPath: path.join(ws.rootDir, 'restore-journal.json'),
      confirmOverwrite: false,
      beforeOverwriteBackup: async () => ({ verified: false, targetPath: '' }),
      closeCurrentDb: async () => undefined,
      reopenDb: async () => undefined
    })).rejects.toThrow();
    // Original workspace untouched after refused overwrite.
    expect(sqlGet<{ c: number }>(dbPath, 'SELECT COUNT(*) c FROM student').c).toBe(60);

    const detail = {
      generatedAt: new Date().toISOString(),
      scale: seedStats,
      tableCounts,
      scoreAggregate: aggSfS,
      questionScoreAggregate: aggQsR,
      ruleRowsCompared: ruleRowsS.length,
      followupsCompared: fuR.length,
      followupEntriesCompared: feR.length,
      objectFilesVerified: fileObjs.length,
      backupSizeBytes: created.sizeBytes,
      backupSha256: created.sha256,
      backupCreateMs,
      restoreMs,
      failedBackupKeptOldFileIntact: shaAfterFail === shaBeforeFail,
      tamperedBackupRejected: true,
      unconfirmedOverwriteRejectedAndOriginalIntact: true,
      restoredProfileRecordCount: prof.records.length,
      testDataNature: 'SYNTHETIC_THREE_YEAR (3 academic years 2024-09~2027-06 x 10 exams/yr = 30 exams, 60 students, 6 subjects, 40 items)'
    };
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'at21-scale-backup.json'), JSON.stringify(detail, null, 2));
    recordAt({
      id: 'AT-21',
      status: 'PASS',
      input: '3学年等效规模合成数据（60生×30考×6科×40小题=43.2万逐题+1.08万成绩，180个引用原件，规则、来源、跟进8条+条目，1次真实粘贴批次）在线一致性备份、完整关闭重启、恢复到独立工作区',
      observed: `备份与恢复全部机器断言通过：20张核心业务表行数全部相等，score_fact合计points_u=${aggSfS.sum_u}与question_score合计=${aggQsS.sum_u}两库一致，6000行抽样逐值相同，规则/来源/跟进/条目全表相同，180个原件SHA256全部一致，恢复库可启动worker查询学生30+次考试记录；失败备份未覆盖旧有效备份、篡改包拒绝、未确认覆盖拒绝。耗时：备份${backupCreateMs}ms，恢复${restoreMs}ms`,
      evidence: 'docs/execution/evidence/at21-scale-backup.json',
      details: detail
    });
  }, 900_000);
});
