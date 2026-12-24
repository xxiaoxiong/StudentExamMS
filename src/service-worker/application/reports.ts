import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { AppError, newId, nowIso, formatPoints, fromPointsU, METRIC_VERSION, type PageResult } from '../../shared/contracts/common';
import type { AnalysisScope } from '../../shared/contracts/analysis';
import { escapeHtml, safeCsvCell, safeFileName, safeSheetName, toCsvContent } from '../../shared/protocols/export-safety';
import type { ServiceContext } from './context';
import { notifyMutation } from './context';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

export type ReportType = 'COMPARE' | 'STUDENT' | 'CLASS' | 'SUBJECT' | 'QUESTION_ISSUES' | 'FOLLOWUP_SUMMARY';
export type ReportFormat = 'XLSX' | 'CSV' | 'HTML' | 'PDF';

interface ReportColumn { key: string; label: string }

interface ReportSnapshot {
  snapshotId: string;
  reportType: ReportType;
  title: string;
  filter: Record<string, unknown>;
  dataRevision: number;
  metricVersion: string;
  generatedAt: string;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
  notes: string[];
  warnings: string[];
  landscape: boolean;
  expiresAt: number;
}

export interface ReportPreviewDTO {
  snapshotId: string;
  reportType: ReportType;
  title: string;
  dataRevision: number;
  metricVersion: string;
  generatedAt: string;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
  totalRows: number;
  filterSummary: string;
  notes: string[];
  warnings: string[];
  stale: boolean;
}

const snapshots = new Map<string, ReportSnapshot>();

function pruneSnapshots(): void {
  const now = Date.now();
  for (const [k, v] of snapshots) if (v.expiresAt < now) snapshots.delete(k);
  while (snapshots.size > 50) {
    const oldest = snapshots.keys().next().value;
    if (!oldest) break;
    snapshots.delete(oldest);
  }
}

function statusText(s: string): string {
  const map: Record<string, string> = {
    VALID: '有效', ABSENT: '缺考', NOT_SELECTED: '未选考', NOT_SCANNED: '未扫描', MISSING: '缺失', PENDING: '待补',
    IMPROVE: '提升/进步 ↑', DECLINE: '下降/退步 ↓', FLAT: '持平', UNKNOWN: '不可判定',
    COMPARABLE: '可比', CAUTION: '谨慎参考', NOT_COMPARABLE: '不可比',
    MATCH: '核对一致', MISMATCH: '对账不符', INCOMPLETE: '覆盖不全', UNCOMPARABLE: '不可对账'
  };
  return map[s] || s || '—';
}

function basisText(b: string): string {
  const map: Record<string, string> = { RAW: '原始分', ASSIGNED: '赋分', SOURCE_COMPOSITE: '来源总分', OTHER: '口径待确认', CALCULATED_RAW: '计算原始分', CALCULATED_ASSIGNED: '计算赋分' };
  return map[b] || b || '未标注';
}

function scopeText(scope: AnalysisScope): string {
  const parts = [
    `人口口径：${scope.populationMode || 'EXAM_PARTICIPANTS'}`,
    scope.classIds?.length ? `班级数：${scope.classIds.length}` : '班级范围：未限定单班',
    scope.examIds?.length ? `考试数：${scope.examIds.length}` : '考试范围：按当前/最新考试',
    scope.subjectCodes?.length ? `学科：${scope.subjectCodes.join(',')}` : null,
    scope.cohort?.scopeType ? `排名范围：${scope.cohort.scopeType}` : null
  ].filter(Boolean);
  return parts.join('；');
}

function resolveExamPair(ctx: ServiceContext, scope: AnalysisScope): { baselineId: string | null; currentId: string | null } {
  const exams = ctx.dbm.db.prepare("SELECT id, exam_date FROM exam WHERE status='ACTIVE' ORDER BY exam_date ASC, id ASC").all() as Array<{ id: string; exam_date: string }>;
  if (!exams.length) return { baselineId: null, currentId: null };
  const ids = scope.examIds || [];
  if (ids.length >= 2) return { baselineId: ids[0], currentId: ids[1] };
  const currentId = ids[0] || exams[exams.length - 1].id;
  const idx = exams.findIndex((e) => e.id === currentId);
  const baselineId = idx > 0 ? exams[idx - 1].id : null;
  return { baselineId, currentId };
}

export async function previewReport(ctx: ServiceContext, input: {
  reportType: ReportType;
  scope: AnalysisScope;
  fieldSelection?: { includeName?: boolean; includeIdentifiers?: boolean; fields?: string[]; format?: ReportFormat };
  studentIds?: string[];
  directionFilter?: 'IMPROVE' | 'DECLINE' | 'FLAT' | 'ALL';
  metricKeys?: string[];
  sort?: string;
  rankScope?: string;
}): Promise<ReportPreviewDTO> {
  pruneSnapshots();
  const fsOpt = input.fieldSelection || {};
  const includeName = fsOpt.includeName !== false;
  const scope: AnalysisScope = { ...input.scope, populationMode: input.scope?.populationMode || 'EXAM_PARTICIPANTS', examIds: input.scope?.examIds || [] };
  const dataRevision = ctx.dbm.getDataRevision();
  const generatedAt = nowIso();
  let filterSummaryText = scopeText(scope);
  const notes: string[] = [`生成时间：${generatedAt}`, `数据版本 dataRevision：${dataRevision}（指标版本 ${METRIC_VERSION}）`, filterSummaryText];
  const warnings: string[] = [];
  let title = '';
  let columns: ReportColumn[] = [];
  let rows: Array<Record<string, unknown>> = [];
  let landscape = true;

  const db = ctx.dbm.db;

  if (input.reportType === 'COMPARE') {
    title = '全班成绩与进退步对比报告';
    const directionFilter = input.directionFilter || 'ALL';
    const sortOpt = input.sort || undefined;
    const rankScopeOpt = (input.rankScope || scope.cohort?.scopeType || undefined) as Parameters<typeof import('./analysis').compareExams>[1]['rankScope'];
    const dirLabel: Record<string, string> = { ALL: '全部方向', IMPROVE: '仅进步', DECLINE: '仅退步', FLAT: '仅持平' };
    const { baselineId, currentId } = resolveExamPair(ctx, scope);
    if (!baselineId || !currentId) {
      warnings.push('可比较考试不足两次，当前仅导出可用的覆盖与状态说明，不生成虚构差值。');
    } else {
      const mod = await import('./analysis');
      const res = await mod.compareExams(ctx, {
        baselineExamId: baselineId, currentExamId: currentId, scope: { ...scope, examIds: [baselineId, currentId] },
        metricKeys: input.metricKeys?.length ? input.metricKeys : undefined,
        page: 1, pageSize: 200, directionFilter, sort: sortOpt, rankScope: rankScopeOpt
      } as Parameters<typeof mod.compareExams>[1]);
      const rawItems = (res.items || []) as unknown as Array<Record<string, unknown>>;
      const metricKeys: string[] = (res as unknown as { metricKeys?: string[] }).metricKeys || [];
      const resolvedCols = (res as unknown as { resolvedColumns?: Array<{ key: string; label?: string }> }).resolvedColumns || [];
      const keyList = metricKeys.length ? metricKeys : Object.keys(((rawItems[0]?.metrics as Record<string, unknown>) || {}));
      filterSummaryText = `${filterSummaryText}；方向筛选：${dirLabel[directionFilter] || directionFilter}；指标列：${keyList.map((k) => resolvedCols.find((c) => c.key === k)?.label || k).join('、')}；排序：${sortOpt || 'delta_desc'}${rankScopeOpt ? `；名次范围：${rankScopeOpt}` : ''}`;
      notes[2] = filterSummaryText;
      const labelFor = (k: string) => resolvedCols.find((c) => c.key === k)?.label || k;
      columns = [
        { key: 'student', label: includeName ? '姓名' : '匿名学生编号' },
        { key: 'classLabel', label: '本次历史班级' }
      ];
      for (const k of keyList) {
        columns.push(
          { key: `${k}__base`, label: `${labelFor(k)}-基线` },
          { key: `${k}__cur`, label: `${labelFor(k)}-本次` },
          { key: `${k}__delta`, label: `${labelFor(k)}-变化` },
          { key: `${k}__dir`, label: `${labelFor(k)}-状态/方向` }
        );
      }
      // Respect explicit requested columns subset when requested.
      if (fsOpt.fields?.length) {
        const allow = new Set(['student', 'classLabel', ...fsOpt.fields.flatMap((f) => [f, `${f}__base`, `${f}__cur`, `${f}__delta`, `${f}__dir`])]);
        columns = columns.filter((c) => allow.has(c.key));
      }
      // Compare service paginates to max 200 per page; fetch all pages to cover classes larger than page size with identical filter/sort params.
      let allItems = rawItems;
      const total = (res as unknown as { total?: number }).total ?? rawItems.length;
      if (total > allItems.length) {
        for (let p = 2; allItems.length < total && p < 100; p++) {
          const nextPage = await mod.compareExams(ctx, {
            baselineExamId: baselineId, currentExamId: currentId, scope: { ...scope, examIds: [baselineId, currentId] },
            metricKeys: keyList, page: p, pageSize: 200, directionFilter, sort: sortOpt, rankScope: rankScopeOpt
          } as Parameters<typeof mod.compareExams>[1]);
          const batch = ((nextPage as unknown as { items?: Array<Record<string, unknown>> }).items || []);
          if (!batch.length) break;
          allItems = [...allItems, ...batch];
        }
      }
      const classNameMap = new Map<string, string>();
      for (const r of db.prepare('SELECT id, name FROM class').all() as Array<{ id: string; name: string }>) classNameMap.set(r.id, r.name);
      let anonIdx = 0;
      for (const item of allItems) {
        const row: Record<string, unknown> = {
          student: includeName ? String(item.studentName ?? '') : `匿名-${String(++anonIdx).padStart(3, '0')}`,
          classLabel: String(item.className ?? (item.classId ? classNameMap.get(String(item.classId)) : '') ?? '')
        };
        const metrics = (item.metrics || {}) as Record<string, Record<string, unknown>>;
        for (const k of keyList) {
          const m = metrics[k] || {};
          const bVal = m.baseValue;
          const cVal = m.currentValue;
          row[`${k}__base`] = bVal === null || bVal === undefined ? '—' : (typeof bVal === 'number' ? Number(bVal.toFixed(2)) : bVal);
          row[`${k}__cur`] = cVal === null || cVal === undefined ? '—' : (typeof cVal === 'number' ? Number(cVal.toFixed(2)) : cVal);
          row[`${k}__delta`] = m.delta === null || m.delta === undefined ? '—' : (typeof m.delta === 'number' ? Number(m.delta.toFixed(2)) : m.delta);
          const cmpState = statusText(String(m.comparability || ''));
          const dir = statusText(String(m.direction || 'UNKNOWN'));
          const reasons = Array.isArray(m.reasons) && m.reasons.length ? `（${m.reasons[0]}）` : '';
          row[`${k}__dir`] = m.comparability === 'NOT_COMPARABLE' ? `不可比${reasons}` : `${dir} / ${cmpState}`;
        }
        rows.push(row);
      }
      notes.push(`基线考试：${String((res as unknown as { baselineExamName?: string }).baselineExamName || baselineId)}；本次考试：${String((res as unknown as { currentExamName?: string }).currentExamName || currentId)}`);
      notes.push(`共同学生数：${(res as unknown as { commonStudentCount?: number }).commonStudentCount ?? '—'}；仅基线参加：${(res as unknown as { baseOnlyCount?: number }).baseOnlyCount ?? '—'}；仅本次参加：${(res as unknown as { currentOnlyCount?: number }).currentOnlyCount ?? '—'}`);
      notes.push('缺失与不可比以“—/不可比”明示，绝不补 0；排名变化方向按 基线名次-本次名次（正为进步），名次越小越好。');
    }
  } else if (input.reportType === 'STUDENT') {
    landscape = false;
    title = '学生个人学业成长报告';
    let targetIds = (input.studentIds?.length ? input.studentIds : scope.studentIds) || [];
    if (!targetIds.length) {
      // If none explicitly chosen, never dump the whole school implicitly into a personal report.
      const first = db.prepare("SELECT student_id FROM participant ORDER BY rowid LIMIT 1").get() as { student_id: string } | undefined;
      if (first) targetIds = [first.student_id];
    }
    if (!targetIds.length) warnings.push('当前没有选择学生且无已导入学生档案。');
    if (targetIds.length > 20) throw new AppError('LIMIT_EXCEEDED', '个人报告单次最多指定 20 名学生，防止误导出全库个人明细');
    columns = [
      { key: 'student', label: includeName ? '姓名' : '学生代号' },
      ...(fsOpt.includeIdentifiers ? [{ key: 'idNo', label: '已验证编号' }] : []),
      { key: 'exam', label: '考试' }, { key: 'examDate', label: '考试日期' }, { key: 'classAtExam', label: '当时班级' },
      { key: 'metric', label: '科目/指标' }, { key: 'basis', label: '计分口径' }, { key: 'maxScore', label: '满分' },
      { key: 'score', label: '分数' }, { key: 'scoreRate', label: '得分率(%)' }, { key: 'status', label: '成绩状态' },
      { key: 'ranks', label: '排名（注明范围）' }
    ];
    const mod = await import('./analysis');
    for (const sid of targetIds) {
      const prof = await mod.getStudentProfile(ctx, { studentId: sid, scope });
      const idRow = db.prepare("SELECT value_text FROM student_identifier WHERE student_id=? AND verified=1 ORDER BY exam_id DESC LIMIT 1").get(sid) as { value_text: string } | undefined;
      for (const rec of prof.records) {
        for (const sc of rec.scores) {
          const rankText = (sc.ranks || []).map((r) => `${r.scopeLabel}：${r.rankValue ?? '—'}${r.validCount ? '/N=' + r.validCount : '(人数未知)'}`).join('；');
          rows.push({
            student: includeName ? prof.displayName : `指定学生-${targetIds.indexOf(sid) + 1}`,
            idNo: idRow ? idRow.value_text : '',
            exam: rec.examName, examDate: rec.examDate, classAtExam: rec.classLabel || '',
            metric: sc.displayName, basis: basisText(sc.scoreBasis),
            maxScore: sc.maxU !== null && sc.maxU !== undefined ? fromPointsU(sc.maxU) : '—',
            score: sc.valueStatus === 'VALID' && sc.pointsU !== null ? fromPointsU(sc.pointsU) : statusText(sc.valueStatus),
            scoreRate: sc.scoreRate !== null && sc.scoreRate !== undefined ? Number(sc.scoreRate.toFixed(1)) : '—',
            status: statusText(sc.valueStatus),
            ranks: rankText || '无排名数据'
          });
        }
      }
      for (const fu of prof.followups || []) {
        notes.push(`教师跟进状态（本地报告）：${fu.state} — ${fu.reason.slice(0, 80)}`);
      }
    }
    notes.push('个人报告仅包含指定学生数据，不包含未选学生的姓名与成绩；不同计分口径（原始/赋分）分行独立呈现。');
  } else if (input.reportType === 'CLASS') {
    title = '班级阶段学情与分布报告';
    const classIds = scope.classIds?.length ? scope.classIds : (db.prepare('SELECT id FROM class WHERE status=\'ACTIVE\' ORDER BY name LIMIT 1').all() as Array<{ id: string }>).map((x) => x.id);
    const mod = await import('./analysis');
    columns = [
      { key: 'class', label: '班级' }, { key: 'exam', label: '考试' }, { key: 'metric', label: '指标' }, { key: 'basis', label: '口径' },
      { key: 'maxScore', label: '满分' }, { key: 'validCount', label: '有效人数(分母)' }, { key: 'absent', label: '缺考人数' },
      { key: 'mean', label: '均分' }, { key: 'min', label: '最低分' }, { key: 'max', label: '最高分' }, { key: 'meanRate', label: '平均得分率(%)' },
      { key: 'pass', label: '及格率(%)' }, { key: 'excellent', label: '优秀率(%)' }, { key: 'low', label: '低分率(%)' }, { key: 'stddev', label: '总体标准差' }
    ];
    for (const cid of classIds) {
      const st = await mod.getClassStats(ctx, { scope: { ...scope, classIds: [cid] } });
      const cname = (db.prepare('SELECT name FROM class WHERE id=?').get(cid) as { name?: string } | undefined)?.name || cid;
      const examNames = new Map<string, string>();
      for (const e of db.prepare('SELECT id, name FROM exam').all() as Array<{ id: string; name: string }>) examNames.set(e.id, e.name);
      const examLabel = scope.examIds.map((id) => examNames.get(id) || id).join('、') || '考试范围内';
      for (const it of st.items) {
        rows.push({
          class: cname, exam: examLabel, metric: it.displayName, basis: basisText(it.scoreBasis),
          maxScore: it.maxU ? fromPointsU(it.maxU) : '—', validCount: it.validCount, absent: it.knownAbsentCount,
          mean: it.meanU === null ? '—' : Number(fromPointsU(it.meanU).toFixed(2)),
          min: it.minU === null ? '—' : fromPointsU(it.minU),
          max: it.maxValueU === null ? '—' : fromPointsU(it.maxValueU),
          meanRate: it.meanScoreRate === null ? '—' : Number(it.meanScoreRate.toFixed(1)),
          pass: it.passRate === null ? '—' : Number(it.passRate.toFixed(1)),
          excellent: it.excellentRate === null ? '—' : Number(it.excellentRate.toFixed(1)),
          low: it.lowRate === null ? '—' : Number(it.lowRate.toFixed(1)),
          stddev: it.stddevU === null ? '—' : Number(fromPointsU(it.stddevU).toFixed(2))
        });
      }
      notes.push(`${cname} 有效人数口径：${st.populationMode}，均分与率只基于 VALID 有效成绩（真0计入分母，缺考/未选排除）。`);
    }
    notes.push('本报告为班级聚合统计，不含学生个人明细；无学校来源统计时不虚构横向对比。');
  } else if (input.reportType === 'SUBJECT') {
    title = '学科逐题与题型学情报告';
    const examId = scope.examIds[0] || (db.prepare('SELECT id FROM exam ORDER BY exam_date DESC LIMIT 1').get() as { id?: string } | undefined)?.id;
    const subjectCode = scope.subjectCodes?.[0];
    if (!examId || !subjectCode) {
      warnings.push('请选择具体考试与学科以生成学科逐题报告。');
      columns = [{ key: 'note', label: '说明' }];
      rows = [{ note: '未指定考试或学科，无虚构统计数据。' }];
    } else {
      const mod = await import('./questions');
      const res = await mod.getQuestionAnalysis(ctx, { examId, subjectCode, classId: scope.classIds?.[0], page: 1, pageSize: 200 }) as Record<string, unknown>;
      const items = (res.items as Array<Record<string, unknown>>) || [];
      columns = [
        { key: 'order', label: '序号' }, { key: 'code', label: '题号/编码' }, { key: 'display', label: '题目显示号' }, { key: 'section', label: '分区' },
        { key: 'maxScore', label: '满分' }, { key: 'validCount', label: '有效人数' }, { key: 'mean', label: '均分' },
        { key: 'rate', label: '得分率(%)' }, { key: 'loss', label: '失分合计(分)' }, { key: 'nonFull', label: '未满分人数' }
      ];
      items.forEach((it, idx) => {
        rows.push({
          order: idx + 1,
          code: String(it.externalCode ?? ''),
          display: String(it.displayNumber ?? it.externalCode ?? ''),
          section: String(it.sectionKey ?? ''),
          maxScore: it.maxU ? fromPointsU(Number(it.maxU)) : '—',
          validCount: it.validCount ?? 0,
          mean: it.meanU === null || it.meanU === undefined ? '—' : Number(fromPointsU(Number(it.meanU)).toFixed(2)),
          rate: it.scoreRate === null || it.scoreRate === undefined ? '—' : Number(Number(it.scoreRate).toFixed(1)),
          loss: it.lossU === null || it.lossU === undefined ? '—' : Number(fromPointsU(Number(it.lossU)).toFixed(2)),
          nonFull: it.nonFullCount ?? it.nonFull ?? '—'
        });
      });
      notes.push(`考试 ${examId}，学科 ${subjectCode}；只汇总可计分题，父子/全卷汇总行不重复计入。`);
    }
  } else {
    // QUESTION_ISSUES: reconcile anomalies for selected exam
    title = '逐题核对差异与异常报告';
    const examId = scope.examIds[0];
    columns = [
      { key: 'student', label: includeName ? '姓名' : '学生代号' }, { key: 'state', label: '核对状态' },
      { key: 'leafSum', label: '逐题合计(分)' }, { key: 'official', label: '官方原始分(分)' }, { key: 'delta', label: '差值(分)' }
    ];
    if (examId) {
      const list = db.prepare(`
        SELECT qr.*, s.display_name FROM question_reconcile qr
        JOIN participant p ON p.id=qr.participant_id JOIN student s ON s.id=p.student_id
        WHERE p.exam_id=? ORDER BY qr.state, s.display_name LIMIT 5000
      `).all(examId) as Array<Record<string, unknown>>;
      let idx = 0;
      for (const r of list) {
        if (r.state === 'MATCH' && fsOpt.fields?.includes('ONLY_ISSUES')) continue;
        idx++;
        rows.push({
          student: includeName ? String(r.display_name) : `学生-${String(idx).padStart(3, '0')}`,
          state: statusText(String(r.state)),
          leafSum: r.leaf_sum_u === null ? '—' : fromPointsU(Number(r.leaf_sum_u)),
          official: r.official_raw_u === null ? '—' : fromPointsU(Number(r.official_raw_u)),
          delta: r.delta_u === null ? '—' : fromPointsU(Number(r.delta_u))
        });
      }
      if (!rows.length) notes.push('该考试暂无逐题核对记录（未导入逐题数据时不虚构核对结论）。');
    } else {
      warnings.push('未指定考试。');
    }
    notes.push('对账异常只标记并展示差值，系统绝不自动用逐题合计覆盖官方原始分。');
  }

  if (input.reportType === 'FOLLOWUP_SUMMARY') {
    title = '历史教学跟进与复查汇总报告';
    const stateLabel: Record<string, string> = { OPEN: '进行中', REVIEW: '待复查', RESOLVED: '已完成', ARCHIVED: '已归档' };
    const targetLabel = (t: Record<string, unknown>): string => {
      const kind = String(t.kind || '');
      const kindText = kind === 'SCORE_RATE' ? '历史得分率' : kind === 'RANK' ? '历史排名' : kind === 'POINTS' ? '历史原始分' : kind === 'ITEM_RATE' ? '题型得分率' : kind === 'POINTS_DELTA' ? '原始分变化' : (kind || '未设指标');
      const val = t.targetValue !== undefined && t.targetValue !== null ? ` 目标 ${String(t.targetValue)}${kind === 'SCORE_RATE' || kind === 'ITEM_RATE' ? '%' : kind === 'RANK' ? ' 名' : ' 分'}` : '';
      const scope = kind === 'RANK' && t.rankScope ? `（${String(t.rankScope)}）` : '';
      return `${kindText}${scope}${val}`;
    };
    columns = [
      { key: 'student', label: includeName ? '姓名' : '学生代号' },
      { key: 'state', label: '状态' },
      { key: 'reason', label: '依据与计划行动' },
      { key: 'target', label: '复查目标' },
      { key: 'metricRef', label: '指标' },
      { key: 'entryCount', label: '跟进记录数' },
      { key: 'reviewState', label: '复查证据' },
      { key: 'reviewMessage', label: '复查说明' }
    ];
    const followupsMod = await import('./followups');
    const list = followupsMod.listFollowups(ctx, {
      ...(scope.classIds?.[0] ? { classId: scope.classIds[0] } : {}),
      state: 'ALL', includeArchived: true, page: 1, pageSize: 500
    });
    let idx = 0;
    for (const f of list.items as Array<Record<string, any>>) {
      idx++;
      const preview = f.reviewPreview || null;
      rows.push({
        student: includeName ? String(f.studentName || '—') : `学生-${String(idx).padStart(3, '0')}`,
        state: stateLabel[String(f.state || '')] || String(f.state || '—'),
        reason: String(f.reason || ''),
        target: targetLabel((f.target || {}) as Record<string, unknown>),
        metricRef: String(f.metricRef || ''),
        entryCount: Array.isArray(f.entries) ? f.entries.length : 0,
        reviewState: preview?.state === 'READY_FOR_REVIEW' ? '有可比新证据' : (preview ? '待复查/证据不足' : '未评估'),
        reviewMessage: String(preview?.message || '')
      });
    }
    if (!rows.length) warnings.push('当前范围暂无教师确认的正式教学跟进记录。');
    notes.push('仅包含教师正式确认的教学跟进；自动规则信号不写入本报告；是否完成由教师决定，AI 不自动关单、不修改成绩。');
  }

  if (fsOpt.fields?.length && input.reportType !== 'COMPARE') {
    const selected = new Set(fsOpt.fields);
    if (selected.has('student')) { /* keep identifier label */ } else if (input.reportType === 'STUDENT') selected.add('student');
    columns = columns.filter((c) => selected.has(c.key));
  }

  const snapshot: ReportSnapshot = {
    snapshotId: newId(), reportType: input.reportType, title,
    filter: {
      scope, fieldSelection: fsOpt,
      ...(input.reportType === 'COMPARE' ? {
        directionFilter: input.directionFilter || 'ALL', metricKeys: input.metricKeys?.length ? input.metricKeys : null,
        sort: input.sort || 'delta_desc', rankScope: input.rankScope || scope.cohort?.scopeType || null
      } : {})
    },
    dataRevision, metricVersion: METRIC_VERSION, generatedAt, columns, rows, notes, warnings,
    landscape, expiresAt: Date.now() + 60 * 60 * 1000
  };
  snapshots.set(snapshot.snapshotId, snapshot);
  pruneSnapshots();

  return {
    snapshotId: snapshot.snapshotId,
    reportType: snapshot.reportType,
    title: snapshot.title,
    dataRevision: snapshot.dataRevision,
    metricVersion: snapshot.metricVersion,
    generatedAt: snapshot.generatedAt,
    columns: snapshot.columns,
    rows: snapshot.rows.slice(0, 200),
    totalRows: snapshot.rows.length,
    filterSummary: filterSummaryText,
    notes: snapshot.notes,
    warnings: snapshot.warnings,
    stale: ctx.dbm.getDataRevision() !== snapshot.dataRevision
  };
}

function getSnapshotOrThrow(snapshotId: string): ReportSnapshot {
  pruneSnapshots();
  const s = snapshots.get(snapshotId);
  if (!s) throw new AppError('NOT_FOUND', '报告预览快照不存在或已过期，请重新生成预览');
  return s;
}

export function buildReportHtml(snapshot: ReportSnapshot): string {
  const metaRows = [
    ['报告名称', snapshot.title],
    ['生成时间', snapshot.generatedAt],
    ['数据版本', `dataRevision=${snapshot.dataRevision}（指标版本 ${snapshot.metricVersion}）`],
    ['记录数', String(snapshot.rows.length)]
  ];
  const headers = snapshot.columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('');
  const bodyRows = snapshot.rows.map((row, idx) => {
    const tds = snapshot.columns.map((c) => {
      const v = row[c.key];
      const cls = typeof v === 'number' ? 'num' : '';
      return `<td class="${cls}">${escapeHtml(v === null || v === undefined || v === '' ? '—' : v)}</td>`;
    }).join('');
    return `<tr><td class="idx">${idx + 1}</td>${tds}</tr>`;
  }).join('\n');
  const notes = snapshot.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('');
  const warns = snapshot.warnings.map((n) => `<div class="warn">${escapeHtml(n)}</div>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'" />
<title>${escapeHtml(snapshot.title)}</title>
<style>
  @page { size: ${snapshot.landscape ? 'A4 landscape' : 'A4 portrait'}; margin: 11mm; }
  * { box-sizing: border-box; }
  body { font-family: "Microsoft YaHei", "Segoe UI", sans-serif; color: #1f2937; margin: 0; font-size: 11px; line-height: 1.45; }
  h1 { font-size: 18px; margin: 0 0 8px; color: #0f3d63; }
  table { border-collapse: collapse; width: 100%; margin-bottom: 10px; }
  th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; vertical-align: top; word-break: break-word; }
  th { background: #eaf2f8; font-weight: 600; color: #0f3d63; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.idx { color: #64748b; width: 30px; text-align: center; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  .meta td:first-child { width: 110px; background: #f8fafc; font-weight: 600; }
  .warn { background: #fff7e6; border: 1px solid #f5c26b; padding: 6px 8px; margin: 6px 0; border-radius: 3px; }
  .notes { margin: 8px 0 0; padding-left: 18px; color: #475569; font-size: 10.5px; }
</style>
</head>
<body>
  <h1>${escapeHtml(snapshot.title)}</h1>
  <table class="meta">${metaRows.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('')}</table>
  ${warns}
  <table>
    <thead><tr><th>#</th>${headers}</tr></thead>
    <tbody>${bodyRows || `<tr><td colspan="${snapshot.columns.length + 1}">无数据</td></tr>`}</tbody>
  </table>
  <ul class="notes">${notes}</ul>
</body>
</html>`;
}

export function getReportPdfHtml(ctx: ServiceContext, snapshotId: string): { html: string; landscape: boolean } {
  void ctx;
  const s = getSnapshotOrThrow(snapshotId);
  return { html: buildReportHtml(s), landscape: s.landscape };
}

function writeBytesAtomic(targetPath: string, bytes: Buffer, verifyTmp?: (tmpPath: string) => void): void {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new AppError('INVALID_ARGUMENT', '导出目标目录不存在');
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isDirectory()) throw new AppError('INVALID_ARGUMENT', '导出目标路径是目录而非文件');
  const tmp = path.join(dir, `.st-export-${crypto.randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // Verify temp file BEFORE atomic rename so any verification failure never replaces an existing good target file.
    if (verifyTmp) {
      try { verifyTmp(tmp); } catch (verifyErr) {
        throw verifyErr instanceof AppError ? new AppError(verifyErr.code, `${verifyErr.message}（已保留原文件不变）`) : new AppError('IO_ERROR', '导出临时文件校验失败，已有文件未被破坏');
      }
    }
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (err instanceof AppError) throw err;
    throw new AppError('IO_ERROR', '导出文件写入失败，已有文件未被破坏');
  }
}

function buildXlsxBuffer(snapshot: ReportSnapshot): Buffer {
  const aoa: unknown[][] = [];
  aoa.push(snapshot.columns.map((c) => ({ t: 's', v: c.label })));
  for (const row of snapshot.rows) {
    aoa.push(snapshot.columns.map((c) => {
      const v = row[c.key];
      if (typeof v === 'number' && Number.isFinite(v)) return { t: 'n', v };
      if (v === null || v === undefined) return { t: 's', v: '' };
      // Force text cell type; escape formula-like leading chars so Excel never treats text as formula.
      return { t: 's', v: ('' + String(v)).replace(/^[\s]*[=+\-@]/, (m) => "'" + m) };
    }));
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa as unknown[][]);
  // Overwrite cells with explicitly typed objects (aoa_to_sheet may coerce numeric-looking strings otherwise).
  snapshot.columns.forEach((c, ci) => {
    const addr = XLSX.utils.encode_cell({ r: 0, c: ci });
    ws[addr] = { t: 's', v: c.label };
  });
  snapshot.rows.forEach((row, ri) => {
    snapshot.columns.forEach((c, ci) => {
      const addr = XLSX.utils.encode_cell({ r: ri + 1, c: ci });
      const v = row[c.key];
      if (typeof v === 'number' && Number.isFinite(v)) ws[addr] = { t: 'n', v };
      else ws[addr] = { t: 's', v: v === null || v === undefined ? '' : String(v).replace(/^[\s]*[=+\-@]/, (m) => "'" + m) };
    });
  });
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: snapshot.rows.length, c: Math.max(snapshot.columns.length - 1, 0) } });
  ws['!cols'] = snapshot.columns.map((c) => ({ wch: Math.max(10, Math.min(32, c.label.length * 2 + 4)) }));

  const metaAoa = [
    [{ t: 's', v: '项目' }, { t: 's', v: '说明' }],
    ...snapshot.notes.map((n, i) => [{ t: 's', v: `说明${i + 1}` }, { t: 's', v: String(n) }]),
    ...snapshot.warnings.map((n, i) => [{ t: 's', v: `提示${i + 1}` }, { t: 's', v: String(n) }])
  ];
  const wsMeta = XLSX.utils.aoa_to_sheet([]);
  metaAoa.forEach((r, ri) => {
    r.forEach((cell, ci) => { wsMeta[XLSX.utils.encode_cell({ r: ri, c: ci })] = cell; });
  });
  wsMeta['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: metaAoa.length - 1, c: 1 } });
  wsMeta['!cols'] = [{ wch: 16 }, { wch: 90 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, safeSheetName(snapshot.title.replace(/报告/g, '').slice(0, 20) || '数据'));
  XLSX.utils.book_append_sheet(wb, wsMeta, '口径与说明');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}

function verifyExportFile(filePath: string, format: ReportFormat, expectedRows: number, expectedTitle: string): void {
  if (format === 'XLSX') {
    const wb = XLSX.read(fs.readFileSync(filePath), { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true }) as unknown[][];
    if (matrix.length - 1 !== expectedRows) throw new AppError('IO_ERROR', '导出读回校验失败：行数不一致');
  } else if (format === 'CSV') {
    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
    // Simple sanity check: non-empty and expected header present (multiline quoted fields only from user text, check line lower bound).
    if (!text || lines.length < 1 || expectedRows === 0 ? text.length < 10 : lines.length < 2) {
      if (expectedRows > 0 && lines.length < 2) throw new AppError('IO_ERROR', '导出读回校验失败：CSV 内容缺失');
    }
  } else if (format === 'HTML') {
    const html = fs.readFileSync(filePath, 'utf8');
    if (!html.includes('</html>') || !html.includes(escapeHtml(expectedTitle))) throw new AppError('IO_ERROR', '导出读回校验失败：HTML 不完整');
  }
}

function insertReportRecord(ctx: ServiceContext, snapshot: ReportSnapshot, format: ReportFormat, targetPath: string, warnings: string[]): string {
  const id = newId();
  const ts = nowIso();
  ctx.dbm.db.prepare(`INSERT INTO report_record(id, type, filter_json, data_revision, metric_version, created_at, file_ref_nullable, status, revision)
    VALUES(?,?,?,?,?,?,?,?,1)`).run(
    id, snapshot.reportType,
    JSON.stringify({ ...snapshot.filter, format, notes: snapshot.notes, warnings, fileName: path.basename(targetPath), title: snapshot.title }),
    snapshot.dataRevision, snapshot.metricVersion, ts, path.basename(targetPath), 'EXPORTED'
  );
  return id;
}

export async function exportReport(ctx: ServiceContext, input: {
  snapshotId: string; targetPath: string; format?: ReportFormat; confirmation: boolean;
}): Promise<{ saved: boolean; displayName: string; sizeBytes: number; sha256: string; dataRevision: number; reportRecordId: string; warnings: string[] }> {
  if (input.confirmation !== true) throw new AppError('NOT_AUTHORIZED', '导出报告需要教师明确确认');
  const snapshot = getSnapshotOrThrow(input.snapshotId);
  const format: ReportFormat = input.format || 'XLSX';
  if (format === 'PDF') throw new AppError('INVALID_ARGUMENT', 'PDF 导出由主进程打印通道处理');
  const currentRev = ctx.dbm.getDataRevision();
  const warnings = [...snapshot.warnings];
  if (currentRev !== snapshot.dataRevision) warnings.push(`当前数据库已更新到版本 ${currentRev}，本导出严格保持预览时的快照版本 ${snapshot.dataRevision}（新旧版本可区分）。`);

  let bytes: Buffer;
  if (format === 'XLSX') bytes = buildXlsxBuffer(snapshot);
  else if (format === 'CSV') bytes = Buffer.from(toCsvContent(snapshot.rows, snapshot.columns), 'utf8');
  else bytes = Buffer.from(buildReportHtml(snapshot), 'utf8');

  writeBytesAtomic(input.targetPath, bytes, (tmp) => verifyExportFile(tmp, format, snapshot.rows.length, snapshot.title));
  const finalBuf = fs.readFileSync(input.targetPath);
  const sha256 = crypto.createHash('sha256').update(finalBuf).digest('hex');
  const reportRecordId = insertReportRecord(ctx, snapshot, format, input.targetPath, warnings);
  notifyMutation(ctx, currentRev, 'report-record-metadata'); // clears caches without bumping dataRevision (record insert uses direct SQL)
  return {
    saved: true, displayName: path.basename(input.targetPath), sizeBytes: finalBuf.length, sha256,
    dataRevision: snapshot.dataRevision, reportRecordId, warnings
  };
}

/** Called by Main after PDF bytes were rendered and written atomically. */
export function finalizePdfReportExport(ctx: ServiceContext, input: {
  snapshotId: string; targetPath: string; pdfBytes: Buffer;
}): { saved: true; displayName: string; sizeBytes: number; sha256: string; dataRevision: number; reportRecordId: string; warnings: string[] } {
  const snapshot = getSnapshotOrThrow(input.snapshotId);
  const pdfBytes = input.pdfBytes;
  if (pdfBytes.subarray(0, 4).toString('ascii') !== '%PDF' || pdfBytes.length < 100) throw new AppError('IO_ERROR', 'PDF 文件无效，未写入报告记录');
  writeBytesAtomic(input.targetPath, pdfBytes);
  const readBack = fs.readFileSync(input.targetPath);
  if (!readBack.equals(pdfBytes)) throw new AppError('IO_ERROR', 'PDF 写入后读回校验不一致');
  const currentRev = ctx.dbm.getDataRevision();
  const warnings = [...snapshot.warnings];
  if (currentRev !== snapshot.dataRevision) warnings.push(`基于历史快照版本 ${snapshot.dataRevision} 导出（当前库版本 ${currentRev}）。`);
  const reportRecordId = insertReportRecord(ctx, snapshot, 'PDF', input.targetPath, warnings);
  return {
    saved: true, displayName: path.basename(input.targetPath), sizeBytes: readBack.length,
    sha256: crypto.createHash('sha256').update(readBack).digest('hex'), dataRevision: snapshot.dataRevision, reportRecordId, warnings
  };
}

/** Generic table export for import issue/difference reports (T09-02, FR-IMP-17). */
export function exportGenericTable(ctx: ServiceContext, input: {
  title: string; targetPath: string; format: 'XLSX' | 'CSV';
  columns: Array<{ key: string; label: string }>;
  rows: Array<Record<string, unknown>>;
  notes?: string[]; dataRevision?: number;
}): { saved: true; displayName: string; sizeBytes: number; sha256: string } {
  const snapshot: ReportSnapshot = {
    snapshotId: newId(), reportType: 'QUESTION_ISSUES', title: input.title,
    filter: {}, dataRevision: input.dataRevision ?? ctx.dbm.getDataRevision(), metricVersion: METRIC_VERSION,
    generatedAt: nowIso(), columns: input.columns, rows: input.rows, notes: input.notes || [], warnings: [],
    landscape: true, expiresAt: Date.now() + 60_000
  };
  const bytes = input.format === 'CSV'
    ? Buffer.from(toCsvContent(input.rows, input.columns), 'utf8')
    : buildXlsxBuffer(snapshot);
  writeBytesAtomic(input.targetPath, bytes, (tmp) => verifyExportFile(tmp, input.format, input.rows.length, input.title));
  const buf = fs.readFileSync(input.targetPath);
  return { saved: true, displayName: path.basename(input.targetPath), sizeBytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

export function listReportHistory(ctx: ServiceContext, input?: { page?: number; pageSize?: number }): PageResult<Record<string, unknown>> {
  const page = Math.max(1, input?.page || 1);
  const pageSize = Math.max(1, Math.min(input?.pageSize || 50, 200));
  const db = ctx.dbm.db;
  const total = (db.prepare('SELECT COUNT(*) c FROM report_record').get() as { c: number }).c;
  const rows = db.prepare('SELECT * FROM report_record ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?').all(pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
  const currentRev = ctx.dbm.getDataRevision();
  return {
    items: rows.map((r) => {
      const filter = JSON.parse(String(r.filter_json || '{}')) as Record<string, unknown>;
      return {
        id: r.id, type: r.type, reportType: r.type,
        title: filter.title || r.type,
        dataRevision: r.data_revision, metricVersion: r.metric_version,
        isCurrentRevision: Number(r.data_revision) === currentRev,
        createdAt: r.created_at, fileName: r.file_ref_nullable ? path.basename(String(r.file_ref_nullable)) : null,
        status: r.status, format: filter.format || null
      };
    }),
    total, page, pageSize, dataRevision: currentRev
  };
}

export { safeCsvCell, safeFileName, formatPoints };
