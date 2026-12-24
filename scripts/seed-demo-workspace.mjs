// Seeds the packaged StudyTrack app with pure-synthetic demo data through the REAL business flow:
// roster -> E1 (24-col scores) -> E1 questions -> E2 (99-col ranked) -> E2 questions -> E3 (24-col) -> E3 questions
// -> math-only exam -> confirmed history tags -> followups/review -> AI local deterministic sessions -> LangGraph
// diagnostic drafts -> report exports. Leaves data in the app's default userData (or --user-data <dir>).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron } from '@playwright/test';

const ROOT = process.cwd();
const RAW = path.join(ROOT, 'demo-data', 'raw');
const EXPORTS = path.join(ROOT, 'demo-data', 'exports');
const SHOTS = path.join(ROOT, 'demo-data', 'screenshots');
fs.mkdirSync(EXPORTS, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

const args = process.argv.slice(2);
const userDataArgIdx = args.indexOf('--user-data');
const customUserData = userDataArgIdx >= 0 ? args[userDataArgIdx + 1] : null;
const defaultUserData = process.platform === 'win32'
  ? path.join(os.homedir(), 'AppData', 'Roaming', 'study-track')
  : path.join(os.homedir(), '.config', 'study-track');
const userDataDir = customUserData ? path.resolve(customUserData) : defaultUserData;
const exePath = path.resolve(ROOT, 'out/study-track-win32-x64/study-track.exe');
if (!fs.existsSync(exePath)) throw new Error(`未找到打包程序：${exePath}（请先 npm run package）`);

const SCHOOL = '启明实验中学';
const ACADEMIC_YEAR = '2026-2027';
const GRADE = '高二';
const CLASS_CODE = '03';
const CLASS_NAME = '高二3班';
const rawFile = (name) => path.join(RAW, name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' };
if (customUserData) env.STUDYTRACK_USER_DATA = userDataDir;
else delete env.STUDYTRACK_USER_DATA;

const app = await _electron.launch({ executablePath: exePath, env, timeout: 60_000 });
const page = await app.firstWindow({ timeout: 60_000 });
await page.waitForLoadState('domcontentloaded');
await page.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });

// Intercept native dialogs in the main process (same mechanism as E2E helpers; no product debug IPC).
await app.evaluate(({ dialog }) => {
  const g = globalThis;
  g.__demoDialogQueue = [];
  dialog.showOpenDialog = (async () => {
    const q = g.__demoDialogQueue;
    const item = q.find((x) => x.kind === 'open');
    if (item) { q.splice(q.indexOf(item), 1); return item.value; }
    return { canceled: true, filePaths: [] };
  });
  dialog.showSaveDialog = (async () => {
    const q = g.__demoDialogQueue;
    const item = q.find((x) => x.kind === 'save');
    if (item) { q.splice(q.indexOf(item), 1); return item.value; }
    return { canceled: true };
  });
});

async function queueSaveDialog(filePath) {
  await app.evaluate((_electron, fp) => {
    globalThis.__demoDialogQueue.push({ kind: 'save', value: fp ? { canceled: false, filePath: fp } : { canceled: true } });
  }, filePath);
}

async function api(pathStr, arg = {}) {
  const res = await page.evaluate(async (p) => {
    const fn = p.path.split('.').reduce((o, k) => (o ? o[k] : undefined), window.studyAPI);
    if (typeof fn !== 'function') return { ok: false, error: { code: 'NO_API', message: `missing ${p.path}` } };
    try {
      return await fn(p.arg);
    } catch (e) {
      return { ok: false, error: { code: 'THROW', message: String(e && e.message ? e.message : e) } };
    }
  }, { path: pathStr, arg });
  if (!res || res.ok === false) throw new Error(`${pathStr} 失败: ${res?.error?.code || 'UNKNOWN'} ${res?.error?.message || ''}`);
  return res.data;
}

async function currentRevision() {
  const info = await api('system.getStorageInfo');
  return Number(info?.summary?.dataRevision ?? 0);
}

async function wguard(reason) {
  return { expectedRevision: await currentRevision(), reason };
}

async function resolveAndCommit(jobId, label) {
  const preview = await page.evaluate(async ({ jid, tag }) => {
    const unwrap = (r) => {
      if (!r || r.ok === false) throw new Error(`${r?.error?.code || 'UNKNOWN'}: ${r?.error?.message || `${tag} IPC失败`}`);
      return r.data;
    };
    const tryResolve = async (resolutions) => {
      try { await window.studyAPI.imports.resolve({ jobId: jid, resolutions }); } catch { /* group may not apply */ }
    };
    let preview = null;
    for (let round = 0; round < 16; round++) {
      preview = unwrap(await window.studyAPI.imports.preview({ jobId: jid }));
      if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) return preview;
      await tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: `${tag}：确认原始分口径` }]);
      await tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: `${tag}：确认唯一候选身份关联` }]);
      await tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: `${tag}：确认新建人员档案` }]);
      const unresolved = unwrap(await window.studyAPI.imports.getPage({ jobId: jid, kind: 'unresolved', page: 1, pageSize: 200 }));
      for (const u of unresolved.items || []) {
        const cid = u.candidateId || u.repCandidateId || (u.candidateIds || [])[0];
        if (!cid) continue;
        const sids = u.suggestedStudentIds || u.studentIds || [];
        if (!u.ambiguous && !u.hasBlockingConflict && sids.length === 1) {
          await tryResolve([{ candidateId: cid, action: 'link', studentId: sids[0], reason: `${tag}：逐项确认关联` }]);
        } else if (u.suggestedAction === 'NEW' && !u.hasBlockingConflict) {
          await tryResolve([{ candidateId: cid, action: 'create', reason: `${tag}：逐项确认新建档案` }]);
        }
      }
      const issues = unwrap(await window.studyAPI.imports.getPage({ jobId: jid, kind: 'issues', page: 1, pageSize: 200 }));
      const items = issues.items || [];
      const basisCids = items
        .filter((i) => String(i.code || '').includes('BASIS') && (i.candidateId || i.display?.candidateId))
        .map((i) => i.candidateId || i.display.candidateId);
      for (const cid of [...new Set(basisCids)]) {
        await tryResolve([{ candidateId: cid, action: 'confirmBasis', scoreBasis: 'RAW', reason: `${tag}：逐项确认口径` }]);
      }
      for (const i of items) {
        const cid = i.candidateId || i.display?.candidateId;
        if (!cid) continue;
        if (String(i.code || '').includes('LIST_SEMANTICS') || (i.allowedActions || []).includes('confirmListSemantics')) {
          await tryResolve([{ candidateId: cid, action: 'confirmListSemantics', listSemantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED', reason: `${tag}：确认未满分名单语义` }]);
        }
      }
    }
    const issues = unwrap(await window.studyAPI.imports.getPage({ jobId: jid, kind: 'issues', page: 1, pageSize: 100 }));
    throw new Error(`${tag} 预览仍存在阻断：${JSON.stringify({ issueCounts: preview?.issueCounts, issues: (issues.items || []).slice(0, 6) }).slice(0, 2000)}`);
  }, { jid: jobId, tag: label });
  const commit = await api('imports.commit', {
    jobId,
    previewToken: preview.previewToken,
    expectedRevision: preview.baseRevision,
    confirmation: true
  });
  console.log(`  ✔ ${label} 提交成功: insert=${commit?.counts?.insert ?? '?'} update=${commit?.counts?.update ?? '?'} unchanged=${commit?.counts?.unchanged ?? '?'} skip=${commit?.counts?.skip ?? '?'}`);
  return { preview, commit };
}

async function importFile({ filePath, label, kindHint = 'EXAM', targetExamId, targetClassId, rosterClassId }) {
  console.log(`→ 导入文件: ${label} (${path.basename(filePath)})`);
  const auth = await api('imports.authorizeDroppedPaths', { paths: [filePath] });
  const tokens = auth.sourceTokens || (auth.files || []).map((f) => f.fileToken || f.token);
  if (!tokens.length) throw new Error(`无法授权文件 ${filePath}`);
  const disc = await api('imports.discover', {
    sourceTokens: tokens,
    ...(targetExamId ? { targetExamId } : {}),
    ...(rosterClassId ? { rosterClassId } : {}),
    kindHint
  });
  const jobId = disc.jobId || disc.state?.jobId;
  if (!jobId) throw new Error('imports.discover 未返回 jobId');
  let state = disc.state || await api('imports.getState', { jobId });
  for (let i = 0; i < 160 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(state?.phase); i++) {
    await sleep(300);
    state = await api('imports.getState', { jobId });
  }
  const adapters = (state?.files || []).map((f) => f.adapterId).filter(Boolean);
  console.log(`  识别结果: phase=${state?.phase} files=${(state?.files || []).length} adapters=${adapters.join(',') || '—'}`);
  if (targetExamId || targetClassId || rosterClassId) {
    await api('imports.setTarget', {
      jobId,
      ...(targetExamId ? { targetExamId } : {}),
      ...(targetClassId ? { targetClassId } : {}),
      ...(rosterClassId ? { rosterClassId } : {})
    });
    state = await api('imports.getState', { jobId });
    for (let i = 0; i < 120 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(state?.phase); i++) {
      await sleep(300);
      state = await api('imports.getState', { jobId });
    }
  }
  return resolveAndCommit(jobId, label);
}

async function waitPageReady(selector, timeout = 30_000) {
  await page.waitForSelector(selector, { timeout });
  await page.waitForTimeout(700);
}

async function gotoHash(hash, selector, timeout = 30_000) {
  await page.evaluate((h) => { window.location.hash = h; }, hash);
  if (selector) await waitPageReady(selector, timeout);
}

async function shot(name) {
  await page.waitForTimeout(650);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function closeAnyModal() {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  const modal = page.locator('.ant-modal-wrap:visible');
  if (await modal.count()) {
    const btn = modal.first().locator('button').filter({ hasText: /关\s*闭/ }).first();
    if (await btn.count()) await btn.click().catch(() => undefined);
    await page.waitForTimeout(350);
  }
}

let exitCode = 0;
try {
  await page.waitForSelector('[data-testid="dashboard-page"]', { timeout: 30_000 });
  const init = await api('system.initialize');
  console.log(`工作区已初始化: workspaceId=${init?.workspaceId || '?'} dataRevision=${init?.dataRevision ?? '?'} userData=${userDataDir}`);

  // Safety guard: never overwrite existing real workspace data.
  const classProbe = await api('classes.list', { filter: { status: 'ALL' }, page: 1, pageSize: 1 });
  const examProbe = await api('exams.list', { filter: { status: 'ALL' }, page: 1, pageSize: 1 });
  if ((classProbe?.total || 0) > 0 || (examProbe?.total || 0) > 0) {
    throw new Error(`目标工作区已有业务数据（班级 ${classProbe?.total || 0}，考试 ${examProbe?.total || 0}），为避免覆盖真实数据已中止。请先使用 --user-data 指定空目录。`);
  }

  // Enable AI (default local deterministic assistant; no external model / no egress).
  const st0 = await api('ai.getStatus');
  if (st0?.disabled) {
    await api('ai.setEnabled', { enabled: true });
    console.log('AI 助手已启用（本地确定性模式，0 外发）');
  }

  // 1) Class creation.
  const cls = await api('classes.create', {
    data: { schoolName: SCHOOL, academicYear: ACADEMIC_YEAR, grade: GRADE, classCode: CLASS_CODE, name: CLASS_NAME, selectionGroup: 'history' },
    guard: await wguard('演示：新建历史教学班')
  });
  const classId = cls?.item?.id || cls?.id;
  console.log(`✔ 已新建班级: ${CLASS_NAME} (${classId})`);

  // 2) Roster import.
  await importFile({ filePath: rawFile('01_学生花名册.xlsx'), label: '学生花名册', kindHint: 'ROSTER', rosterClassId: classId });

  // 3) Three history exams + question analysis + one math-only exam.
  const examDefs = [
    { key: 'E1', name: '历史9月月考', date: '2026-09-25', scoreFile: '02_历史9月月考_成绩单.xlsx', qFile: '03_历史9月月考_逐题分析.xlsx' },
    { key: 'E2', name: '历史10月月考', date: '2026-10-30', scoreFile: '04_历史10月月考_成绩与排名.xlsx', qFile: '05_历史10月月考_逐题分析.xlsx' },
    { key: 'E3', name: '历史11月期中', date: '2026-11-27', scoreFile: '06_历史11月期中_成绩与排名.xlsx', qFile: '07_历史11月期中_逐题分析.xlsx' }
  ];
  const examIds = {};
  for (const def of examDefs) {
    const er = await api('exams.create', {
      data: {
        name: def.name, examDate: def.date, examType: '历史考试', status: 'ACTIVE', academicTerm: `${ACADEMIC_YEAR}学年上学期`,
        subjects: [{ subjectCode: 'history', maxRawU: 1000000 }],
        metrics: [{ metricCode: 'subject:history:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1000000, subjectCode: 'history', displayName: '历史原始分' }]
      },
      guard: await wguard(`演示：创建历史考试 ${def.name}`)
    });
    const examId = er?.item?.id || er?.id;
    examIds[def.key] = examId;
    console.log(`✔ 已创建历史考试: ${def.name} (${examId})`);
    await importFile({ filePath: rawFile(def.scoreFile), label: `${def.name} 成绩`, kindHint: 'EXAM', targetExamId: examId, targetClassId: classId });
    await importFile({ filePath: rawFile(def.qFile), label: `${def.name} 逐题分析`, kindHint: 'EXAM', targetExamId: examId, targetClassId: classId });
  }
  // Math-only exam (later date; must NOT become the latest history exam).
  const mathExamRes = await api('exams.create', {
    data: {
      name: '数学周测（仅数学）', examDate: '2026-12-08', examType: '周测', status: 'ACTIVE', academicTerm: `${ACADEMIC_YEAR}学年上学期`,
      subjects: [{ subjectCode: 'math', maxRawU: 1000000 }],
      metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1000000, subjectCode: 'math', displayName: '数学原始分' }]
    },
    guard: await wguard('演示：创建仅数学周测')
  });
  const mathExamId = mathExamRes?.item?.id || mathExamRes?.id;
  console.log(`✔ 已创建仅数学考试（日期晚于历史11月期中）: ${mathExamId}`);
  await importFile({ filePath: rawFile('08_数学周测_仅数学.xlsx'), label: '数学周测（仅数学）', kindHint: 'EXAM', targetExamId: mathExamId, targetClassId: classId });

  // 4) History teaching tags + confirm tags on all history questions.
  const tagDefs = [
    { namespace: 'QUESTION_TYPE', code: 'choice', label: '选择题' },
    { namespace: 'QUESTION_TYPE', code: 'material', label: '材料题' },
    { namespace: 'KNOWLEDGE', code: 'timeline', label: '时间线/时序' },
    { namespace: 'KNOWLEDGE', code: 'historical_source', label: '史料解释' },
    { namespace: 'KNOWLEDGE', code: 'causal_compare', label: '因果与比较' },
    { namespace: 'KNOWLEDGE', code: 'material_analysis', label: '材料分析' },
    { namespace: 'KNOWLEDGE', code: 'argumentation', label: '论证' }
  ];
  for (const t of tagDefs) {
    await api('knowledge.upsertTag', {
      data: { subjectCode: 'history', namespace: t.namespace, code: t.code, label: t.label, taxonomyVersion: 'v1' },
      guard: await wguard(`演示：维护历史教学资料标签 ${t.label}`)
    });
  }
  const catalogRaw = await api('knowledge.catalog', { subjectCode: 'history', includeInactive: true });
  const catalog = Array.isArray(catalogRaw) ? catalogRaw : (catalogRaw?.items || []);
  const tagIdOf = (namespace, code) => catalog.find((t) => t.namespace === namespace && t.code === code)?.id || null;
  const typeTags = { choice: tagIdOf('QUESTION_TYPE', 'choice'), material: tagIdOf('QUESTION_TYPE', 'material') };
  const knowledgeTags = {
    timeline: tagIdOf('KNOWLEDGE', 'timeline'),
    historical_source: tagIdOf('KNOWLEDGE', 'historical_source'),
    causal_compare: tagIdOf('KNOWLEDGE', 'causal_compare'),
    material_analysis: tagIdOf('KNOWLEDGE', 'material_analysis'),
    argumentation: tagIdOf('KNOWLEDGE', 'argumentation')
  };
  console.log('✔ 历史教学资料标签:', catalog.filter((t) => t.active !== false).map((t) => `${t.namespace}:${t.code}`).join(', '));

  for (const def of examDefs) {
    const examId = examIds[def.key];
    const result = await page.evaluate(async ({ eid, cid, typeIds, kIds }) => {
      const unwrap = (r) => { if (!r || r.ok === false) throw new Error(`${r?.error?.code || 'ERR'}: ${r?.error?.message || 'IPC失败'}`); return r.data; };
      const rev = async () => Number((unwrap(await window.studyAPI.system.getStorageInfo({})).summary?.dataRevision) ?? 0);
      const qa = unwrap(await window.studyAPI.questions.historyAnalysis({ examId: eid, classId: cid, page: 1, pageSize: 200 }));
      const items = qa.items || [];
      let confirmed = 0;
      for (let i = 0; i < items.length; i++) {
        const q = items[i];
        const label = String(q.displayNumber || '');
        const isObjective = /^\d+$/.test(label) || i < 10;
        const num = Number(label.replace(/[^0-9]/g, '').slice(0, 2));
        const typeId = isObjective ? typeIds.choice : typeIds.material;
        if (typeId) {
          unwrap(await window.studyAPI.questions.setType({ questionId: q.id, tagId: typeId, guard: { expectedRevision: await rev(), reason: '演示：确认历史题型' } }));
        }
        let kCode = 'timeline';
        if (isObjective) {
          if (num <= 2) kCode = 'timeline';
          else if (num <= 4) kCode = 'historical_source';
          else if (num <= 6) kCode = 'causal_compare';
          else if (num <= 8) kCode = 'material_analysis';
          else kCode = 'argumentation';
        } else if (label.startsWith('11')) kCode = 'material_analysis';
        else if (label.startsWith('12')) kCode = 'historical_source';
        else kCode = 'argumentation';
        const kid = kIds[kCode];
        if (kid) {
          unwrap(await window.studyAPI.knowledge.map({
            questionId: q.id, tagIds: [kid], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
            note: '演示：教师确认', guard: { expectedRevision: await rev(), reason: '演示：确认历史知识/教学维度标签' }
          }));
        }
        confirmed += 1;
      }
      return { total: items.length, confirmed, sample: items.slice(0, 2).map((x) => ({ displayNumber: x.displayNumber, id: x.id })) };
    }, { eid: examId, cid: classId, typeIds: typeTags, kIds: knowledgeTags });
    console.log(`✔ ${def.name} 标签确认: ${result.confirmed}/${result.total} 题`);
  }

  // 5) Followups with baseline E2 and different outcomes after E3.
  const studentsRes = await api('analysis.historyStudents', { classId, page: 1, pageSize: 100 });
  const studentByName = new Map((studentsRes.items || []).map((s) => [s.displayName, s.id]));
  const sid = (name) => {
    const id = studentByName.get(name);
    if (!id) throw new Error(`未找到学生 ${name}`);
    return id;
  };

  async function createFollowup({ studentName, reason, targetValue }) {
    const res = await api('followups.create', {
      data: {
        studentId: sid(studentName), classId, examId: examIds.E2, metricRef: 'subject:history:raw',
        reason,
        target: { kind: 'SCORE_RATE', subjectCode: 'history', metricCode: 'subject:history:raw', baselineExamId: examIds.E2, targetValue },
        source: 'MANUAL'
      },
      guard: await wguard('演示：教师建立历史教学跟进')
    });
    return res?.item?.id || res?.id;
  }
  const f1 = await createFollowup({ studentName: '夏沐言', targetValue: 65, reason: '10月月考历史成绩较9月明显下降（59分），计划开展选择题错因讲评与史料阅读专项练习；11月期中考试复查历史得分率。' });
  const f2 = await createFollowup({ studentName: '周予安', targetValue: 68, reason: '历史基础题有提升但主观题表达不足，计划每周一次材料题规范作答训练；11月期中复查历史得分率目标68%。' });
  const f3 = await createFollowup({ studentName: '秦朗', targetValue: 80, reason: '10月月考历史76分，课堂参与度较好但材料分析题失分；计划专题讲评并跟踪，期望下次考试达到80%。' });
  const f4 = await createFollowup({ studentName: '沈明哲', targetValue: 75, reason: '9月历史58分、10月66分持续进步，计划保持史料分析练习并复查是否达到得分率75%。' });
  await api('followups.addEntry', {
    followupId: f1, kind: 'ACTION', text: '已安排史料分析专项练习并在课堂讲评选择题错因。',
    guard: await wguard('演示：记录教师指导行动')
  });
  // Review F2 then mark RESOLVED as teacher explicit decision; review F3 records incomparable; F4 set REVIEW.
  const reviewF2 = await api('followups.review', { followupId: f2 });
  await api('followups.addEntry', {
    followupId: f2, kind: 'REVIEW',
    text: '教师复查：11月期中历史得分率达到目标，确认完成本次跟进并继续日常关注。',
    comparisonRef: reviewF2?.comparison ? { baselineExamId: reviewF2.baselineExamId, reviewExamId: reviewF2.reviewExamId, comparable: reviewF2.comparable, delta: reviewF2.comparison.delta, direction: reviewF2.comparison.direction } : {},
    guard: await wguard('演示：记录教师复查结论')
  });
  await api('followups.updateState', {
    followupId: f2, state: 'RESOLVED', note: '教师确认：期中达到目标，完成本次跟进并继续日常关注。',
    guard: await wguard('教师确认完成跟进：期中达到目标')
  });
  await api('followups.updateState', {
    followupId: f4, state: 'REVIEW', note: '教师标记：近期进步明显，待下次考试继续复查。',
    guard: await wguard('教师标记跟进待复查')
  });
  console.log(`✔ 教学跟进: ${[f1, f2, f3, f4].join(', ')}`);

  // 6) AI workspace: local deterministic sessions (0 external egress).
  const askAssistant = async (question) => {
    const before = await page.locator('[data-testid="ai-assistant-message"]').count();
    await page.getByTestId('ai-input').fill(question);
    await page.getByTestId('ai-send-btn').click();
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="ai-assistant-message"]').length > n, before, { timeout: 30_000 });
    await page.waitForFunction(() => {
      const nodes = document.querySelectorAll('[data-testid="ai-assistant-message"]');
      const last = nodes[nodes.length - 1];
      if (!last) return false;
      const text = last.textContent || '';
      return !/处理中|正在核对范围与对象/.test(text) && /已完成|未完成|本地确定性|说明/.test(text);
    }, null, { timeout: 60_000 });
    await page.waitForTimeout(600);
  };

  await gotoHash(`#/assistant?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}`, '[data-testid="assistant-page"]');
  await askAssistant('这次历史均分是多少，实际参加多少人？');
  await askAssistant('比较最近两次历史考试，按历史成绩列出退步最大的5人，并说明谁不可比');
  await page.evaluate(() => { const el = document.querySelector('[data-testid="assistant-messages"]'); if (el) el.scrollTop = Math.max(0, el.scrollHeight - 560); });
  await shot('11-assistant-exam-session');
  await askAssistant('目前有哪些关注信号？');
  await page.evaluate(() => { const el = document.querySelector('[data-testid="assistant-messages"]'); if (el) el.scrollTop = el.scrollHeight; });

  await page.getByTestId('assistant-new-session').click();
  await page.waitForTimeout(400);
  await gotoHash(`#/assistant?classId=${encodeURIComponent(classId)}&studentId=${encodeURIComponent(sid('夏沐言'))}`, '[data-testid="assistant-page"]');
  await askAssistant('他的历史成绩怎么样？');
  await askAssistant('他的历史趋势怎么样？');
  await shot('12-assistant-student-session');

  // 7) LangGraph diagnostic tasks: E3 approved draft + E2 awaiting review.
  await gotoHash(`#/exams/${encodeURIComponent(examIds.E3)}?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}&tab=overview`, '[data-testid="exam-workspace-page"]');
  await page.getByTestId('exam-generate-diagnostic-draft').click();
  await page.getByTestId('diagnostic-task-drawer').waitFor({ timeout: 45_000 });
  const drawer = page.getByTestId('diagnostic-task-drawer');
  await page.getByTestId('diagnostic-draft-body').waitFor({ timeout: 45_000 });
  const draftValue = await page.getByTestId('diagnostic-draft-body').inputValue();
  if (!draftValue.includes('历史考试讲评草稿')) throw new Error('E3 讲评诊断草稿内容异常');
  await page.getByTestId('diagnostic-review-note').fill('教师审阅通过：按草稿准备讲评，重点关注选择题错因与材料题规范作答。');
  await page.getByTestId('diagnostic-approve-btn').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="diagnostic-task-drawer"]');
    return el && el.textContent && el.textContent.includes('教师已确认草稿');
  }, null, { timeout: 30_000 });
  await page.locator('.ant-drawer-open .ant-drawer-close').last().click();
  await page.waitForFunction(() => document.querySelectorAll('.ant-drawer-open').length === 0, null, { timeout: 10_000 });

  await gotoHash(`#/exams/${encodeURIComponent(examIds.E2)}?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E2)}&tab=overview`, '[data-testid="exam-workspace-page"]');
  await page.getByTestId('exam-generate-diagnostic-draft').click();
  await page.getByTestId('diagnostic-task-drawer').waitFor({ timeout: 45_000 });
  await page.getByTestId('diagnostic-draft-body').waitFor({ timeout: 45_000 });
  await page.locator('.ant-drawer-open .ant-drawer-close').last().click();
  await page.waitForFunction(() => document.querySelectorAll('.ant-drawer-open').length === 0, null, { timeout: 10_000 });
  console.log('✔ LangGraph 诊断任务：E3 已确认草稿，E2 待审核草稿');

  // 8) Export reports from current context (XLSX).
  const waitExport = async (filePath) => {
    for (let i = 0; i < 80; i++) {
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 800) return;
      await sleep(250);
    }
    throw new Error(`报告导出超时: ${filePath}`);
  };
  // Exam report.
  await gotoHash(`#/exams/${encodeURIComponent(examIds.E3)}?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}&tab=overview`, '[data-testid="exam-workspace-page"]');
  await page.getByRole('button', { name: '导出讲评报告' }).click();
  await page.getByRole('button', { name: '导出 Excel' }).waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find((x) => (x.textContent || '').trim() === '导出 Excel');
    return b && !b.disabled;
  }, null, { timeout: 30_000 });
  const examReportPath = path.join(EXPORTS, '历史11月期中_历史讲评报告.xlsx');
  fs.rmSync(examReportPath, { force: true });
  await queueSaveDialog(examReportPath);
  await page.getByRole('button', { name: '导出 Excel' }).click();
  await waitExport(examReportPath);
  await closeAnyModal();

  // Student report.
  await gotoHash(`#/students/${encodeURIComponent(sid('夏沐言'))}?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}`, '[data-testid="student-header"]');
  await page.getByRole('button', { name: /^报\s*告$/ }).click();
  await page.getByRole('button', { name: '导出 Excel' }).waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find((x) => (x.textContent || '').trim() === '导出 Excel');
    return b && !b.disabled;
  }, null, { timeout: 30_000 });
  const studentReportPath = path.join(EXPORTS, '夏沐言_个人历史成长报告.xlsx');
  fs.rmSync(studentReportPath, { force: true });
  await queueSaveDialog(studentReportPath);
  await page.getByRole('button', { name: '导出 Excel' }).click();
  await waitExport(studentReportPath);
  await closeAnyModal();

  // Followup summary report.
  await gotoHash(`#/followups?classId=${encodeURIComponent(classId)}`, '[data-testid="followups-page"]');
  await page.getByTestId('followups-export-btn').click();
  await page.getByRole('button', { name: '导出 Excel' }).waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find((x) => (x.textContent || '').trim() === '导出 Excel');
    return b && !b.disabled;
  }, null, { timeout: 30_000 });
  const followupReportPath = path.join(EXPORTS, '教学跟进汇总.xlsx');
  fs.rmSync(followupReportPath, { force: true });
  await queueSaveDialog(followupReportPath);
  await page.getByRole('button', { name: '导出 Excel' }).click();
  await waitExport(followupReportPath);
  await closeAnyModal();
  console.log('✔ 已导出报告:', [examReportPath, studentReportPath, followupReportPath].map((p) => path.basename(p)).join(', '));

  // 9) Screenshots of every main module.
  await gotoHash(`#/dashboard?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}`, '[data-testid="dashboard-page"]');
  await page.waitForSelector('[data-testid="card-mean-score"]', { timeout: 20_000 });
  await shot('01-dashboard');
  await gotoHash(`#/exams?classId=${encodeURIComponent(classId)}`, '[data-testid="exams-page"]');
  await shot('02-exams-list');
  for (const [tab, name, sel] of [
    ['overview', '03-exam-overview', '[data-testid="exam-tab-overview"]'],
    ['students', '04-exam-students', '[data-testid="exam-tab-students"]'],
    ['questions', '05-exam-questions', '[data-testid="exam-tab-questions"]'],
    ['knowledge', '06-exam-knowledge', '[data-testid="exam-tab-knowledge"]'],
    ['data', '07-exam-data', '[data-testid="exam-tab-data"]']
  ]) {
    await gotoHash(`#/exams/${encodeURIComponent(examIds.E3)}?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}&tab=${tab}`, '[data-testid="exam-workspace-page"]', 30_000);
    await page.waitForSelector(sel, { timeout: 20_000 });
    await page.waitForTimeout(900);
    await shot(name);
  }
  await gotoHash(`#/students?classId=${encodeURIComponent(classId)}`, '[data-testid="students-page"]');
  await shot('08-students-list');
  await gotoHash(`#/students/${encodeURIComponent(sid('夏沐言'))}?classId=${encodeURIComponent(classId)}&examId=${encodeURIComponent(examIds.E3)}`, '[data-testid="student-header"]');
  await page.waitForTimeout(1200);
  await shot('09-student-detail');
  await gotoHash(`#/followups?classId=${encodeURIComponent(classId)}`, '[data-testid="followups-page"]');
  await shot('10-followups');
  await gotoHash('#/settings?tab=resources&sub=tags', '[data-testid="settings-page"]');
  await page.waitForTimeout(900);
  await shot('13-settings-history-tags');
  await gotoHash('#/settings?tab=data&sub=security', '[data-testid="settings-page"]');
  await page.waitForSelector('[data-testid="about-info"]', { timeout: 15_000 });
  await shot('14-settings-about');
  console.log('✔ 已生成界面截图:', fs.readdirSync(SHOTS).filter((f) => f.endsWith('.png')).sort().join(', '));

  // 10) Final data verification via real APIs.
  const check = await page.evaluate(async ({ classId: cid, e1, e2, e3, mathId }) => {
    const unwrap = (r) => { if (!r || r.ok === false) throw new Error(`${r?.error?.code || 'ERR'}: ${r?.error?.message || 'IPC失败'}`); return r.data; };
    const list = unwrap(await window.studyAPI.analysis.historyExamList({}));
    const dash = unwrap(await window.studyAPI.analysis.historyDashboard({ scope: { classIds: [cid], examId: e3, metricCode: 'subject:history:raw' } }));
    const students = unwrap(await window.studyAPI.analysis.historyStudents({ classId: cid, page: 1, pageSize: 100 }));
    const qa = unwrap(await window.studyAPI.questions.historyAnalysis({ examId: e3, classId: cid, page: 1, pageSize: 200 }));
    const followups = unwrap(await window.studyAPI.followups.list({ classId: cid, state: 'ALL', page: 1, pageSize: 50 }));
    const sessions = unwrap(await window.studyAPI.ai.listSessions({ limit: 20 }));
    const tasks = unwrap(await window.studyAPI.ai.listDiagnosticTasks({ limit: 10 }));
    const aiStatus = unwrap(await window.studyAPI.ai.getStatus());
    const catalog = unwrap(await window.studyAPI.knowledge.catalog({ subjectCode: 'history', includeInactive: true }));
    return {
      examCount: (list.items || []).length,
      examIds: { e1, e2, e3, mathId },
      latestHistoryExamId: list.latestHistoryExamId,
      examBadges: (list.items || []).map((x) => ({ name: x.name, hasHistorySubject: x.hasHistorySubject, hasHistoryScores: x.hasHistoryScores, validCount: x.validCount })),
      dashboard: { hasData: dash.hasData, examId: dash.scope?.examId, examName: dash.scope?.examName, validCount: dash.metrics?.validCount, expectedCount: dash.metrics?.expectedCount, absentCount: dash.metrics?.absentCount, meanPoints: dash.metrics?.meanPoints, comparisonAvailable: dash.metrics?.comparisonAvailable, baseline: dash.metrics?.baselineExamName, improve: dash.metrics?.improveCount, decline: dash.metrics?.declineCount, comparable: dash.metrics?.comparableCount, notComparable: dash.metrics?.notComparableCount, trendLen: (dash.trend || []).length, questionStatus: dash.practice?.questionStatus, confirmedTypeTags: dash.practice?.confirmedTypeTags, confirmedKnowledgeTags: dash.practice?.confirmedKnowledgeTags, reviewCount: dash.metrics?.reviewCount },
      studentsTotal: students.total,
      reviewCount: students.reviewCount,
      sampleStudent: students.items?.find((s) => s.displayName === '夏沐言') || null,
      questions: { total: qa.total, tagged: (qa.items || []).filter((q) => (q.tags || []).some((t) => t.status === 'CONFIRMED')).length },
      followups: (followups.items || []).map((f) => ({ id: f.id, student: f.studentName, state: f.state, reviewState: f.reviewPreview?.state || null, message: f.reviewPreview?.message || null })),
      sessionCount: (sessions || []).length,
      taskCount: (tasks || []).length,
      taskStatuses: (tasks || []).map((t) => `${t.kind}:${t.status}`),
      aiEnabled: aiStatus?.enabled,
      tagCount: (Array.isArray(catalog) ? catalog : (catalog.items || [])).length
    };
  }, { classId, e1: examIds.E1, e2: examIds.E2, e3: examIds.E3, mathId: mathExamId });
  console.log('\n=== 最终数据校验 ===');
  console.log(JSON.stringify(check, null, 2));

  if (check.latestHistoryExamId !== examIds.E3) throw new Error('最新历史考试应为历史11月期中（不能被日期更晚的仅数学周测顶替）');
  if (!check.dashboard.hasData || check.dashboard.validCount !== 19 || check.dashboard.absentCount !== 1) throw new Error('首页历史指标异常');
  if (!check.dashboard.comparisonAvailable || check.dashboard.baseline !== '历史10月月考') throw new Error('首页对比基线异常');
  if (check.dashboard.trendLen !== 3) throw new Error('趋势应为3场历史考试');
  if (check.studentsTotal !== 20) throw new Error(`学生数应为20，实际 ${check.studentsTotal}`);
  if (check.questions.total !== 16 || check.questions.tagged !== 16) throw new Error(`E3 逐题/标签数量异常: ${JSON.stringify(check.questions)}`);
  if (check.followups.length !== 4) throw new Error('跟进条数异常');
  if (check.sessionCount < 2) throw new Error('AI 会话数量不足');
  if (check.taskCount < 2) throw new Error('诊断任务数量不足');
  if (!check.aiEnabled) throw new Error('AI 未启用');
  if (check.tagCount < 7) throw new Error('历史标签数量不足');
  console.log('\n✅ 演示数据已完整写入并通过业务 API 校验');
} catch (err) {
  exitCode = 1;
  console.error('\n❌ 演示数据初始化失败:', err instanceof Error ? err.stack || err.message : err);
} finally {
  try { await app.close(); } catch { /* ignore */ }
}
process.exit(exitCode);
