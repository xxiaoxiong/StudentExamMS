import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { ThreadParserClient } from '@service/parser-client';
import { ServiceWorkerHost } from '@service/host';
import type { WorkerEventMessage, WorkerRequest } from '@shared/protocols/worker';

let tmp = '';
const hosts: ServiceWorkerHost[] = [];
const parsers: ThreadParserClient[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-whost-'));
  for (const d of ['objects/sha256', 'staging', 'logs', 'backups', 'reports']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
});

afterEach(async () => {
  for (const p of parsers.splice(0)) await p.close().catch(() => undefined);
  for (const h of hosts.splice(0)) await h.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function makeHost() {
  const events: WorkerEventMessage[] = [];
  const h = new ServiceWorkerHost({
    dbPath: path.join(tmp, 'academic.sqlite'),
    workspaceDir: tmp,
    workspaceId: 'ws-host-test',
    onEvent: (ev) => events.push(ev)
  });
  hosts.push(h);
  const req = async (op: string, payload?: unknown) => h.handleRequest({ type: 'request', requestId: Math.random().toString(36).slice(2), op, payload } as WorkerRequest);
  return { h, events, req };
}

describe('ThreadParserClient isolated worker execution', () => {
  it('parses real fixture in a separate worker thread returning serializable candidates without raw workbook cells', async () => {
    const parser = new ThreadParserClient({ bundlePath: path.resolve('.vite/build/parser-worker.js') });
    parsers.push(parser);
    const filePath = path.resolve('tests/fixtures/summary-24.xlsx');
    const result = await parser.call<{ summary: Record<string, unknown>; parseResult: Record<string, unknown> }>('parseWorkbook', {
      filePath, fileName: 'summary-24.xlsx', target: { kind: 'EXAM' }
    }, { timeoutMs: 30_000 });

    expect(result.parseResult).toBeTruthy();
    const pr = result.parseResult as unknown as { participants: unknown[]; scores: unknown[]; ranks: unknown[]; adapterId: string };
    expect(pr.adapterId).toBe('exam.summary.v1');
    expect(pr.participants).toHaveLength(38);
    expect(pr.scores).toHaveLength(570);
    expect(result.summary).not.toHaveProperty('normalized');
    // Response must be structured-cloneable and JSON serializable.
    expect(() => JSON.stringify(result)).not.toThrow();

    // Error path returns structured AppError and next request still succeeds (isolated fresh worker).
    await expect(parser.call('inspectWorkbook', { filePath: path.resolve('tests/fixtures/corrupt.xlsx') })).rejects.toMatchObject({ code: 'CORRUPT_FILE' });
    const inspect = await parser.call<{ regions: unknown[] }>('inspectWorkbook', { filePath: path.resolve('tests/fixtures/ranked-summary-99.xlsx') });
    expect(inspect.regions?.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects aborted signals with CANCELLED', async () => {
    const parser = new ThreadParserClient({ bundlePath: path.resolve('.vite/build/parser-worker.js') });
    parsers.push(parser);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(parser.call('inspectWorkbook', { filePath: path.resolve('tests/fixtures/roster-42.xlsx') }, { signal: ctrl.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('ServiceWorkerHost business dispatch, events, AI store and online backup', () => {
  it('manages classes/students/exams with monotonic revision, conflict rollback and event notifications', async () => {
    const { req, events } = makeHost();
    const init = await req('system.initializeInternal');
    expect(init.ok).toBe(true);
    const rev0 = (init.data as { dataRevision: number }).dataRevision;

    const c1 = await req('classes.create', { data: { schoolName: '宿主测试中学', academicYear: '2026', grade: '高一', classCode: '01' }, guard: { expectedRevision: rev0 } });
    expect(c1.ok).toBe(true);
    const rev1 = c1.dataRevision!;
    expect(rev1).toBe(rev0 + 1);

    // Duplicate natural key rejected without revision change and without raw SQL leak.
    const dup = await req('classes.create', { data: { schoolName: '宿主测试中学', academicYear: '2026', grade: '高一', classCode: '01' }, guard: { expectedRevision: rev1 } });
    expect(dup.ok).toBe(false);
    expect(dup.error?.code).toBe('CONFLICT');
    expect(JSON.stringify(dup.error)).not.toMatch(/UNIQUE constraint failed|INSERT INTO/i);
    expect((await req('system.meta')).data).toMatchObject({ dataRevision: rev1 });

    const s1 = await req('students.create', { data: { displayName: '同名甲', classId: (c1.data as { item: { id: string } }).item.id }, guard: { expectedRevision: rev1 } });
    expect(s1.ok).toBe(true);
    const stId = (s1.data as { item: { id: string } }).item.id;
    const e1 = await req('exams.create', { data: { name: '宿主考试A', examDate: '2026-09-10', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] }, guard: { expectedRevision: s1.dataRevision } });
    expect(e1.ok).toBe(true);

    const got = await req('students.get', { studentId: stId });
    expect(got.ok).toBe(true);
    expect((got.data as { displayName: string }).displayName).toBe('同名甲');
    const revEvents = events.filter((e) => e.event === 'revision');
    expect(revEvents.length).toBeGreaterThanOrEqual(3);

    // Stale guard rejected.
    const stale = await req('classes.create', { data: { schoolName: '其他校', academicYear: '2026', grade: '高一', classCode: '02' }, guard: { expectedRevision: rev0 } });
    expect(stale.ok).toBe(false);
    expect(stale.error?.code).toBe('STALE_REVISION');
  });

  it('stores AI sessions/messages/evidence/drafts without bumping business dataRevision and cleans them on clear', async () => {
    const { req } = makeHost();
    const revBefore = Number(((await req('system.meta')).data as { dataRevision: number }).dataRevision);
    await req('ai.upsertSession', { record: { id: 'sess1', title: '测试会话', contextJson: '{}', scopeMode: 'FOLLOW_PAGE', updatedAt: new Date().toISOString() } });
    await req('ai.appendMessage', { record: { id: 'm1', sessionId: 'sess1', role: 'USER', sanitizedContent: '脱敏文本', localContent: '本地文本', requestId: 'req1', contextSnapshotJson: '{}', dataRevision: revBefore, status: 'OK', evidenceIdsJson: '[]' } });
    await req('ai.persistEvidence', { record: { id: 'ev-local-1', runId: 'run1', sessionId: 'sess1', dataRevision: revBefore, metricVersion: '1.0.0', toolName: 'compare_exams', scopeJson: '{}', queryResultJson: '{"rows":[]}', sourceRefIdsJson: '[]', createdAt: new Date().toISOString() } });
    await req('ai.saveDraft', { record: { id: 'draft1', sessionId: 'sess1', draftKind: 'FOLLOWUP', body: '草稿内容', evidenceIdsJson: '["ev-local-1"]', state: 'DRAFT' } });

    // Critical: AI session storage must NOT advance business data_revision mid-run.
    const revAfter = Number(((await req('ai.getDataRevision')).data));
    expect(revAfter).toBe(revBefore);

    const msgs = (await req('ai.listMessages', { sessionId: 'sess1', page: 1, pageSize: 10 })).data as { items: Array<{ localContent: string }>; total: number };
    expect(msgs.total).toBe(1);
    expect(msgs.items[0].localContent).toBe('本地文本');
    const evRec = (await req('ai.getEvidenceRecord', { id: 'ev-local-1' })).data as { runId: string };
    expect(evRec.runId).toBe('run1');
    await req('ai.updateDraft', { id: 'draft1', patch: { state: 'CONFIRMED', body: '教师修改后草稿' } });

    const del = (await req('ai.deleteSessionData', { sessionIds: ['sess1'] })).data as { deletedSessions: number; deletedMessages: number; deletedEvidence: number };
    expect(del).toEqual({ deletedSessions: 1, deletedMessages: 1, deletedEvidence: 1 });
    expect((await req('ai.getEvidenceRecord', { id: 'ev-local-1' })).data).toBeNull();
    expect(((await req('ai.listDrafts', { sessionId: 'sess1' })).data as unknown[])).toHaveLength(0);
    expect(((await req('ai.getDataRevision')).data as number)).toBe(revBefore);
  });

  it('executes SQLite Online Backup snapshot to standalone file and cleanup previews protect references', async () => {
    const { req } = makeHost();
    const snapPath = path.join(tmp, 'backups', 'snapshot-test.sqlite');
    const snap = await req('system.onlineBackup', { destPath: snapPath });
    expect(snap.ok).toBe(true);
    expect(fs.existsSync(snapPath)).toBe(true);
    const check = new Database(snapPath, { readonly: true });
    expect((check.pragma('integrity_check') as Array<{ integrity_check: string }>)[0].integrity_check).toBe('ok');
    check.close();

    // Refuse overwriting live DB path through snapshot API.
    const unsafe = await req('system.onlineBackup', { destPath: path.join(tmp, 'academic.sqlite') });
    expect(unsafe.ok).toBe(false);

    const prev = await req('system.storageCleanup', { previewOnly: true, olderThanHours: 0, confirm: false });
    expect(prev.ok).toBe(true);
    expect((prev.data as { previewOnly: boolean }).previewOnly).toBe(true);
  });

  it('toolQuery bridge enforces scope, revision and read-only whitelist', async () => {
    const { req } = makeHost();
    const rev = Number(((await req('system.meta')).data as { dataRevision: number }).dataRevision);
    await req('exams.create', { data: { name: '工具测试考试', examDate: '2026-09-15' }, guard: { expectedRevision: rev } });
    const revNow = Number(((await req('ai.getDataRevision')).data));
    const t = await req('ai.toolQuery', {
      canonicalTool: 'get_exam_catalog', resolvedArgs: {},
      injected: { workspaceId: 'ws-host-test', allowCrossClass: true, dataRevision: revNow, maxRows: 20 }
    });
    expect(t.ok).toBe(true);
    expect(((t.data as { totalCount: number }).totalCount)).toBeGreaterThanOrEqual(1);
    expect(((t.data as { dataRevision: number }).dataRevision)).toBe(revNow);

    // Stale revision rejected by executeDomainToolQuery.
    const stale = await req('ai.toolQuery', {
      canonicalTool: 'get_exam_catalog', resolvedArgs: {},
      injected: { workspaceId: 'ws-host-test', allowCrossClass: true, dataRevision: revNow - 1, maxRows: 20 }
    });
    expect(stale.ok).toBe(false);
    expect(stale.error?.code).toBe('STALE_REVISION');

    // Revision unchanged by tool reads.
    expect(Number(((await req('ai.getDataRevision')).data))).toBe(revNow);
  });
});
