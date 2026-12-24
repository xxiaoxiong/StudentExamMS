import type { AIResult, AnswerBlock } from '../../shared/contracts/ai';
import { SUBJECT_DISPLAY_NAMES, type ScopeType } from '../../shared/contracts/domain';
import type { LocalExamInfo, LocalPlanResult, LocalToolOutcome, RunRecord } from './types';
import type { RunHost } from './orchestrator';
import { parseChineseLimit } from './context';
import { isHowToQuestion, matchHelpEntry, type HelpEntry, type HelpMatch } from './local-help';

export interface LocalAssistantDeps {
  host: RunHost;
  run: RunRecord;
  text: string;
  targetStudentId?: string;
  explicitSubject?: string;
  subjectCode?: string;
  rankScope: ScopeType;
  callLocal(tool: string, args: Record<string, unknown>): Promise<LocalToolOutcome>;
  getCatalog(): Promise<LocalExamInfo[]>;
  resolveCurrentAndBaseline(): Promise<{ currentId?: string; baselineId?: string; exams: LocalExamInfo[] }>;
  wrap(blocks: AnswerBlock[], status: AIResult['status'], codes?: string[]): LocalPlanResult;
  handleScopeError(out: { state: string; stale?: boolean; message?: string }): LocalPlanResult | null;
}

type TableRow = Record<string, string | number | null>;

interface ResolvedExamResult {
  exam?: LocalExamInfo;
  candidates: LocalExamInfo[];
  reason: 'explicit' | 'relative' | 'anchor' | 'latest' | 'none';
  note?: string;
}

const SUBJECT_PREFIX_RE = /^(?:高中|初中)?(?:历史|数学|语文|英语|物理|化学|生物|政治|思想政治|地理|日语|俄语|技术)/;
const EXAM_TYPE_TOKENS = ['期中', '期末', '月考', '周测', '模拟', '摸底', '联考', '诊断', '阶段', '调研', '水平测试', '单元', '测试'];
const EXAM_ORDINAL_TOKENS = ['第一次', '第二次', '第三次', '第四次', '一模', '二模', '三模', '上旬', '中旬', '下旬'];
const FOLLOWUP_STATE_LABEL: Record<string, string> = { OPEN: '开放跟进中', REVIEW: '待复查', RESOLVED: '已解决', ARCHIVED: '已归档' };
const DIAG_STATUS_LABEL: Record<string, string> = {
  RUNNING: '运行中', AWAITING_REVIEW: '待审核', APPROVED: '已确认', REJECTED: '已拒绝', STALE: '数据已更新·需重开', FAILED: '失败', CANCELLED: '已取消'
};
const DRAFT_STATE_LABEL: Record<string, string> = { DRAFT: '草稿', CONFIRMED: '已确认', ARCHIVED: '已归档' };
const VALUE_STATUS_LABEL: Record<string, string> = { VALID: '有效', ABSENT: '缺考', NOT_SELECTED: '未选考', NOT_SCANNED: '未扫描', MISSING: '缺失', PENDING: '待确认' };

function norm(s: string): string {
  return (s || '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
}
function subjectLabel(code: string | undefined): string {
  return code ? SUBJECT_DISPLAY_NAMES[code] || code : '';
}
function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function round(v: number | null | undefined, digits = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
function snippet(text: unknown, max = 60): string {
  const s = str(text).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
function examHasSubject(exam: LocalExamInfo, subjectCode?: string): boolean {
  if (!subjectCode) return true;
  if (!exam.subjectCodes || !exam.subjectCodes.length) return true;
  return exam.subjectCodes.includes(subjectCode);
}
function stripSubjectPrefix(name: string): string {
  return norm(name).replace(SUBJECT_PREFIX_RE, '');
}
function scoreExamName(exam: LocalExamInfo, text: string): { score: number; strong: boolean } {
  const nText = norm(text);
  const nName = norm(exam.name);
  const alias = stripSubjectPrefix(exam.name);
  let score = 0;
  let strong = false;
  if (nName.length >= 2 && nText.includes(nName)) { score += 120 + nName.length; strong = true; }
  else if (alias.length >= 2 && nText.includes(alias)) { score += 90 + alias.length; strong = true; }
  else {
    const months = new Set<string>();
    for (const m of nName.matchAll(/(\d{1,2})月/g)) months.add(m[1]);
    for (const m of months) {
      if (new RegExp(`${Number(m)}月份?|0?${Number(m)}月份?`).test(nText) && nthMonthMention(nText, Number(m))) score += 42;
    }
    for (const type of EXAM_TYPE_TOKENS) {
      if (nName.includes(type) && nText.includes(type)) score += 22;
    }
    for (const ord of EXAM_ORDINAL_TOKENS) {
      if (nName.includes(ord) && nText.includes(ord)) score += 30;
    }
  }
  return { score, strong };
}
function nthMonthMention(nText: string, month: number): boolean {
  // Avoid matching "10月" when asking about "10分" etc: require 月 token.
  return new RegExp(`(?<![0-9])0?${month}月`).test(nText);
}

export function resolveExamFromText(
  text: string,
  catalog: LocalExamInfo[],
  opts?: { anchorId?: string; subjectHint?: string }
): ResolvedExamResult {
  const sorted = [...catalog].sort((a, b) => a.examDate.localeCompare(b.examDate) || a.id.localeCompare(b.id));
  if (!sorted.length) return { candidates: [], reason: 'none' };
  const applicableAll = opts?.subjectHint ? sorted.filter((e) => examHasSubject(e, opts.subjectHint)) : sorted;
  const applicable = applicableAll.length ? applicableAll : sorted;
  const anchorIdx = opts?.anchorId ? sorted.findIndex((e) => e.id === opts.anchorId) : -1;
  const anchorExam = anchorIdx >= 0 ? sorted[anchorIdx] : undefined;
  const anchorApplicable = anchorExam && applicable.some((e) => e.id === anchorExam.id) ? anchorExam : undefined;
  const latest = applicable[applicable.length - 1];
  const nText = norm(text);

  let scored = sorted
    .map((exam) => ({ exam, ...scoreExamName(exam, text) }))
    .filter((x) => x.score >= 20)
    .sort((a, b) => b.score - a.score || b.exam.examDate.localeCompare(a.exam.examDate) || b.exam.id.localeCompare(a.exam.id));
  if (scored.length && opts?.subjectHint) {
    const withSubject = scored.filter((x) => examHasSubject(x.exam, opts.subjectHint));
    if (withSubject.length) scored = withSubject;
  }
  if (scored.length) {
    const top = scored[0];
    const tied = scored.filter((x) => x.score >= top.score - 5);
    const chosen = tied[0];
    const candidates = tied.map((x) => x.exam);
    const note = candidates.length > 1 && !top.strong
      ? `匹配到多场考试（${candidates.map((e) => e.name).join('、')}），已按最近一场“${chosen.exam.name}”查询；如需其他场次请写明完整考试名称。`
      : undefined;
    return { exam: chosen.exam, candidates, reason: 'explicit', ...(note ? { note } : {}) };
  }

  const relativeTo = (target: LocalExamInfo | undefined, reason: ResolvedExamResult['reason']): ResolvedExamResult => ({
    ...(target ? { exam: target } : {}),
    candidates: target ? [target] : [],
    reason: target ? reason : 'none'
  });

  if (/上上次/.test(nText)) {
    const base = anchorApplicable || latest;
    const baseIdx = sorted.findIndex((e) => e.id === base.id);
    const prior = sorted.slice(0, baseIdx).filter((e) => applicable.some((x) => x.id === e.id));
    const target = prior.length >= 2 ? prior[prior.length - 2] : undefined;
    if (target) return relativeTo(target, 'relative');
    return { candidates: [], reason: 'relative', note: '当前可用考试不足，无法定位“上上次”考试。' };
  }
  if (/上次|上一次|前一次|之前那次|前次/.test(nText)) {
    const base = anchorApplicable || latest;
    const baseIdx = sorted.findIndex((e) => e.id === base.id);
    const prior = sorted.slice(0, baseIdx).filter((e) => applicable.some((x) => x.id === e.id));
    const target = prior[prior.length - 1];
    if (target) return relativeTo(target, 'relative');
    return { candidates: [], reason: 'relative', note: `“${base.name}”之前没有更早的可用考试，无法定位“上次”。` };
  }
  if (/最近一次|最新一次|最近.*考试|最新.*考试|最新的/.test(nText)) {
    return relativeTo(latest, 'latest');
  }
  if (/这次|本次|当前|这场|该场/.test(nText)) {
    return relativeTo(anchorApplicable || latest, anchorApplicable ? 'anchor' : 'latest');
  }
  if (anchorApplicable) return relativeTo(anchorApplicable, 'anchor');
  return relativeTo(latest, 'latest');
}

export function mentionedExamsByStrongName(text: string, catalog: LocalExamInfo[]): LocalExamInfo[] {
  const sorted = [...catalog].sort((a, b) => a.examDate.localeCompare(b.examDate) || a.id.localeCompare(b.id));
  const hits = sorted
    .map((exam) => ({ exam, ...scoreExamName(exam, text) }))
    .filter((x) => x.strong)
    .sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const out: LocalExamInfo[] = [];
  for (const h of hits) {
    if (seen.has(h.exam.id)) continue;
    seen.add(h.exam.id);
    out.push(h.exam);
  }
  return out.sort((a, b) => a.examDate.localeCompare(b.examDate));
}

function factBlock(title: string, content: string, rows: TableRow[], factRefs: string[]): AnswerBlock {
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return {
    type: 'fact-table',
    title,
    content,
    factRefs: [...new Set(factRefs)].slice(0, 60),
    verification: 'VERIFIED',
    columns,
    rows: rows.map((r) => {
      const out: Record<string, string | number | null> = {};
      for (const k of columns) out[k] = r[k] === undefined ? null : r[k];
      return out;
    })
  };
}
function refsOf(out: LocalToolOutcome): string[] {
  const refs = out.rowFactRefs && out.rowFactRefs.length ? out.rowFactRefs : out.factRefs;
  return refs.slice(0, 60);
}

function suggestionBlock(content: string, factRefs: string[] = []): AnswerBlock {
  return { type: 'suggestion', title: '可以继续这样问', content, factRefs: factRefs.slice(0, 20), verification: 'INTERPRETATION' };
}
function narrativeBlock(title: string, content: string): AnswerBlock {
  return { type: 'narrative', title, content, factRefs: [], verification: 'VERIFIED' };
}
function limitationBlock(content: string, title: string): AnswerBlock {
  return { type: 'limitation', title, content, factRefs: [], verification: 'VERIFIED' };
}

function attachResolvedExam(deps: LocalAssistantDeps, resolved: ResolvedExamResult): void {
  if (!resolved.exam) return;
  if (deps.run.targetExamId !== resolved.exam.id) {
    deps.run.targetExamId = resolved.exam.id;
  }
  if (resolved.note) {
    const note = `考试匹配说明：${resolved.note}`;
    if (!deps.run.scopeNotes.includes(note)) deps.run.scopeNotes.push(note);
  }
}

function isGreetingOrCapability(text: string): boolean {
  const t = text.trim();
  if (/^(你好|您好|hi|hello|在吗|你是谁|你能做什么|你可以做什么|有什么功能|你能帮我做什么|怎么用你|帮助|help|谢谢|感谢)[！!。.?？~\s]*$/i.test(t)) return true;
  if (/^(你能做什么|你可以做什么|有什么功能|你能帮我做什么)[？?！!。]*$/.test(t)) return true;
  return false;
}

async function callChecked(deps: LocalAssistantDeps, tool: string, args: Record<string, unknown>): Promise<{ out?: LocalToolOutcome; blocked?: LocalPlanResult }> {
  const out = await deps.callLocal(tool, args);
  const blocked = deps.handleScopeError(out);
  if (blocked) return { blocked };
  return { out };
}

async function answerWelcome(deps: LocalAssistantDeps): Promise<LocalPlanResult> {
  const ov = await callChecked(deps, 'local_workspace_overview', {});
  const blocks: AnswerBlock[] = [
    narrativeBlock(
      '本地检索助手 · 能力说明（离线，不联网）',
      [
        '我可以直接检索本工作区的全部数据，并用已核查事实表回答你的问题：',
        '· 考试：考试列表、单场考试整体情况、参考人数、均分/得分率、缺考与未选考名单',
        '· 学生：任意学生成绩/排名/趋势、逐题失分与错题、跟进记录、个人档案',
        '· 班级：班级名单、前 N 名/后 N 名/最高分/最低分、进步退步榜、关注信号、班级统计',
        '· 试题与知识点：逐题得分率、最难/失分最多题目、题型与知识点标签、薄弱知识点',
        '· 教学跟进、导出报告、导入批次、AI 会话/草稿/诊断任务，以及任意关键词全文检索',
        '· 软件操作指南：导入成绩单/名册/逐题表、建班建考试、标签确认、报告导出、模型配置等',
        '所有数字均来自本地数据库真实查询；不会修改成绩或删除数据。你直接用自己的话提问即可。'
      ].join('\n')
    )
  ];
  if (ov.out && ov.out.state === 'OK' && ov.out.localRows.length) {
    blocks.push(
      factBlock(
        '当前工作区数据概览',
        `数据版本 R${deps.run.runRevision}；当前工作区已有以下数据，可直接针对它们提问。`,
        ov.out.localRows as TableRow[],
        refsOf(ov.out)
      )
    );
  }
  blocks.push(
    suggestionBlock(
      '可以这样问：\n· 工作区数据总览\n· 最近一次考试整体情况\n· 这次历史前5名是谁\n· 最难的题是哪几道\n· 有哪些教学跟进\n· 如何导入一份历史成绩单？'
    )
  );
  return deps.wrap(blocks, 'COMPLETE', []);
}

function answerHelp(deps: LocalAssistantDeps, match: HelpMatch): LocalPlanResult {
  const entry: HelpEntry = match.entry;
  const lines: string[] = [...entry.steps];
  if (entry.notes && entry.notes.length) {
    lines.push('');
    lines.push('补充说明：');
    for (const n of entry.notes) lines.push(`· ${n}`);
  }
  if (entry.route) {
    lines.push('');
    lines.push(`入口：${entry.route}`);
  }
  const blocks: AnswerBlock[] = [narrativeBlock(`操作指南：${entry.title}`, lines.join('\n'))];
  if (match.related.length) {
    blocks.push(suggestionBlock(`你还可能想了解：${match.related.map((r) => r.title).join('；')}`));
  }
  blocks.push(suggestionBlock('也可以直接问数据：\n· 工作区数据总览\n· 最近一次历史考试整体情况\n· 有哪些教学跟进'));
  return deps.wrap(blocks, 'COMPLETE', []);
}

function answerDraftGuidance(deps: LocalAssistantDeps): LocalPlanResult {
  const blocks: AnswerBlock[] = [
    narrativeBlock(
      '生成讲评/跟进草稿',
      [
        '草稿需要基于本次会话中已核查的本地证据生成，并由你审阅确认后才生效：',
        '1. 先在 AI 助教里完成一次数据查询（例如“最近一次考试整体情况”“最难的题是哪几道”）。',
        '2. 在回答上方点击“生成讲评草稿”或“生成跟进草稿”。',
        '3. 在弹出窗口中修改内容，点击“教师确认草稿”表示认可；放弃则不会保存。',
        '4. 草稿不会自动写入正式报告或教学跟进，仍需在对应业务页面由你正式保存。'
      ].join('\n')
    ),
    suggestionBlock('需要先让我查询数据的话，可以问：\n· 最近一次历史考试整体情况\n· 这次历史考试哪道题失分最多\n· 有哪些学生需要关注')
  ];
  return deps.wrap(blocks, 'COMPLETE', []);
}

async function resolveClassInfo(deps: LocalAssistantDeps): Promise<{ classId?: string; className?: string; candidates: Array<{ classId: string; className: string }> }> {
  const r = await callChecked(deps, 'local_list_classes', { limit: 100 });
  if (!r.out || r.out.state !== 'OK') {
    const fallbackId = deps.run.targetClassId || deps.run.frozenContext.classId;
    return { ...(fallbackId ? { classId: fallbackId, className: deps.run.idToEntity.get(fallbackId)?.label } : {}), candidates: [] };
  }
  const classes = r.out.localRows.map((row) => ({
    classId: str(row.classId),
    className: str(row.className),
    classCode: str(row.classCode),
    schoolName: str(row.schoolName)
  }));
  const nText = norm(deps.text);
  const matched = classes.filter((c) => {
    const nName = norm(c.className);
    if (nName.length >= 2 && nText.includes(nName)) return true;
    const m = nName.match(/(\d{1,3})班$/);
    if (m && new RegExp(`(^|[^0-9])0?${Number(m[1])}班`).test(nText)) return true;
    return false;
  });
  if (matched.length) {
    return { classId: matched[0].classId, className: matched[0].className, candidates: matched.map((c) => ({ classId: c.classId, className: c.className })) };
  }
  const anchorId = deps.run.targetClassId || deps.run.frozenContext.classId;
  const anchor = anchorId ? classes.find((c) => c.classId === anchorId) : undefined;
  if (anchor) return { classId: anchor.classId, className: anchor.className, candidates: [] };
  // Fallback to the student's current class if directory info knows it.
  if (deps.targetStudentId) {
    const extra = deps.run.idToEntity.get(deps.targetStudentId)?.extra as Record<string, unknown> | undefined;
    const sidClass = extra && typeof extra.classId === 'string' ? extra.classId : undefined;
    const byStudent = sidClass ? classes.find((c) => c.classId === sidClass) : undefined;
    if (byStudent) return { classId: byStudent.classId, className: byStudent.className, candidates: [] };
    const extraClassNames = extra && Array.isArray(extra.classNames) ? (extra.classNames as unknown[]).map(String) : [];
    const byName = classes.find((c) => extraClassNames.includes(c.className));
    if (byName) return { classId: byName.classId, className: byName.className, candidates: [] };
  }
  if (classes.length === 1) return { classId: classes[0].classId, className: classes[0].className, candidates: [] };
  return { candidates: classes.map((c) => ({ classId: c.classId, className: c.className })) };
}

async function effectiveSubject(deps: LocalAssistantDeps, exam?: LocalExamInfo): Promise<string | undefined> {
  if (deps.explicitSubject) return deps.explicitSubject;
  if (exam && exam.subjectCodes && exam.subjectCodes.length) {
    if (exam.subjectCodes.includes('history')) return 'history';
    return exam.subjectCodes[0];
  }
  return deps.subjectCode || deps.run.frozenContext.subjectCode || 'history';
}

function mapExamDetailRow(row: Record<string, unknown>): TableRow {
  return {
    学科: str(row.subjectName || row.subjectCode),
    指标: str(row.metricName || row.metricCode),
    有效人数: num(row.validCount) ?? 0,
    缺考: num(row.absentCount) ?? 0,
    未选考: num(row.notSelectedCount) ?? 0,
    '零分': num(row.zeroCount) ?? 0,
    均分: round(num(row.meanPoints), 2),
    '得分率(%)': round(num(row.meanScoreRate), 1),
    最高分: round(num(row.maxPoints), 2),
    最低分: round(num(row.minPoints), 2),
    逐题数: num(row.questionCount) ?? 0,
    已确认标签题数: num(row.taggedQuestionCount) ?? 0
  };
}

function mapQuestionRow(row: Record<string, unknown>, withStudent: boolean): TableRow {
  const base: TableRow = {
    题号: str(row.displayNumber || row.externalCode),
    满分: round(num(row.maxPoints), 2),
    均分: round(num(row.meanPoints), 2),
    '得分率(%)': round(num(row.scoreRate), 1),
    失分: round(num(row.lossPoints), 2),
    有效人数: num(row.validCount) ?? 0,
    题型: str(row.typeLabel) || '—',
    知识点: str(row.knowledgeLabel) || '—'
  };
  if (withStudent) {
    base['学生得分'] = round(num(row.studentPoints), 2) ?? str(row.studentStatus || '无记录');
    base['学生失分'] = round(num(row.studentLossPoints), 2);
  }
  base['题干摘要'] = snippet(row.stem, 40) || '—';
  return base;
}

// ---------------------------------------------------------------------------
// Handlers for explicit new intents (called before legacy deterministic branches)
// ---------------------------------------------------------------------------

function isThresholdQuery(text: string): boolean {
  return /(低于|小于)/.test(text) && /(选择题|客观题|题型|题)/.test(text);
}

async function handleOverview(deps: LocalAssistantDeps): Promise<LocalPlanResult> {
  const out = await callChecked(deps, 'local_workspace_overview', {});
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    return deps.wrap(
      [
        narrativeBlock(
          '本地检索助手',
          '当前工作区还没有业务数据。你可以先导入学生名册与历史成绩单，我会立即基于真实数据回答问题。',
        ),
        narrativeBlock('操作指南：第一次使用', '1. 设置 → 我的班级：创建班级。\n2. 数据导入中心：导入学生花名册。\n3. 历史考试：新建考试，再导入历史成绩单。\n4. 导入逐题分析表并确认题型/知识点标签。'),
        suggestionBlock('可以继续问：\n· 如何导入一份历史成绩单？\n· 第一次使用需要先建班级吗？')
      ],
      'PARTIAL',
      ['NO_DATA']
    );
  }
  const summary = o.summary || {};
  return deps.wrap(
    [
      narrativeBlock(
        '工作区数据总览',
        `数据版本 R${deps.run.runRevision}；当前工作区共有 ${str(summary.classCount ?? 0)} 个班级、${str(summary.studentCount ?? 0)} 名学生、${str(summary.examCount ?? 0)} 场考试（其中历史考试 ${str(summary.historyExamCount ?? 0)} 场）、${str(summary.leafQuestionCount ?? 0)} 道计分题（${str(summary.taggedQuestionCount ?? 0)} 道已确认标签）、${str(summary.followupTotal ?? 0)} 条教学跟进、${str(summary.reportCount ?? 0)} 份导出报告、${str(summary.importCount ?? 0)} 个导入批次。`
      ),
      factBlock('工作区数据总览（本地真实统计）', '以下数量均由本地数据库实时统计。', o.localRows as TableRow[], refsOf(o)),
      suggestionBlock('可以继续问：\n· 最近一次历史考试整体情况\n· 这次历史前5名是谁\n· 最难的题是哪几道\n· 有哪些教学跟进\n· 陈思远的历史成绩')
    ],
    'COMPLETE',
    []
  );
}

async function handleExamList(deps: LocalAssistantDeps): Promise<LocalPlanResult> {
  const out = await callChecked(deps, 'get_exam_catalog', {});
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    return deps.wrap([limitationBlock('当前还没有考试记录。可以到“历史考试”新建考试并导入成绩单。', '暂无考试数据')], 'PARTIAL', ['NO_DATA']);
  }
  const rows = o.localRows.map((r) => ({
    考试名称: str(r.name || r.examName),
    考试日期: str(r.examDate),
    考试类型: str(r.examType),
    状态: str(r.status),
    科目数: num(r.subjectCount) ?? 0,
    参考人数: num(r.participantCount) ?? 0,
    学科: Array.isArray(r.subjectCodes) ? (r.subjectCodes as string[]).map((c) => subjectLabel(c)).join('、') : ''
  }));
  const historyRows = o.localRows.filter((r) => Array.isArray(r.subjectCodes) && (r.subjectCodes as string[]).includes('history'));
  return deps.wrap(
    [
      factBlock(
        '考试目录',
        `共 ${rows.length} 场考试，其中含历史成绩的 ${historyRows.length} 场：${historyRows.slice(0, 8).map((r) => `${str(r.name)}（${str(r.examDate)}）`).join('、') || '暂无'}。`,
        rows,
        refsOf(o)
      ),
      suggestionBlock('可以继续问：\n· 最近一次历史考试整体情况\n· 历史10月月考缺考了谁\n· 比较最近两次历史考试的进退步')
    ],
    'COMPLETE',
    []
  );
}

async function handleClassList(deps: LocalAssistantDeps): Promise<LocalPlanResult> {
  const out = await callChecked(deps, 'local_list_classes', {});
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    return deps.wrap([limitationBlock('当前还没有班级记录。可到“设置 → 我的班级”创建班级。', '暂无班级数据')], 'PARTIAL', ['NO_DATA']);
  }
  const rows = o.localRows.map((r) => ({
    班级: str(r.className),
    学校: str(r.schoolName),
    年级: str(r.grade),
    学年: str(r.academicYear),
    选科: str(r.selectionGroup) || '—',
    学生数: num(r.studentCount) ?? 0,
    关联考试数: num(r.examCount) ?? 0
  }));
  return deps.wrap(
    [
      factBlock('班级列表', `共 ${rows.length} 个班级。`, rows, refsOf(o)),
      suggestionBlock('可以继续问：\n· 高二3班有哪些学生\n· 这次历史前5名是谁\n· 有哪些教学跟进')
    ],
    'COMPLETE',
    []
  );
}

async function handleStudentList(deps: LocalAssistantDeps, classInfo?: { classId?: string; className?: string }): Promise<LocalPlanResult> {
  const selectedClass = classInfo || await resolveClassInfo(deps);
  const out = await callChecked(deps, 'local_list_students', { ...(selectedClass.classId ? { classId: selectedClass.classId } : {}), limit: 100 });
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    const msg = selectedClass.classId
      ? `班级“${selectedClass.className || '所选班级'}”下暂无学生记录，可先导入名单。`
      : '当前还没有学生记录，可先导入花名册或成绩单。';
    return deps.wrap([limitationBlock(msg, '暂无学生数据')], 'PARTIAL', ['NO_DATA']);
  }
  const rows = o.localRows.map((r) => ({
    姓名: str(r.studentName),
    班级: str(r.className) || '—',
    参与考试数: num(r.examCount) ?? 0,
    未结跟进数: num(r.activeFollowupCount) ?? 0
  }));
  const scopeText = selectedClass.classId ? `班级：${selectedClass.className || '所选班级'}；` : '';
  return deps.wrap(
    [
      factBlock('学生名单', `${scopeText}共 ${o.totalCount ?? rows.length} 名学生（本表列出 ${rows.length} 名）。`, rows, refsOf(o)),
      suggestionBlock('可以继续问：\n· 陈思远的历史成绩\n· 夏沐言的跟进记录\n· 有哪些学生需要关注')
    ],
    'COMPLETE',
    []
  );
}

async function handleExamOverview(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const catalog = await deps.getCatalog();
  const resolved = resolveExamFromText(deps.text, catalog, {
    anchorId: deps.run.lockedTargetExamId || deps.run.frozenContext.examId || deps.run.targetExamId,
    subjectHint: deps.explicitSubject || 'history'
  });
  if (!resolved.exam) {
    return deps.wrap([limitationBlock('当前还没有可用考试，请先新建考试并导入成绩。', '缺少考试数据')], 'PARTIAL', ['EXAM_REQUIRED']);
  }
  const exam = resolved.exam;
  attachResolvedExam(deps, resolved);
  const classInfo = await resolveClassInfo(deps);
  const explicitClassId = deps.run.targetClassId || deps.run.frozenContext.classId;
  const detail = await callChecked(deps, 'local_get_exam_detail', { examId: exam.id, ...(explicitClassId ? { classId: explicitClassId } : {}) });
  if (detail.blocked) return detail.blocked;
  const o = detail.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    return deps.wrap([limitationBlock(`考试“${exam.name}”暂无已导入的成绩或学科数据。请先在数据导入中心导入成绩单。`, '考试暂无数据')], 'PARTIAL', ['NO_DATA']);
  }
  const sortedRows = [...o.localRows].sort((a, b) => {
    const ah = str(a.subjectCode) === 'history' ? 0 : 1;
    const bh = str(b.subjectCode) === 'history' ? 0 : 1;
    return ah - bh || (num(b.validCount) ?? 0) - (num(a.validCount) ?? 0);
  });
  const rows = sortedRows.map(mapExamDetailRow);
  const summary = o.summary || {};
  const subjHint = deps.explicitSubject;
  const historyRow = o.localRows.find((r) => str(r.subjectCode) === 'history');
  const focusRow =
    (subjHint ? o.localRows.find((r) => str(r.subjectCode) === subjHint) : undefined) ||
    historyRow ||
    o.localRows.find((r) => (num(r.validCount) ?? 0) > 0) ||
    o.localRows[0];
  const hi = focusRow;
  const hiLabel = str(hi.subjectName || hi.subjectCode);
  const hiText = `参考 ${str(summary.participantCount ?? '—')} 人；${hiLabel}有效 ${str(hi.validCount ?? 0)} 人、缺考 ${str(hi.absentCount ?? 0)} 人、未选考 ${str(hi.notSelectedCount ?? 0)} 人、真 0 分 ${str(hi.zeroCount ?? 0)} 人；均分 ${hi.meanPoints === null || hi.meanPoints === undefined ? '—' : str(hi.meanPoints)} 分，得分率 ${hi.meanScoreRate === null || hi.meanScoreRate === undefined ? '—' : str(hi.meanScoreRate) + '%'}；逐题 ${str(hi.questionCount ?? 0)} 题（已确认标签 ${str(hi.taggedQuestionCount ?? 0)} 题）。`;
  const blocks: AnswerBlock[] = [
    factBlock(
      `考试整体情况：${exam.name}`,
      `考试日期：${str(exam.examDate)}；${classInfo.className ? `班级：${classInfo.className}；` : ''}${hiText}${resolved.note ? `\n说明：${resolved.note}` : ''}`,
      rows,
      refsOf(o)
    )
  ];
  if (!historyRow && /历史/.test(deps.text)) {
    blocks.push(limitationBlock('该考试没有历史学科成绩（可能只导入了其他学科，例如仅数学周测）。已如实展示该考试实际存在的学科，未用其他学科替代历史。', '该考试无历史成绩'));
  }
  blocks.push(suggestionBlock('可以继续问：\n· 这次历史前5名是谁\n· 这次历史哪道题失分最多\n· 缺考了谁\n· 有哪些知识点标签'));
  return deps.wrap(blocks, 'COMPLETE', []);
}

async function handleRanking(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  const catalog = await deps.getCatalog();
  const resolved = resolveExamFromText(deps.text, catalog, {
    anchorId: deps.run.lockedTargetExamId || deps.run.frozenContext.examId || deps.run.targetExamId,
    subjectHint: deps.explicitSubject || 'history'
  });
  if (!resolved.exam) return null;
  const exam = resolved.exam;
  attachResolvedExam(deps, resolved);
  const subj = await effectiveSubject(deps, exam);
  const classInfo = await resolveClassInfo(deps);
  if (!classInfo.classId && classInfo.candidates.length > 1) {
    const rows = classInfo.candidates.map((c) => ({ 班级: c.className }));
    return deps.wrap(
      [factBlock('请确认要查询的班级', '当前工作区有多个班级，请在问题中写明班级名称（例如“高二3班”），或先在页面顶部选择班级。', rows, [])],
      'COMPLETE',
      []
    );
  }
  const isBottom = /(后\s*(\d+|[一二两三四五六七八九十]+)|倒数|最低分|成绩最差|排名靠后|最后一名|最后1名|末位)/.test(t);
  const isSingleTop = /(最高分|第一名|第1名|谁是第一|谁考第一|排第一|成绩最好)/.test(t) && !/前\s*\d|前[一二两三四五六七八九十]/.test(t);
  const isSingleBottom = /(最低分|倒数第一|倒数第1|成绩最差|最后一名|最后1名|末位)/.test(t);
  let order: 'TOP' | 'BOTTOM' = isBottom ? 'BOTTOM' : 'TOP';
  const limit = isSingleTop || isSingleBottom ? 1 : parseChineseLimit(deps.text, 10, 1, 100);
  if (isSingleBottom) order = 'BOTTOM';
  const out = await callChecked(deps, 'local_get_class_ranking', {
    ...(classInfo.classId ? { classId: classInfo.classId } : {}),
    examId: exam.id,
    ...(subj ? { subjectCode: subj } : {}),
    order,
    limit
  });
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    const warn = o.warnings.join('；');
    return deps.wrap(
      [limitationBlock(`未能生成排名：${warn || `考试“${exam.name}”没有可用的${subjectLabel(subj) || ''}成绩`}。`, '排名无数据')],
      'PARTIAL',
      ['NO_DATA']
    );
  }
  const s = o.summary || {};
  const rows = o.localRows.map((r) => ({
    名次: num(r.rank) ?? '—',
    姓名: str(r.studentName),
    班级: str(r.className) || classInfo.className || '',
    分数: num(r.points),
    满分: num(r.maxPoints),
    '得分率(%)': num(r.scoreRate),
    考试: str(r.examName),
    科目: str(s.metricName || r.metricName)
  }));
  const metricName = str(s.metricName || subjectLabel(subj));
  const scopeText = `${classInfo.className || str(s.className) || '所选范围'} · ${exam.name}`;
  const orderText = order === 'BOTTOM' ? '后' : '前';
  const content = `${scopeText}；指标：${metricName}（${str(s.metricCode || '')}，${str(s.scoreBasis || 'RAW')}）。有效参评 ${str(s.validCount ?? rows.length)} 人，按分数${order === 'BOTTOM' ? '从低到高' : '从高到低'}列出${orderText} ${rows.length} 名。${resolved.note ? `\n说明：${resolved.note}` : ''}${o.warnings.length ? `\n口径说明：${o.warnings.join('；')}` : ''}`;
  return deps.wrap(
    [
      factBlock(`${exam.name}${metricName}${order === 'BOTTOM' ? '后' : '前'}${rows.length}名`, content, rows, refsOf(o)),
      suggestionBlock('可以继续问：\n· 这次历史哪道题失分最多\n· 这次历史整体情况\n· 最近两次历史考试退步最大的5人')
    ],
    'COMPLETE',
    []
  );
}

async function handleQuestionQuery(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  if (isThresholdQuery(deps.text)) return null;
  const studentCtx = Boolean(deps.targetStudentId) && !/全班|班级/.test(t);
  const isTypeTrendQuery = /(题型).*(趋势|变化)/.test(t) && !/(第.*题|哪道|最难|最容易|失分最多|得分率最[低高]|错题)/.test(t);
  if (isTypeTrendQuery) return null;

  const questionNo = t.match(/第\s*([0-9]{1,3}(?:\([0-9]+\))?|[一二三四五六七八九十]{1,3})\s*题/);
  const wantsStudentQuestion = studentCtx && /(题|失分|错题|逐题|每题)/.test(t);
  const wantsClassQuestion =
    /(第[0-9一二三四五六七八九十]{1,3}(?:\([0-9]+\))?题)/.test(t) ||
    /(哪(?:道|几道|些)?题|最难|最容易|失分最多|失分最少|得分率最低|得分率最高|主要失分|失分在哪里|失分点|错得最多)/.test(t) ||
    /(选择题|主观题|客观题|材料题).*(得分率|均分|表现|分析|情况|失分|怎么样)/.test(t) ||
    /(逐题|每题|各题).*(分析|情况|得分|失分|表现|得分率)/.test(t);
  if (!wantsStudentQuestion && !wantsClassQuestion) return null;

  const catalog = await deps.getCatalog();
  const resolved = resolveExamFromText(deps.text, catalog, {
    anchorId: deps.run.lockedTargetExamId || deps.run.frozenContext.examId || deps.run.targetExamId,
    subjectHint: deps.explicitSubject || 'history'
  });
  if (!resolved.exam) return null;
  const exam = resolved.exam;
  attachResolvedExam(deps, resolved);
  const subj = await effectiveSubject(deps, exam);
  const classInfo = await resolveClassInfo(deps);

  let questionCode: string | undefined;
  if (questionNo) {
    const raw = questionNo[1];
    const cn: Record<string, string> = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' };
    questionCode = cn[raw] || raw;
  } else {
    const inline = t.match(/(?:第|题号)\s*([0-9]{1,3})/) || t.match(/\b([0-9]{1,3}(?:\([0-9]+\))?)\s*题/);
    if (inline) questionCode = inline[1];
  }
  let sort: 'ORDER' | 'HARDEST' | 'EASIEST' | 'LOSS' | 'STUDENT_LOSS' = 'ORDER';
  if (wantsStudentQuestion) {
    sort = /(哪道|哪几道|失分最多|失分|错题|最差|薄弱)/.test(t) ? 'STUDENT_LOSS' : 'ORDER';
  } else if (/(失分最多|主要失分|失分在哪里|失分点|错得最多)/.test(t) || (/(几道题|哪几道题)/.test(t) && /(失分|材料题|选择题)/.test(t))) {
    sort = 'LOSS';
  } else if (/(最难|得分率最低|最薄弱)/.test(t)) {
    sort = 'HARDEST';
  } else if (/(最容易|得分率最高|最好)/.test(t)) {
    sort = 'EASIEST';
  } else if (questionCode) {
    sort = 'ORDER';
  }
  let sectionKey: string | undefined;
  if (/主观题/.test(t)) sectionKey = 'SUBJECTIVE';
  else if (/客观题/.test(t)) sectionKey = 'OBJECTIVE';
  let textFilter: string | undefined;
  if (!questionCode) {
    if (/材料题/.test(t)) textFilter = '材料题';
    else if (/选择题/.test(t)) textFilter = '选择题';
  }
  const limit = sort === 'ORDER' && questionCode ? 5 : parseChineseLimit(deps.text, 5, 1, 50);
  const out = await callChecked(deps, 'local_get_question_catalog', {
    examId: exam.id,
    ...(subj ? { subjectCode: subj } : {}),
    ...(classInfo.classId ? { classId: classInfo.classId } : {}),
    ...(wantsStudentQuestion && deps.targetStudentId ? { studentId: deps.targetStudentId } : {}),
    ...(questionCode ? { questionCode } : {}),
    ...(textFilter ? { text: textFilter } : {}),
    ...(sectionKey ? { sectionKey } : {}),
    sort,
    limit
  });
  if (out.blocked) return out.blocked;
  const o = out.out!;
  const s = o.summary || {};
  if (o.state !== 'OK' || !o.localRows.length) {
    const warn = o.warnings.join('；');
    return deps.wrap(
      [limitationBlock(`未能查询到逐题数据：${warn || `考试“${exam.name}”尚无匹配题目`}。`, '逐题数据不足')],
      'PARTIAL',
      ['NO_DATA']
    );
  }
  const withStudent = Boolean(wantsStudentQuestion && deps.targetStudentId);
  const rows = o.localRows.map((r) => mapQuestionRow(r, withStudent));
  const stuName = withStudent ? deps.run.idToEntity.get(deps.targetStudentId!)?.label || '该生' : '';
  const titleSuffix = sort === 'STUDENT_LOSS' ? `${stuName}失分最多的题目` : sort === 'LOSS' ? '失分最多的题目' : sort === 'HARDEST' ? '最难的题目（得分率最低）' : sort === 'EASIEST' ? '最容易的题目（得分率最高）' : questionCode ? `第${questionCode}题详情` : '逐题分析';
  const courseText = `${exam.name} · ${subjectLabel(subj)}${classInfo.className ? ` · ${classInfo.className}` : ''}`;
  let content = `范围：${courseText}；匹配 ${str(s.matchedQuestionCount ?? rows.length)} 道计分题（本表 ${rows.length} 道，已确认标签 ${str(s.taggedQuestionCount ?? 0)} 道）。${sort === 'HARDEST' ? '按得分率从低到高排序，得分率越低表示全班得分越困难。' : sort === 'LOSS' ? '按平均失分从高到低排序。' : sort === 'STUDENT_LOSS' ? `按 ${stuName} 的失分从高到低排序。` : sort === 'EASIEST' ? '按得分率从高到低排序。' : ''}`;
  if (questionCode && o.localRows.length === 1) {
    const q0 = o.localRows[0];
    if (q0.stem) content += `\n题干：${str(q0.stem)}`;
    if (q0.answer) content += `\n参考答案：${str(q0.answer)}`;
  }
  if (resolved.note) content += `\n说明：${resolved.note}`;
  if (o.warnings.length) content += `\n提示：${o.warnings.join('；')}`;
  if (o.localRows.length && (sort !== 'ORDER' || !questionCode)) {
    const topText = o.localRows.slice(0, 3).map((r) => {
      const no = str(r.displayNumber || r.externalCode);
      if (wantsStudentQuestion) {
        const loss = round(num(r.studentLossPoints), 2);
        return `第${no}题${loss !== null ? `（${stuName}失分 ${loss} 分）` : ''}`;
      }
      const rate = round(num(r.scoreRate), 1);
      return `第${no}题${rate !== null ? `（得分率 ${rate}%）` : ''}`;
    });
    content += `\n要点：${topText.join('；')}${o.localRows.length > 3 ? ' 等' : ''}。`;
  }
  return deps.wrap(
    [
      factBlock(`${exam.name} · ${titleSuffix}`, content, rows, refsOf(o)),
      suggestionBlock('可以继续问：\n· 这次历史整体情况\n· 有哪些知识点标签\n· 这次历史前5名是谁')
    ],
    'COMPLETE',
    []
  );
}

async function handleFollowupDetails(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  if (!/(跟进|关注)/.test(t)) return null;
  if (/(信号|预警)/.test(t)) return null; // keep legacy attention-signal branch
  const state = /待复查|需要复查/.test(t) ? 'REVIEW'
    : /已解决|已完成|解决了/.test(t) ? 'RESOLVED'
      : /归档/.test(t) ? 'ARCHIVED'
        : /开放|进行中|跟进中/.test(t) ? 'OPEN'
          : undefined;
  const classInfo = deps.targetStudentId ? { classId: undefined, className: undefined, candidates: [] } : await resolveClassInfo(deps);
  const out = await callChecked(deps, 'local_get_followup_details', {
    ...(deps.targetStudentId ? { studentId: deps.targetStudentId } : {}),
    ...(classInfo.classId && !deps.targetStudentId ? { classId: classInfo.classId } : {}),
    ...(state ? { state } : {}),
    limit: 50
  });
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) {
    // "关注" may refer to attention signals (computed from scores) rather than followup records; let the legacy branch handle it.
    if (/关注/.test(t) && !deps.targetStudentId) return null;
    const scopeText = deps.targetStudentId ? `${deps.run.idToEntity.get(deps.targetStudentId)?.label || '该生'}` : classInfo.className || '当前范围';
    return deps.wrap(
      [
        narrativeBlock('教学跟进查询', `${scopeText}${state ? `（${FOLLOWUP_STATE_LABEL[state]}）` : ''}暂未查询到匹配的教学跟进记录。`),
        suggestionBlock('可以继续问：\n· 如何创建教学跟进？\n· 有哪些学生需要关注\n· 本次考试整体情况')
      ],
      'COMPLETE',
      []
    );
  }
  const rows = o.localRows.map((r) => ({
    学生: str(r.studentName),
    班级: str(r.className) || '—',
    状态: str(r.stateLabel || FOLLOWUP_STATE_LABEL[str(r.state)] || r.state),
    关联考试: str(r.examName) || '—',
    跟进原因: snippet(r.reason, 60) || '—',
    记录数: num(r.entryCount) ?? 0,
    最近记录日期: str(r.latestEntryDate) || '—',
    更新时间: str(r.updatedAt || '').replace('T', ' ').slice(0, 16)
  }));
  const s = o.summary || {};
  const summaryText = `共 ${str(s.totalCount ?? rows.length)} 条跟进记录：开放跟进中 ${str(s.openCount ?? 0)} 条、待复查 ${str(s.reviewCount ?? 0)} 条、已解决 ${str(s.resolvedCount ?? 0)} 条、已归档 ${str(s.archivedCount ?? 0)} 条。`;
  let detailText = '';
  if (o.localRows.length === 1) {
    const f = o.localRows[0];
    detailText = `\n学生：${str(f.studentName)}（${str(f.className) || '未分班'}）；状态：${str(f.stateLabel)}；关联考试：${str(f.examName) || '未关联'}。\n跟进原因：${str(f.reason)}${f.targetSummary ? `\n目标设定：${str(f.targetSummary)}` : ''}${f.entriesText ? `\n跟进记录：\n${str(f.entriesText)}` : '\n暂无跟进记录条目。'}`;
  }
  const blocks: AnswerBlock[] = [
    factBlock('教学跟进记录', `${summaryText}（已按最小范围展示，仅本地可见）${detailText}`, rows, refsOf(o))
  ];
  if (o.localRows.length > 1 && o.localRows.every((r) => !r.reason)) {
    blocks.push(limitationBlock('部分跟进缺少原因文本；完整记录可在“教学跟进”页查看。', '跟进文本受限'));
  }
  blocks.push(suggestionBlock('可以继续问：\n· 夏沐言的跟进记录\n· 待复查的跟进有哪些\n· 有哪些学生需要关注'));
  return deps.wrap(blocks, 'COMPLETE', []);
}

async function handleKnowledge(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  const subj = deps.explicitSubject || deps.subjectCode || 'history';
  const listCue = /(有哪些|列出|所有|全部|列表|目录|几个|多少个|哪些)/.test(t);
  const knowledgeCue = /(知识点|标签|掌握)/.test(t);
  if (!knowledgeCue && !/(材料分析|史料解释|时间线|因果与比较|论证)/.test(t)) return null;
  if (listCue && /(知识点|标签)/.test(t)) {
    const namespace = /题型/.test(t) && !/知识点/.test(t) ? 'QUESTION_TYPE' : /知识点/.test(t) && !/题型/.test(t) ? 'KNOWLEDGE' : undefined;
    const out = await callChecked(deps, 'local_get_knowledge_catalog', { subjectCode: subj, ...(namespace ? { namespace } : {}), limit: 100 });
    if (out.blocked) return out.blocked;
    const o = out.out!;
    if (o.state !== 'OK' || !o.localRows.length) {
      return deps.wrap(
        [limitationBlock(`当前还没有${namespace === 'QUESTION_TYPE' ? '题型' : namespace === 'KNOWLEDGE' ? '知识点' : ''}标签，或尚未确认题目映射。可先到“知识点”页创建/确认标签。`, '暂无标签')],
        'PARTIAL',
        ['KNOWLEDGE_TAGS_MISSING']
      );
    }
    const rows = o.localRows.map((r) => ({
      类型: str(r.namespaceLabel),
      标签: str(r.label),
      代码: str(r.code),
      学科: str(r.subjectName),
      已确认题数: num(r.confirmedQuestionCount) ?? 0,
      待确认: num(r.proposedQuestionCount) ?? 0,
      已拒绝: num(r.rejectedQuestionCount) ?? 0
    }));
    return deps.wrap(
      [
        factBlock('知识点/题型标签目录', `共 ${str(o.totalCount ?? rows.length)} 个标签，其中 ${str(o.summary?.confirmedTagCount ?? 0)} 个已有确认题目映射。`, rows, refsOf(o)),
        suggestionBlock('可以继续问：\n· 材料分析知识点掌握如何\n· 哪个知识点得分率最低\n· 这次历史哪道题失分最多')
      ],
      'COMPLETE',
      []
    );
  }
  // Find mentioned tag label and query its trend.
  const cat = await callChecked(deps, 'local_get_knowledge_catalog', { subjectCode: subj, limit: 100 });
  if (cat.blocked) return cat.blocked;
  const catOut = cat.out!;
  if (catOut.state !== 'OK' || !catOut.localRows.length) {
    // no tags confirmed: let legacy branch produce KNOWLEDGE_TAGS_MISSING for "知识点掌握如何".
    return null;
  }
  const mentioned = catOut.localRows
    .map((r) => ({ row: r, label: str(r.label), code: str(r.code) }))
    .filter((x) => x.label.length >= 2 && t.includes(x.label))
    .sort((a, b) => b.label.length - a.label.length);
  if (!mentioned.length) {
    if (/(薄弱|得分率最低|最低|最差|排名).*(知识点|标签)|(知识点|标签).*(薄弱|得分率最低|最低|最差)/.test(t)) {
      const out = await callChecked(deps, 'get_knowledge_trend', {
        subjectCode: subj,
        ...(deps.targetStudentId ? { studentId: deps.targetStudentId } : {}),
        minItems: 1,
        minExams: 1
      });
      if (out.blocked) return out.blocked;
      const o = out.out!;
      if (o.state === 'NO_DATA' || !o.localRows.length) {
        return deps.wrap([limitationBlock('当前缺少已确认知识点标签或有效覆盖样本，无法给出掌握诊断，请先在知识点页确认标签。', '缺少已确认知识点标签，不做掌握诊断')], 'PARTIAL', ['KNOWLEDGE_TAGS_MISSING']);
      }
      const rows = [...o.localRows].sort((a, b) => (num(a.scoreRate) ?? 999) - (num(b.scoreRate) ?? 999)).map((r) => ({
        知识点标签: str(r.tagLabel || r.tagCode),
        得分率: round(num(r.scoreRate), 1),
        覆盖率: round(num(r.coverage), 1),
        考查题次: num(r.totalItemOccurrences ?? r.questionCount) ?? 0,
        样本状态: r.sampleInsufficient ? '样本不足' : str(r.statusLabel) || '有样本'
      }));
      const table = o.localEvidenceId ? deps.host.getFactTableForEvidence(deps.run, o.localEvidenceId) : undefined;
      return deps.wrap(
        [
          table
            ? { ...table, content: `按已确认知识点标签的得分率从低到高排列（得分率与题目失分不直接等于知识掌握率；不同标签题目可能重叠，不可简单相加）。\n${table.content}` }
            : factBlock('知识点得分率（从低到高）', '按得分率从低到高排列。', rows, refsOf(o)),
          suggestionBlock('可以继续问：\n· 这次历史哪道题失分最多\n· 有哪些知识点标签')
        ],
        'COMPLETE',
        []
      );
    }
    return null; // let legacy branch handle generic "知识点掌握如何"
  }
  const tag = mentioned[0];
  const current = resolveExamFromText(deps.text, await deps.getCatalog(), {
    anchorId: deps.run.lockedTargetExamId || deps.run.frozenContext.examId || deps.run.targetExamId,
    subjectHint: deps.explicitSubject || 'history'
  });
  if (current.exam) attachResolvedExam(deps, current);
  const examIds = current.exam ? [current.exam.id] : undefined;
  const out = await callChecked(deps, 'get_knowledge_trend', {
    subjectCode: subj,
    tagIds: [str(tag.row.tagId)],
    ...(examIds ? { examIds } : {}),
    ...(deps.targetStudentId ? { studentId: deps.targetStudentId } : {}),
    minItems: 1,
    minExams: 1
  });
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state === 'NO_DATA' || !o.localRows.length) {
    return deps.wrap(
      [
        limitationBlock(
          `知识点“${tag.label}”在当前范围内暂无足够有效样本，无法给出可靠结论（不会用其他标签替代）。${o.warnings.join('；') ? `说明：${o.warnings.join('；')}` : ''}`,
          '该知识点样本不足'
        )
      ],
      'PARTIAL',
      ['KNOWLEDGE_TAGS_MISSING']
    );
  }
  const rows = o.localRows.map((r) => ({
    知识点标签: str(r.tagLabel || r.tagCode),
    得分率: round(num(r.scoreRate), 1),
    覆盖率: round(num(r.coverage), 1),
    考查题次: num(r.totalItemOccurrences ?? r.questionCount) ?? 0,
    样本状态: r.sampleInsufficient ? '样本不足' : str(r.statusLabel) || '有样本'
  }));
  const table = o.localEvidenceId ? deps.host.getFactTableForEvidence(deps.run, o.localEvidenceId) : undefined;
  const scopeText = current.exam ? `${current.exam.name} · ` : '';
  const content = `${scopeText}知识点“${tag.label}”（${tag.code}）的已确认题目得分统计。注意：得分率与题目失分不直接等于知识掌握率，样本不足时不做掌握结论。${o.warnings.length ? `\n提示：${o.warnings.join('；')}` : ''}`;
  return deps.wrap(
    [
      table
        ? { ...table, content }
        : factBlock(`知识点详情：${tag.label}`, content, rows, refsOf(o)),
      suggestionBlock('可以继续问：\n· 这次历史哪道题失分最多\n· 有哪些知识点标签')
    ],
    'COMPLETE',
    []
  );
}

async function handleReportsAndImports(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  const reportListCue = /(报告)/.test(t) && /(有哪些|列出|历史|记录|导出过|生成过|最近|全部|查看|列表|多少份)/.test(t);
  const importListCue = /(导入)/.test(t) && /(历史|记录|批次|最近|有哪些|哪些|日志|情况|上次|几次)/.test(t) && !/(如何|怎么|怎样|失败怎么办|怎么办)/.test(t);
  if (reportListCue) {
    const out = await callChecked(deps, 'local_get_report_history', { limit: 50 });
    if (out.blocked) return out.blocked;
    const o = out.out!;
    if (o.state !== 'OK' || !o.localRows.length) {
      return deps.wrap(
        [
          narrativeBlock('报告记录', '当前还没有导出报告记录。可在“历史考试”导出讲评报告、在“学生”页导出个人报告、在“教学跟进”页导出跟进汇总。'),
          suggestionBlock('可以继续问：\n· 如何导出讲评报告？\n· 最近一次历史考试整体情况')
        ],
        'COMPLETE',
        []
      );
    }
    const rows = o.localRows.map((r) => ({
      类型: str(r.typeLabel),
      状态: str(r.statusLabel),
      范围: str(r.filterSummary) || '—',
      文件: str(r.fileRef) || '—',
      生成时间: str(r.createdAt).replace('T', ' ').slice(0, 16)
    }));
    return deps.wrap(
      [
        factBlock('导出报告记录', `共 ${str(o.totalCount ?? rows.length)} 份报告记录，其中已导出 ${str(o.summary?.exportedCount ?? 0)} 份。`, rows, refsOf(o)),
        suggestionBlock('可以继续问：\n· 如何导出讲评报告？\n· 最近一次历史考试整体情况')
      ],
      'COMPLETE',
      []
    );
  }
  if (importListCue) {
    const out = await callChecked(deps, 'local_get_import_history', { limit: 50 });
    if (out.blocked) return out.blocked;
    const o = out.out!;
    if (o.state !== 'OK' || !o.localRows.length) {
      return deps.wrap(
        [
          narrativeBlock('导入记录', '当前还没有导入批次记录。可打开“数据导入中心”导入名册、成绩单或逐题分析表。'),
          suggestionBlock('可以继续问：\n· 如何导入一份历史成绩单？\n· 如何导入学生花名册？')
        ],
        'COMPLETE',
        []
      );
    }
    const rows = o.localRows.map((r) => ({
      时间: str(r.createdAt).replace('T', ' ').slice(0, 16),
      类型: str(r.kindLabel),
      状态: str(r.stateLabel),
      涉及考试: str(r.examName) || '—',
      文件: snippet(r.fileNames, 50) || '—',
      数量概要: str(r.countsSummary) || '—',
      问题数: num(r.issueCount) ?? 0
    }));
    const s = o.summary || {};
    return deps.wrap(
      [
        factBlock(
          '数据导入记录',
          `共 ${str(o.totalCount ?? rows.length)} 个导入批次：已提交 ${str(s.committedCount ?? 0)}、失败 ${str(s.failedCount ?? 0)}、已撤回 ${str(s.revertedCount ?? 0)}。`,
          rows,
          refsOf(o)
        ),
        suggestionBlock('可以继续问：\n· 如何导入一份历史成绩单？\n· 导入失败或待核对怎么办？\n· 最近一次考试整体情况')
      ],
      'COMPLETE',
      []
    );
  }
  return null;
}

async function handleAiActivity(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  const diagCue = /(诊断任务|教学诊断|诊断草稿)/.test(t) && !/(生成|创建|新建)/.test(t);
  const draftCue = /(ai草稿|草稿)/.test(t) && /(有哪些|列出|历史|记录|列表|全部|最近|查看)/.test(t) && !/(生成|写|起草)/.test(t);
  const sessionCue = /(会话|对话)/.test(t) && /(有哪些|列出|历史|记录|列表|全部|最近|查看|几次)/.test(t);
  if (!diagCue && !draftCue && !sessionCue) return null;
  const rows: TableRow[] = [];
  const warnings: string[] = [];
  if (diagCue || (!draftCue && !sessionCue)) {
    try {
      const tasks = deps.host.listDiagnosticTasks ? deps.host.listDiagnosticTasks({ limit: 20 }) : [];
      for (const task of tasks) {
        rows.push({
          类型: '教学诊断任务',
          名称: str(task.title),
          状态: DIAG_STATUS_LABEL[str(task.status)] || str(task.status),
          数据版本: task.dataRevision !== undefined ? `R${task.dataRevision}` : '—',
          更新时间: str(task.updatedAt || task.createdAt || '').replace('T', ' ').slice(0, 16),
          说明: task.error ? snippet(task.error, 40) : task.status === 'AWAITING_REVIEW' ? '等待教师审核确认' : ''
        });
      }
    } catch {
      warnings.push('读取诊断任务失败');
    }
  }
  if (draftCue) {
    try {
      const drafts = await deps.host.deps.bridge.listDrafts({});
      for (const d of drafts) {
        rows.push({
          类型: str(d.draftKind) === 'REPORT' ? '讲评草稿' : '跟进草稿',
          名称: snippet(d.body, 40) || '未命名草稿',
          状态: DRAFT_STATE_LABEL[str(d.state)] || str(d.state),
          数据版本: '—',
          更新时间: str(d.updatedAt || d.createdAt || '').replace('T', ' ').slice(0, 16),
          说明: '草稿需教师审核确认，不自动写入正式记录'
        });
      }
    } catch {
      warnings.push('读取草稿失败');
    }
  }
  if (sessionCue) {
    try {
      const sessions = await deps.host.deps.bridge.listSessions({ limit: 20 });
      for (const sess of sessions) {
        rows.push({
          类型: 'AI 会话',
          名称: str(sess.title) || '未命名会话',
          状态: `${str(sess.messageCount ?? 0)} 条消息`,
          数据版本: '—',
          更新时间: str(sess.updatedAt || '').replace('T', ' ').slice(0, 16),
          说明: '可在 AI 助教左侧会话列表查看'
        });
      }
    } catch {
      warnings.push('读取会话失败');
    }
  }
  if (!rows.length) {
    return deps.wrap(
      [
        narrativeBlock('AI 记录', '当前还没有教学诊断任务、AI 草稿或相关会话记录。完成一次数据查询后，可在回答上方点击“生成讲评草稿/生成跟进草稿”，或到教学诊断任务中创建。'),
        suggestionBlock('可以继续问：\n· 如何生成讲评草稿？\n· 最近一次历史考试整体情况')
      ],
      'COMPLETE',
      warnings
    );
  }
  return deps.wrap(
    [
      factBlock('AI 会话 / 草稿 / 诊断任务', '以下均为本地记录；草稿与诊断任务不会自动写入正式业务数据。', rows, []),
      suggestionBlock('可以继续问：\n· 最近一次历史考试整体情况\n· 有哪些教学跟进')
    ],
    'COMPLETE',
    warnings.length ? ['AI_ACTIVITY_READ_PARTIAL'] : []
  );
}

async function handleStudentDossier(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  if (!deps.targetStudentId) return null;
  const t = norm(deps.text);
  const stuName = deps.run.idToEntity.get(deps.targetStudentId)?.label || '';
  const stripped = stuName ? t.split(norm(stuName)).join('').replace(/[，。？?！!、\s]/g, '') : t;
  const dossierCue = /(档案|画像|所有|全部|整体|总结|概况|情况)/.test(t) || /^(他|她|该生)?(怎么样|如何)?$/.test(stripped);
  const explicitOther = Boolean(deps.explicitSubject) || /(成绩|分数|排名|名次|趋势|同步|跟进|题|失分|错题|知识点|关注)/.test(t);
  if (!dossierCue || explicitOther) return null;
  const profileOut = await callChecked(deps, 'get_student_profile', { studentId: deps.targetStudentId });
  if (profileOut.blocked) return profileOut.blocked;
  const p = profileOut.out!;
  const blocks: AnswerBlock[] = [];
  let profileText = `${stuName || '该生'}暂无有效成绩记录。`;
  if (p.state === 'OK' && p.localRows.length) {
    const preferredSubj = deps.explicitSubject || deps.subjectCode || 'history';
    const preferredRows = p.localRows.filter((r) => str(r.subjectCode) === preferredSubj || str(r.metricCode).includes(`:${preferredSubj}:`));
    const rowsForDossier = preferredRows.length ? preferredRows : p.localRows;
    const scopeNote = preferredRows.length ? `默认优先展示${subjectLabel(preferredSubj)}成绩，如需其他学科请指明科目。` : '';
    const cleanRows = rowsForDossier.map((r) => {
      const ranks = Array.isArray(r.ranks) ? (r.ranks as Array<Record<string, unknown>>) : [];
      const rk = ranks.find((x) => typeof x.rankValue === 'number' && x.status === 'VALID') || ranks.find((x) => typeof x.rankValue === 'number');
      const scopeMap: Record<string, string> = { CLASS: '班排名', SCHOOL: '校排名', DISTRICT: '区县排名', CITY: '市排名', PROVINCE: '省排名', OTHER: '其他' };
      return {
        考试: str(r.examName) || (typeof r.examId === 'string' ? deps.run.idToEntity.get(r.examId)?.label || '' : '') || str(r.examDate),
        日期: str(r.examDate),
        科目: str(r.metricLabel || r.metricCode),
        分数: gPoints(r.pointsU),
        '得分率(%)': round(num(r.scoreRate), 1),
        名次: rk && typeof rk.rankValue === 'number' ? rk.rankValue : null,
        排名范围: rk && rk.scopeType ? scopeMap[String(rk.scopeType)] || String(rk.scopeType) : '—',
        状态: VALUE_STATUS_LABEL[str(r.valueStatus)] || str(r.valueStatus)
      };
    });
    const historyCount = rowsForDossier.filter((r) => str(r.subjectCode) === 'history' && r.valueStatus === 'VALID').length;
    profileText = `共查询到 ${cleanRows.length} 条成绩记录（历史有效成绩 ${historyCount} 条）。${scopeNote}`;
    blocks.push(factBlock(`${stuName || '学生'}成绩概览`, profileText, cleanRows, refsOf(p)));
  } else {
    blocks.push(limitationBlock(`${stuName || '该生'}暂无有效成绩记录（可能缺考、未选考或尚未导入成绩）。`, '暂无成绩'));
  }
  const fOut = await callChecked(deps, 'local_get_followup_details', { studentId: deps.targetStudentId, limit: 20 });
  if (fOut.out && fOut.out.state === 'OK' && fOut.out.localRows.length) {
    const fRows = fOut.out.localRows.map((r) => ({
      状态: str(r.stateLabel),
      关联考试: str(r.examName) || '—',
      跟进原因: snippet(r.reason, 70) || '—',
      记录数: num(r.entryCount) ?? 0,
      最近记录: str(r.latestEntryDate) || '—'
    }));
    blocks.push(factBlock(`${stuName || '学生'}的教学跟进`, `共 ${fRows.length} 条跟进记录。`, fRows, refsOf(fOut.out)));
  }
  blocks.push(suggestionBlock('可以继续问：\n· 他的历史成绩趋势\n· 他哪道题失分最多\n· 他的跟进记录有哪些'));
  return deps.wrap(blocks, p.state === 'OK' ? 'COMPLETE' : 'PARTIAL', p.state === 'OK' ? [] : ['NO_DATA']);
}

function gPoints(pointsU: unknown): number | null {
  return typeof pointsU === 'number' && Number.isFinite(pointsU) ? round(pointsU / 10000, 2) : null;
}

function extractExplicitSearchQuery(text: string): string | undefined {
  const quoted = text.match(/[“"「『]([^”"」』]{1,40})[”"」』]/);
  if (quoted && /(搜索|检索|查找|找|查|有关|关于|包含|提到)/.test(text)) return quoted[1].trim();
  const m = text.match(/(?:搜索|检索|查找|找一下|找找|查一下|帮我找|找)\s*[“"「『]?([^，。？?！!\n]{1,30})/);
  if (!m) return undefined;
  let q = m[1].trim().replace(/[“"」』”]/g, '');
  q = q.replace(/^(?:关于|有关|包含|提到)/, '').replace(/(?:的)?(?:记录|内容|信息|资料|数据|在哪里|在哪|在哪儿|是什么|有哪些)$/, '').trim();
  if (!q || q.length < 1) return undefined;
  if (/^(学生|班级|考试|成绩|分数|报告|跟进|知识点|标签|题|记录)$/.test(q)) return undefined;
  return q.slice(0, 40);
}

function extractFallbackSearchTerms(text: string): string[] {
  const raw = text.trim();
  const out: string[] = [];
  const quoted = raw.match(/[“"「『]([^”"」』]{1,40})[”"」』]/);
  if (quoted) out.push(quoted[1].trim());
  const stop = /(请问|请教|帮我|帮忙|一下|我想知道|想知道|告诉我|查一下|查询|查看|看看|关于|有关|是什么|怎么样|如何|怎么|怎样|哪些|哪个|多少|是否|有没有|可以|能否|以及|和|与|的|了|吗|呢|吧|啊|在|里|中|最近|所有|全部|记录|情况|信息|数据|内容|资料|软件里|系统里|工作区里)/g;
  const stripped = raw.replace(stop, ' ').replace(/[，。？?！!、；;：:（）()「」『』“”"'']/g, ' ').trim();
  for (const part of stripped.split(/\s+/).map((s) => s.trim()).filter((s) => s.length >= 2)) {
    if (part.length <= 30 && !out.includes(part)) out.push(part);
  }
  if (!out.length && raw.length >= 2) out.push(raw.slice(0, 24));
  return out.slice(0, 3);
}

async function handleSearchQuery(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const q = extractExplicitSearchQuery(deps.text);
  if (!q) return null;
  const out = await callChecked(deps, 'local_search', { query: q, limit: 30 });
  if (out.blocked) return out.blocked;
  const o = out.out!;
  if (o.state !== 'OK' || !o.localRows.length) return null;
  const rows = o.localRows.map((r) => ({
    类型: str(r.kindLabel || r.kind),
    标题: str(r.title),
    摘要: str(r.snippet),
    提示: str(r.hint)
  }));
  return deps.wrap(
    [
      factBlock(`全文检索：“${q}”`, `共命中 ${o.totalCount ?? rows.length} 条记录（学生、班级、考试、试题/题干、知识点标签、教学跟进、备注、报告、导入文件、AI 草稿/会话）。`, rows, refsOf(o)),
      suggestionBlock('可以继续问：\n· 工作区数据总览\n· 最近一次历史考试整体情况')
    ],
    'COMPLETE',
    []
  );
}

const PAGE_LABELS: Record<string, string> = {
  dashboard: '今日工作台',
  exams: '历史考试',
  'exam-detail': '历史考试详情',
  students: '学生列表',
  'student-detail': '学生详情',
  compare: '考试对比',
  questions: '试题与逐题分析',
  'question-analysis': '试题与逐题分析',
  followup: '教学跟进',
  followups: '教学跟进',
  data: '数据导入中心',
  assistant: 'AI 助教',
  settings: '设置'
};

function summarizePreviousAnswer(text: string): string[] {
  const lines = text.split(/\n+/).map((l) => l.replace(/^【(.+?)】$/, '$1').trim()).filter(Boolean);
  const picked: string[] = [];
  for (const line of lines) {
    if (/^数据版本\s*R/.test(line)) continue;
    if (/^查询对象[:：]/.test(line)) continue;
    if (line.length < 4) continue;
    if (picked.some((p) => p === line)) continue;
    picked.push(line.length > 100 ? `${line.slice(0, 100)}…` : line);
    if (picked.length >= 6) break;
  }
  return picked;
}

async function handleConversationFollowup(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const t = norm(deps.text);
  const hist = deps.run.recentHistory || [];
  const lastAssistant = [...hist].reverse().find((m) => m.role === 'assistant');
  const lastUser = [...hist].reverse().find((m) => m.role === 'user');
  const lastAssistantText = (lastAssistant ? lastAssistant.localText || lastAssistant.text : '').trim();

  if (/^(请|帮我|给我)?(总结|概括|归纳|梳理|提炼|小结|摘要)(一下|下|一下子)?[。.!！?？]*$/.test(t)) {
    if (!lastAssistantText) {
      return deps.wrap(
        [narrativeBlock('总结上一条回答', '当前会话还没有上一条可总结的回答。先问一个数据问题（例如“最近一次历史考试整体情况”），我回答后你可以再说“总结下”。')],
        'COMPLETE',
        []
      );
    }
    const points = summarizePreviousAnswer(lastAssistantText);
    const q = lastUser ? (lastUser.localText || lastUser.text).slice(0, 60) : '上一条问题';
    return deps.wrap(
      [
        narrativeBlock(
          '上一条回答要点总结',
          `针对问题“${q}”的回答要点：\n${points.map((p, i) => `${i + 1}. ${p}`).join('\n') || lastAssistantText.slice(0, 200)}`
        ),
        suggestionBlock('可以继续问：\n· 详细说说\n· 这次历史前5名是谁\n· 有哪些教学跟进')
      ],
      'COMPLETE',
      []
    );
  }

  if (/^(继续|还有呢|然后呢|详细说说|展开说说|具体说说|再说说|再具体点|详细一点|为什么)[。.!！?？]*$/.test(t) && lastAssistantText) {
    const full = lastAssistantText.length > 1800 ? `${lastAssistantText.slice(0, 1800)}…` : lastAssistantText;
    return deps.wrap(
      [
        narrativeBlock('上一条回答详情', full),
        suggestionBlock('可以继续问：\n· 总结下\n· 这次历史前5名是谁\n· 最难的题是哪几道')
      ],
      'COMPLETE',
      []
    );
  }

  if (/(刚才|上一个问题|上一句|我(?:刚才)?问了什么|前面(?:的)?问题|之前问了什么)/.test(t)) {
    const recentUsers = hist.filter((m) => m.role === 'user').slice(-4).reverse();
    if (!recentUsers.length) {
      return deps.wrap([narrativeBlock('会话记录', '当前会话还没有更早的提问记录。')], 'COMPLETE', []);
    }
    return deps.wrap(
      [narrativeBlock('本会话最近的提问', recentUsers.map((m, i) => `${i + 1}. ${m.localText || m.text}`).join('\n'))],
      'COMPLETE',
      []
    );
  }

  return null;
}

async function handleCurrentPage(deps: LocalAssistantDeps): Promise<LocalPlanResult> {
  const ctx = deps.run.frozenContext;
  const pageId = ctx.pageId || 'dashboard';
  const pageLabel = PAGE_LABELS[pageId] || pageId;
  const classId = deps.run.targetClassId || ctx.classId;
  const className = classId ? deps.run.idToEntity.get(classId)?.label : undefined;
  const examId = ctx.examId || deps.run.targetExamId;
  const examName = examId ? deps.run.idToEntity.get(examId)?.label : undefined;
  const stuId = deps.targetStudentId || ctx.studentId;
  const stuName = stuId ? deps.run.idToEntity.get(stuId)?.label : undefined;
  const subjectName = subjectLabel(deps.subjectCode || ctx.subjectCode || 'history') || '历史';
  const scopeParts = [
    className ? `班级：${className}` : '',
    examName ? `考试：${examName}` : '',
    stuName ? `学生：${stuName}` : '',
    `学科：${subjectName}`
  ].filter(Boolean);
  const blocks: AnswerBlock[] = [
    narrativeBlock('当前页面与范围', `你当前在“${pageLabel}”页面，数据版本 R${deps.run.runRevision}。${scopeParts.join('；')}。`)
  ];

  if (examId) {
    const overview = await handleExamOverview(deps);
    if (overview) {
      for (const b of overview.blocks) {
        if (b.type === 'fact-table' || (b.type === 'limitation' && blocks.length < 2)) blocks.push(b);
      }
    }
  } else if (stuId) {
    const pOut = await callChecked(deps, 'get_student_profile', { studentId: stuId });
    if (!pOut.blocked && pOut.out && pOut.out.state === 'OK' && pOut.out.localRows.length) {
      const rows = pOut.out.localRows
        .filter((r) => str(r.subjectCode) === 'history' || str(r.metricCode).includes(':history:'))
        .slice(0, 12)
        .map((r) => ({
          考试: str(r.examName) || str(r.examDate),
          科目: str(r.metricLabel || r.metricCode),
          分数: gPoints(r.pointsU),
          状态: VALUE_STATUS_LABEL[str(r.valueStatus)] || str(r.valueStatus)
        }));
      if (rows.length) {
        blocks.push(factBlock(`${stuName || '当前学生'}的历史成绩`, `共 ${rows.length} 条历史成绩记录（本地真实数据）。`, rows, refsOf(pOut.out)));
      }
    }
  } else {
    const ov = await callChecked(deps, 'local_workspace_overview', {});
    if (!ov.blocked && ov.out && ov.out.state === 'OK' && ov.out.localRows.length) {
      blocks.push(factBlock('当前工作区数据概览', '以下为当前工作区已有数据（本地真实统计）。', ov.out.localRows as TableRow[], refsOf(ov.out)));
    }
  }

  blocks.push(
    suggestionBlock('可以继续问：\n· 最近一次历史考试整体情况\n· 这次历史前5名是谁\n· 最难的题是哪几道\n· 有哪些教学跟进\n· 如何导入一份历史成绩单？')
  );
  return deps.wrap(blocks, 'COMPLETE', []);
}

/**
 * High-priority local intents: help/how-to, overview, lists, search, ranking, question analysis,
 * followups, knowledge, reports/imports, AI activity, student dossier.
 * Returns null to let the legacy deterministic branches handle their specific intents.
 */
export async function handleLocalPreIntents(deps: LocalAssistantDeps): Promise<LocalPlanResult | null> {
  const text = deps.text;
  const t = norm(text);

  // 0) Greeting / capability overview
  if (isGreetingOrCapability(text)) return answerWelcome(deps);

  // 0.5) Multi-turn follow-ups ("总结下", "详细说说", "我刚才问了什么") using recent session history
  const followup = await handleConversationFollowup(deps);
  if (followup) return followup;

  // 0.6) "当前界面/这个页面有什么" — describe current page scope with real data
  if (/(当前|这个|本|现在)(?:界面|页面)|(?:界面|页面)(?:上|里|中)?(?:有|内容)|本页/.test(t)) {
    return handleCurrentPage(deps);
  }

  // 1) Help / how-to questions (never blocked as write intent when asking how to do something)
  if (isHowToQuestion(text)) {
    const help = matchHelpEntry(text);
    if (help) return answerHelp(deps, help);
  }
  // Direct imperative export/generate (without list cue): guide to the button/page instead of a dead end.
  if (/^(?:请)?(?:帮我)?(?:导出|生成|起草)/.test(text.trim()) && !/(哪些|多少|有哪些|列出|历史|记录|列表|导出过|生成过)/.test(t)) {
    if (/草稿/.test(t)) return answerDraftGuidance(deps);
    if (/报告/.test(t)) {
      const help = matchHelpEntry('如何导出讲评报告');
      if (help) return answerHelp(deps, help);
    }
  }
  // 2) Explicit draft generation request (e.g. "根据当前证据生成一份跟进草稿")
  if (/(生成|写|起草|出一份).*(草稿|报告)|(讲评|跟进|诊断)草稿/.test(t)) {
    if (!/(有哪些|列出|列表|历史记录)/.test(t)) return answerDraftGuidance(deps);
  }

  // 3) Followup details / followup list (attention signals keep legacy branch)
  const followupResult = await handleFollowupDetails(deps);
  if (followupResult) return followupResult;

  // 4) AI activity lists
  const aiActivity = await handleAiActivity(deps);
  if (aiActivity) return aiActivity;

  // 5) Reports / imports history
  const reportsImports = await handleReportsAndImports(deps);
  if (reportsImports) return reportsImports;

  // 6) Full-text search explicit (before knowledge tag matching so "搜索 xx" stays a search)
  const search = await handleSearchQuery(deps);
  if (search) return search;

  // 7) Knowledge tag catalog / specific tag performance (generic "知识点掌握如何" left to legacy)
  const knowledge = await handleKnowledge(deps);
  if (knowledge) return knowledge;

  // 8) Student dossier (only when not asking a specific subject/score/rank/trend/followup/question)
  const dossier = await handleStudentDossier(deps);
  if (dossier) return dossier;

  // 9) Question-level queries (student or class)
  const question = await handleQuestionQuery(deps);
  if (question) return question;

  // 10) Class ranking (before legacy class stats; exclude compare/trend/avg)
  const rankCue = /(前\s*(\d+|[一二两三四五六七八九十]+)|后\s*(\d+|[一二两三四五六七八九十]+)|倒数|最高分|最低分|第一名|第1名|谁是第一|谁考第一|排第一|成绩最好|成绩最差|排名靠前|排名靠后|最后一名|最后1名|末位)/.test(t);
  const notRanking = /(进步|退步|进退步|变化|比较|对比|市排名|校排名|百分位|均分|平均分|及格率)/.test(t);
  if (rankCue && !notRanking) {
    const ranking = await handleRanking(deps);
    if (ranking) return ranking;
  }

  // 11) Exam overview (整体情况，不含均分/及格率问题，那些交给 legacy 班级统计分支)
  const examOverviewCue = /(整体情况|整体概况|考试概况|考试情况|考试总览|这次考试怎么样|这次考试情况|最近一次考试|最近的考试|这次考试怎么样)/.test(t) && !/(均分|平均分|及格率|退步|进步|比较|对比)/.test(t);
  if (examOverviewCue) {
    const overview = await handleExamOverview(deps);
    if (overview) return overview;
  }

  // 12) Simple workspace list/count queries
  if (/(有哪些|列出|所有|全部|列表|目录)/.test(t) && /(考试)/.test(t) && !/(成绩|分数|排名|题|知识点|标签|跟进|报告|导入)/.test(t)) {
    return handleExamList(deps);
  }
  if (/(有哪些|列出|所有|全部|列表|目录|几个|多少).*(班级)|(班级).*(有哪些|列表|几个|多少)/.test(t)) {
    return handleClassList(deps);
  }
  if (/(有哪些|列出|所有|全部|列表|名单|几个|多少).*(学生|同学|名单)|(学生).*(有哪些|名单|几个|多少)|学生名单/.test(t)) {
    return handleStudentList(deps);
  }
  if (/(工作区|全部|所有|整体|全局).*(数据|情况|总览|概览|汇总)|数据总览|数据概览|工作区概览|工作区总览|有哪些数据|有什么数据|都有什么|都有哪些|系统里有什么|软件里有什么|数据总览/.test(t)) {
    return handleOverview(deps);
  }
  if (/^(总览|概览|汇总)$/.test(t)) return handleOverview(deps);

  return null;
}

/**
 * Fallback: never return a dead-end "intent unclear" refusal. Search real records, show workspace overview
 * and concrete suggestions. All numbers remain from real local queries.
 */
export async function handleLocalFallback(deps: LocalAssistantDeps): Promise<LocalPlanResult> {
  const blocks: AnswerBlock[] = [];
  const terms = extractFallbackSearchTerms(deps.text);
  const hits: Array<Record<string, unknown>> = [];
  const hitRefs: string[] = [];
  for (const term of terms) {
    const out = await callChecked(deps, 'local_search', { query: term, limit: 12 });
    if (out.blocked) return out.blocked;
    if (out.out && out.out.state === 'OK') {
      for (const row of out.out.localRows) {
        // The current question is also stored as the session title; do not echo it back as a "hit".
        if (str(row.kind) === 'ai_session' && norm(str(row.title)) === norm(deps.text)) continue;
        const key = `${str(row.kind)}|${str(row.entityId)}|${str(row.title)}`;
        if (!hits.some((h) => `${str(h.kind)}|${str(h.entityId)}|${str(h.title)}` === key)) hits.push(row);
        hitRefs.push(...refsOf(out.out));
      }
    }
    if (hits.length >= 12) break;
  }
  if (hits.length) {
    const rows = hits.slice(0, 20).map((r) => ({
      类型: str(r.kindLabel || r.kind),
      标题: str(r.title),
      摘要: str(r.snippet),
      提示: str(r.hint)
    }));
    const outRefs = [...new Set(hitRefs)].slice(0, 60);
    blocks.push(
      narrativeBlock(
        '本地检索结果',
        `我没有把这个问题归入固定查询模板，而是在本工作区全部数据中检索了关键词：${terms.map((x) => `“${x}”`).join('、') || '（无）'}，命中 ${hits.length} 条记录。`
      )
    );
    blocks.push(factBlock('全量数据检索命中', `以下是按关键词检索到的真实记录（局部命中，不是完整统计）。`, rows, outRefs));
  } else {
    blocks.push(
      narrativeBlock(
        '本地检索助手说明',
        `这个问题我没有匹配到具体的业务数据查询。这里的本地检索助手可以针对整个软件的数据提问：班级、学生、各场考试、成绩/排名/趋势、逐题失分、知识点与题型标签、教学跟进、报告、导入记录、AI 会话/草稿/诊断任务，以及软件操作问题（如如何导入历史成绩单）。下面先列出当前工作区已有的数据，你可以直接点选示例问题，或换一种更具体的说法。`
      )
    );
  }
  const ovOut = await callChecked(deps, 'local_workspace_overview', {});
  if (ovOut.blocked) return ovOut.blocked;
  if (ovOut.out && ovOut.out.state === 'OK' && ovOut.out.localRows.length) {
    blocks.push(factBlock('当前工作区数据概览', `数据版本 R${deps.run.runRevision}。`, ovOut.out.localRows as TableRow[], refsOf(ovOut.out)));
  }
  blocks.push(
    suggestionBlock(
      [
        '可以直接这样问：',
        '· 工作区数据总览',
        '· 最近一次历史考试整体情况',
        '· 这次历史前5名是谁',
        '· 最难的题是哪几道',
        '· 有哪些教学跟进',
        '· 如何导入一份历史成绩单？'
      ].join('\n')
    )
  );
  return deps.wrap(blocks, hits.length || (ovOut.out && ovOut.out.state === 'OK') ? 'COMPLETE' : 'PARTIAL', hits.length || (ovOut.out && ovOut.out.state === 'OK') ? [] : ['NO_DATA']);
}

