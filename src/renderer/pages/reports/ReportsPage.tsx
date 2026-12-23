import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Input, Modal, Popconfirm, Radio, Select, Space, Switch, Table, Tag, Typography, message
} from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useRegisterPageContext } from '../../stores/context';
import { friendlyError, formatDateTime } from '../../utils/format';
import { PageHeader, QueryState, RevisionNote, StatusTag } from '../../components/common';

const SELECT_COMMON = { showSearch: true, optionFilterProp: 'label' as const, size: 'small' as const };

function normItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.items) ? res.items : [];
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—';
  const b = Number(bytes);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function ReportsPage() {
  const [searchParams] = useSearchParams();
  const urlStudentId = searchParams.get('studentId') || '';

  const [reportType, setReportType] = useState<string>('COMPARE');
  const [examIds, setExamIds] = useState<string[]>([]);
  const [classIds, setClassIds] = useState<string[]>([]);
  const [studentIds, setStudentIds] = useState<string[]>(() => (urlStudentId ? [urlStudentId] : []));
  const [subjectCodes, setSubjectCodes] = useState<string[]>([]);
  const [compareDirection, setCompareDirection] = useState<'ALL' | 'IMPROVE' | 'DECLINE' | 'FLAT'>('ALL');
  const [compareMetricKeys, setCompareMetricKeys] = useState<string[]>([]);
  const [comparePopMode, setComparePopMode] = useState<'EXAM_PARTICIPANTS' | 'COMMON_STUDENTS'>('COMMON_STUDENTS');
  const [includeName, setIncludeName] = useState(true);
  const [includeIdentifiers, setIncludeIdentifiers] = useState(false);

  const [exams, setExams] = useState<any[]>([]);
  const [classes, setClasses] = useState<any[]>([]);
  const [students, setStudents] = useState<any[]>([]);
  const [subjects, setSubjects] = useState<any[]>([]);
  const [aiProfiles, setAiProfiles] = useState<any[]>([]);

  const [preview, setPreview] = useState<any>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [exportFormat, setExportFormat] = useState<'XLSX' | 'CSV' | 'HTML' | 'PDF'>('XLSX');
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<any>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [historyData, setHistoryData] = useState<any>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<unknown>(null);
  const [historyPage, setHistoryPage] = useState(1);

  // AI drafts
  const [draftKind, setDraftKind] = useState<'REPORT' | 'FOLLOWUP'>('FOLLOWUP');
  const [draftProfileId, setDraftProfileId] = useState<string | undefined>(undefined);
  const [drafts, setDrafts] = useState<any[]>([]);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [draftActionError, setDraftActionError] = useState<string | null>(null);
  const [draftBusy, setDraftBusy] = useState(false);

  const [editDraftTarget, setEditDraftTarget] = useState<any>(null);
  const [editBody, setEditBody] = useState('');

  const [convertDraft, setConvertDraft] = useState<any>(null);
  const [convStudentId, setConvStudentId] = useState<string>(() => urlStudentId);
  const [convMetricRef, setConvMetricRef] = useState('');
  const [convReason, setConvReason] = useState('');
  const [convBody, setConvBody] = useState('');
  const [convSaving, setConvSaving] = useState(false);

  useRegisterPageContext({
    pageId: 'reports',
    classId: classIds[0],
    studentId: studentIds[0],
    examId: examIds[0],
    filters: { reportType, includeName }
  });

  const loadBase = useCallback(async () => {
    try {
      const [exRes, clsRes, stuRes, subRes, aiRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.classes.list({ page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.students.list({ page: 1, pageSize: 200, filter: { status: 'ACTIVE' } })),
        callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false })),
        callApi<any>(() => window.studyAPI.ai.listProfiles({})).catch(() => [])
      ]);
      const exItems = normItems(exRes).slice().sort((a: any, b: any) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
      setExams(exItems);
      setClasses(normItems(clsRes));
      setStudents(normItems(stuRes));
      setSubjects(Array.isArray(subRes) ? subRes : normItems(subRes));
      const profs = Array.isArray(aiRes) ? aiRes : normItems(aiRes);
      setAiProfiles(profs);
      const nonDet = profs.filter((p: any) => p.id !== 'local-deterministic');
      if (nonDet.length) setDraftProfileId((cur) => cur || nonDet[0].id);
      setExamIds((cur) => (cur.length ? cur : exItems.slice(-2).map((e: any) => e.id)));
    } catch (err) {
      message.error(friendlyError(err));
    }
  }, []);

  useEffect(() => { void loadBase(); }, [loadBase]);

  const loadHistory = useCallback(async (page = historyPage) => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.reports.history({ page, pageSize: 30 }));
      setHistoryData(res);
    } catch (err) {
      setHistoryError(err);
    } finally {
      setHistoryLoading(false);
    }
  }, [historyPage]);

  useEffect(() => { void loadHistory(historyPage); }, [historyPage, loadHistory]);

  const loadDrafts = useCallback(async () => {
    setDraftsLoading(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.ai.listDrafts({}));
      setDrafts(normItems(res));
    } catch {
      setDrafts([]);
    } finally {
      setDraftsLoading(false);
    }
  }, []);

  useEffect(() => { void loadDrafts(); }, [loadDrafts]);

  const draftKindOf = (d: any) => String(d.kind || d.draftKind || d.draft_kind || 'REPORT');

  const handlePreview = async () => {
    setPreviewError(null);
    setExportResult(null);
    setExportError(null);
    if (reportType === 'STUDENT' && !studentIds.length) {
      message.warning('个人报告仅包含选定学生，请至少选择 1 名学生（最多20人）');
      return;
    }
    if (reportType === 'COMPARE' && examIds.length < 2) {
      message.warning('班级进退步报告（COMPARE）请选择 2 次考试（第1次基线、第2次当前）');
      return;
    }
    const orderedExamIds = examIds.slice().sort((a, b) => {
      const ea = exams.find((e: any) => e.id === a)?.examDate || '';
      const eb = exams.find((e: any) => e.id === b)?.examDate || '';
      return String(ea).localeCompare(String(eb));
    });
    setPreviewLoading(true);
    try {
      const scope: any = {
        examIds: orderedExamIds,
        populationMode: reportType === 'COMPARE' ? comparePopMode : 'EXAM_PARTICIPANTS'
      };
      if (classIds.length) scope.classIds = classIds;
      if (studentIds.length) scope.studentIds = studentIds;
      if (subjectCodes.length) scope.subjectCodes = subjectCodes;
      const res = await callApi<any>(() => window.studyAPI.reports.preview({
        reportType: reportType as any, scope,
        fieldSelection: { includeName, includeIdentifiers },
        ...(reportType === 'COMPARE' ? { directionFilter: compareDirection, ...(compareMetricKeys.length ? { metricKeys: compareMetricKeys } : {}) } : {})
      }));
      setPreview(res);
    } catch (err) {
      setPreviewError(friendlyError(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmExport = async () => {
    if (!preview) return;
    setExporting(true);
    setExportError(null);
    try {
      const sp = await callApi<any>(() => window.studyAPI.system.selectSavePath({
        kind: 'REPORT', suggestedName: preview.title || '学业报告', format: exportFormat
      }));
      if (sp?.canceled || !sp?.saveToken) {
        setExportModalOpen(false);
        message.info('已取消保存，未导出文件');
        return;
      }
      const res = await callApi<any>(() => window.studyAPI.reports.export({
        snapshotId: preview.snapshotId, saveToken: sp.saveToken, confirmation: true, format: exportFormat
      }));
      setExportResult(res);
      setExportModalOpen(false);
      message.success(`报告已导出：${res?.displayName || ''}`);
      void loadHistory(1);
      setHistoryPage(1);
    } catch (err) {
      setExportError(friendlyError(err));
    } finally {
      setExporting(false);
    }
  };

  const handleCreateDraft = async (useModel: boolean) => {
    setDraftActionError(null);
    if (useModel && !draftProfileId) {
      message.warning('请先在上方选择模型 profileId（未配置模型时无法调用真实模型起草）');
      return;
    }
    setDraftBusy(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.ai.createDraft({
        kind: draftKind, useModel,
        title: `${draftKind === 'FOLLOWUP' ? '跟进' : '报告'}${useModel ? '模型' : '本地证据'}草稿`,
        ...(useModel && draftProfileId ? { profileId: draftProfileId } : {})
      }));
      message.success(useModel ? '模型草稿已生成（DRAFT，需教师编辑确认）' : '已生成离线本地证据草稿（DRAFT）');
      if (res?.body && !res?.id && !res?.draftId) {
        // Defensive display if implementation returns body-only response
        message.info(String(res.body).slice(0, 80));
      }
      await loadDrafts();
    } catch (err) {
      setDraftActionError(useModel
        ? `模型起草未完成（未伪造模型产出）：${friendlyError(err)}`
        : `证据草稿生成失败：${friendlyError(err)}`);
    } finally {
      setDraftBusy(false);
    }
  };

  const handleConfirmDraft = async (d: any) => {
    try {
      await callApi(() => window.studyAPI.ai.confirmDraft({ draftId: d.id }));
      message.info('仅标记草稿已确认（CONFIRMED）；仍需正式保存，未改动任何成绩或正式跟进记录。');
      await loadDrafts();
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleDiscardDraft = async (d: any) => {
    try {
      await callApi(() => window.studyAPI.ai.discardDraft({ draftId: d.id }));
      message.success('已放弃草稿（成绩与正式跟进记录均未改变）');
      await loadDrafts();
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const openConvertModal = (d: any) => {
    setConvertDraft(d);
    setConvStudentId(urlStudentId || '');
    setConvMetricRef('');
    setConvReason(typeof d.body === 'string' ? d.body.slice(0, 500) : '');
    setConvBody(typeof d.body === 'string' ? d.body : '');
  };

  const handleConvertToFollowup = async () => {
    if (!convertDraft) return;
    if (!convStudentId) { message.warning('请选择正式跟进的学生（必填）'); return; }
    if (!convMetricRef.trim()) { message.warning('请填写 metricRef（必填，如 subject:math:raw）'); return; }
    setConvSaving(true);
    try {
      const reason = (convReason.trim() || convBody.trim() || '经教师核对确认的草稿跟进建议').slice(0, 900);
      const created = await callApi<any>(async () => window.studyAPI.followups.create({
        data: {
          studentId: convStudentId,
          classId: classIds[0] || null,
          examId: examIds[0] || null,
          metricRef: convMetricRef.trim(),
          tagId: null,
          reason,
          target: {},
          ownerLabel: '班主任',
          source: 'AI_DRAFT_CONFIRMED'
        },
        guard: await newWriteGuard('确认 AI 草稿转为正式跟进')
      }));
      const followupId = created?.item?.id || created?.id;
      let entryWarn = '';
      if (followupId && convBody.trim()) {
        try {
          await callApi(async () => window.studyAPI.followups.addEntry({
            followupId, kind: 'ACTION', text: convBody.trim().slice(0, 1900), entryDate: localToday(),
            guard: await newWriteGuard('写入草稿确认的指导措施')
          }));
        } catch (e) {
          entryWarn = `（关注已创建，但措施明细追加未完成：${friendlyError(e)}）`;
        }
      }
      await callApi(() => window.studyAPI.ai.confirmDraft({ draftId: convertDraft.id }));
      message.success(`已转为正式跟进记录并标记草稿已确认${entryWarn}`);
      setConvertDraft(null);
      await loadDrafts();
    } catch (err) {
      message.error(`转为正式跟进未完成：${friendlyError(err)}`);
    } finally {
      setConvSaving(false);
    }
  };

  const previewCols = useMemo(() => {
    if (!Array.isArray(preview?.columns)) return [];
    return preview.columns.map((c: any) => ({
      title: c.label, dataIndex: c.key, key: c.key,
      render: (v: any) => (v === null || v === undefined || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v))
    }));
  }, [preview]);

  const historyCols: any[] = [
    { title: '标题', dataIndex: 'title', render: (t: string, r: any) => t || r.reportType || r.type || '—' },
    { title: '格式', dataIndex: 'format', width: 80, render: (f: string) => f || '—' },
    { title: '生成时间', dataIndex: 'createdAt', width: 160, render: (v: string) => formatDateTime(v) },
    { title: '数据版本 dataRevision', dataIndex: 'dataRevision', width: 130, render: (v: number) => `R${v}` },
    {
      title: '是否最新', key: 'latest', width: 230,
      render: (_: any, r: any) => (r.isCurrentRevision === false
        ? <Tag color="orange">历史快照版本（数据此后已修订）</Tag>
        : <Tag color="green">当前数据版本快照</Tag>)
    },
    { title: '文件名', dataIndex: 'fileName', width: 220, render: (f: string) => f || '—' },
    { title: '状态', dataIndex: 'status', width: 100, render: (s: string) => <StatusTag value={s} /> }
  ];

  const nonDetProfiles = aiProfiles.filter((p: any) => p.id !== 'local-deterministic');

  return (
    <div data-testid="reports-page">
      <PageHeader title="报告中心" subtitle="报告先预览生成快照，再确认导出；支持隐私开关与历史版本区分，AI 草稿须教师确认后才写入正式记录" />

      <Card size="small" title="报告配置与隐私选项" style={{ marginBottom: 12 }}>
        <Space wrap size={14} style={{ marginBottom: 10 }}>
          <span>报告类型
            <Select
              {...SELECT_COMMON} aria-label="报告类型" style={{ width: 180, marginLeft: 6 }}
              value={reportType} onChange={setReportType}
              options={[
                { value: 'COMPARE', label: 'COMPARE 班级进退步' },
                { value: 'STUDENT', label: 'STUDENT 个人报告' },
                { value: 'CLASS', label: 'CLASS 班级阶段' },
                { value: 'SUBJECT', label: 'SUBJECT 学科逐题' },
                { value: 'QUESTION_ISSUES', label: 'QUESTION_ISSUES 核对差异' }
              ]}
            />
          </span>
          <span>{reportType === 'COMPARE' ? '基线与当前考试（按时间自动排序）' : '目标考试'}
            <Select
              {...SELECT_COMMON} mode="multiple" aria-label="报告考试" style={{ width: 320, marginLeft: 6 }}
              placeholder={reportType === 'COMPARE' ? '选择基线与当前 2 次考试' : '选择目标考试（可多选）'}
              value={examIds} onChange={setExamIds}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
            />
          </span>
          <span>班级
            <Select
              {...SELECT_COMMON} mode="multiple" aria-label="报告班级" style={{ width: 220, marginLeft: 6 }}
              placeholder="班级 classIds（可选）" value={classIds} onChange={setClassIds}
              options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
            />
          </span>
        </Space>

        <Space wrap size={14} style={{ marginBottom: 10 }}>
          {reportType === 'STUDENT' ? (
            <span>学生选择
              <Select
                {...SELECT_COMMON} mode="multiple" aria-label="报告学生" style={{ width: 320, marginLeft: 6 }}
                placeholder="选择学生（最多20人，个人报告仅包含选定学生）" value={studentIds}
                onChange={(v) => {
                  if (v.length > 20) message.warning('个人报告一次最多选择 20 名学生');
                  setStudentIds(v.slice(0, 20));
                }}
                options={
                  (urlStudentId && !students.some((s) => s.id === urlStudentId) ? [{ value: urlStudentId, label: `学生 ${urlStudentId}` }] : [])
                    .concat(students.map((s: any) => ({ value: s.id, label: s.displayName })))
                }
              />
            </span>
          ) : null}
          <span>学科
            <Select
              {...SELECT_COMMON} mode="multiple" aria-label="报告学科" style={{ width: 260, marginLeft: 6 }}
              placeholder="学科 subjectCodes（可选过滤）" value={subjectCodes} onChange={setSubjectCodes}
              options={subjects.map((s: any) => ({ value: s.code, label: `${s.displayName}（${s.code}）` }))}
            />
          </span>
          {reportType === 'COMPARE' ? (
            <>
              <span>人口口径
                <Select
                  {...SELECT_COMMON} aria-label="对比报告人口口径" style={{ width: 170, marginLeft: 6 }}
                  value={comparePopMode} onChange={setComparePopMode}
                  options={[
                    { value: 'COMMON_STUDENTS', label: '共同学生口径' },
                    { value: 'EXAM_PARTICIPANTS', label: '当次参评口径' }
                  ]}
                />
              </span>
              <span>方向筛选
                <Select
                  {...SELECT_COMMON} aria-label="对比报告方向筛选" style={{ width: 140, marginLeft: 6 }}
                  value={compareDirection} onChange={setCompareDirection}
                  options={[
                    { value: 'ALL', label: '全部方向' }, { value: 'IMPROVE', label: '仅进步' },
                    { value: 'DECLINE', label: '仅退步' }, { value: 'FLAT', label: '仅持平' }
                  ]}
                />
              </span>
              <span>指标列
                <Select
                  {...SELECT_COMMON} mode="multiple" aria-label="对比报告指标列" style={{ width: 240, marginLeft: 6 }}
                  placeholder="默认总分得分率" value={compareMetricKeys} onChange={setCompareMetricKeys}
                  options={[
                    { value: 'POINTS', label: '分数 POINTS' }, { value: 'SCORE_RATE', label: '得分率 SCORE_RATE' }, { value: 'RANK', label: '名次 RANK' }
                  ]}
                />
              </span>
            </>
          ) : null}
        </Space>

        <Space wrap size={20} style={{ marginTop: 4 }}>
          <span>包含姓名 includeName <Switch size="small" aria-label="包含学生姓名" checked={includeName} onChange={setIncludeName} style={{ marginLeft: 6 }} /> <Typography.Text type="secondary" style={{ fontSize: 12 }}>（关闭即匿名代号）</Typography.Text></span>
          <span>包含编号 includeIdentifiers <Switch size="small" aria-label="包含学生编号" checked={includeIdentifiers} onChange={setIncludeIdentifiers} style={{ marginLeft: 6 }} /> <Typography.Text type="secondary" style={{ fontSize: 12 }}>（默认不包含）</Typography.Text></span>
          <Button type="primary" data-testid="report-preview-btn" loading={previewLoading} onClick={() => void handlePreview()}>生成预览快照</Button>
        </Space>
        {reportType === 'STUDENT' ? (
          <Alert type="info" showIcon style={{ marginTop: 10 }} message="隐私说明：个人报告（STUDENT）仅包含你选定的学生（最多 20 人），不会扩散到同班其他未选学生。" />
        ) : null}
      </Card>

      {previewError ? <Alert type="error" showIcon style={{ marginBottom: 12 }} message="报告预览生成失败" description={previewError} action={<Button size="small" onClick={() => void handlePreview()}>重试预览</Button>} /> : null}

      {preview ? (
        <Card
          size="small" style={{ marginBottom: 12 }}
          title={<Space wrap size={12}><span>{preview.title || '报告预览快照'}</span><RevisionNote revision={preview.dataRevision} /></Space>}
        >
          <Space wrap size={16} style={{ marginBottom: 10, fontSize: 12 }}>
            <span>生成时间：{formatDateTime(preview.generatedAt)}</span>
            <span>总记录数 totalRows：<strong>{preview.totalRows ?? (Array.isArray(preview.rows) ? preview.rows.length : 0)}</strong></span>
            <span>范围说明：{preview.filterSummary || '—'}</span>
            {preview.stale ? <Tag color="orange">生成后数据版本已更新</Tag> : null}
          </Space>
          {Array.isArray(preview.warnings) && preview.warnings.length ? (
            <Alert type="warning" showIcon style={{ marginBottom: 10 }} message="报告警告提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{preview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} />
          ) : null}
          <Table
            size="small" rowKey={(_r: any, idx: any) => String(idx)} columns={previewCols} dataSource={Array.isArray(preview.rows) ? preview.rows : []}
            scroll={{ x: 'max-content' }} pagination={{ pageSize: 20 }} style={{ marginBottom: 12 }}
          />
          {Array.isArray(preview.notes) && preview.notes.length ? (
            <div style={{ marginBottom: 12, fontSize: 12, color: '#52657a' }}>
              <strong>口径说明 notes：</strong>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{preview.notes.map((n: string, i: number) => <li key={i}>{n}</li>)}</ul>
            </div>
          ) : null}

          <Card size="small" type="inner" title="导出已预览报告">
            <Space wrap size={14}>
              <Radio.Group value={exportFormat} onChange={(e) => setExportFormat(e.target.value)} aria-label="导出格式" size="small">
                <Radio.Button value="XLSX">XLSX</Radio.Button>
                <Radio.Button value="CSV">CSV</Radio.Button>
                <Radio.Button value="HTML">HTML</Radio.Button>
                <Radio.Button value="PDF">PDF</Radio.Button>
              </Radio.Group>
              <Button type="primary" data-testid="report-export-btn" disabled={!preview} onClick={() => { setExportError(null); setExportModalOpen(true); }}>
                导出已预览报告
              </Button>
            </Space>
            {exportResult ? (
              <Alert
                type="success" showIcon style={{ marginTop: 12 }} message="报告导出成功"
                description={
                  <div>
                    <div>文件名 displayName：<strong>{exportResult.displayName || '—'}</strong></div>
                    <div>文件大小：{formatBytes(exportResult.sizeBytes)}（{exportResult.sizeBytes ?? '—'} 字节）；SHA256 前12位：<code>{String(exportResult.sha256 || '').slice(0, 12)}</code></div>
                    <div>数据快照版本：R{exportResult.dataRevision ?? preview.dataRevision}{exportResult.warnings?.length ? `；提示：${exportResult.warnings.join('；')}` : ''}</div>
                  </div>
                }
              />
            ) : null}
            {exportError ? <Alert type="error" showIcon style={{ marginTop: 10 }} message="报告导出未完成" description={exportError} /> : null}
          </Card>
        </Card>
      ) : null}

      <Card size="small" title="历史报告版本记录（区分新旧数据版本）" style={{ marginBottom: 12 }} extra={<Button size="small" onClick={() => void loadHistory(historyPage)}>刷新</Button>}>
        <QueryState loading={historyLoading} error={historyError} onRetry={() => void loadHistory(historyPage)} empty={!historyLoading && normItems(historyData).length === 0} emptyText="暂无历史报告导出记录。预览并导出报告后会在此记录快照版本。">
          <Table
            size="small" rowKey="id" columns={historyCols} dataSource={normItems(historyData)} scroll={{ x: 'max-content' }}
            pagination={{ current: historyPage, pageSize: 30, total: Number(historyData?.total || 0), onChange: (p) => setHistoryPage(p), showTotal: (t) => `共 ${t} 份记录` }}
          />
        </QueryState>
      </Card>

      <Card size="small" title="AI/证据草稿（编辑确认后才走正式保存）" data-testid="ai-drafts-card">
        <Alert
          type="info" showIcon style={{ marginBottom: 12 }}
          message="草稿只是可编辑文本，不是正式报告或正式跟进。取消、编辑或放弃草稿都不会改变任何成绩或正式跟进记录；只有对跟进草稿点击「转为正式跟进记录」并填写必填项提交后，才会调用正式业务接口 followups.create 写入。"
        />
        <Space wrap style={{ marginBottom: 12 }}>
          <span>草稿类型
            <Select
              size="small" style={{ width: 160, marginLeft: 6 }} aria-label="草稿类型" value={draftKind} onChange={setDraftKind}
              options={[{ value: 'REPORT', label: 'REPORT 报告草稿' }, { value: 'FOLLOWUP', label: 'FOLLOWUP 跟进草稿' }]}
            />
          </span>
          <span>模型服务
            <Select
              {...SELECT_COMMON} style={{ width: 260, marginLeft: 6 }} aria-label="草稿模型服务" placeholder="选择模型 profileId"
              value={draftProfileId} onChange={setDraftProfileId}
              options={nonDetProfiles.map((p: any) => ({ value: p.id, label: `${p.name}（${p.model}）` }))}
            />
          </span>
          <Button loading={draftBusy} onClick={() => void handleCreateDraft(false)}>基于最近查询证据生成草稿</Button>
          <Button type="primary" loading={draftBusy} onClick={() => void handleCreateDraft(true)}>调用所选模型起草</Button>
          <Button size="small" onClick={() => void loadDrafts()}>刷新草稿列表</Button>
        </Space>
        {nonDetProfiles.length === 0 ? (
          <Alert type="warning" showIcon style={{ marginBottom: 10 }} message="尚未配置外部/本机大模型 profile（离线证据草稿仍可使用，模型起草未伪造结果）。" />
        ) : null}
        {draftActionError ? <Alert type="error" showIcon closable style={{ marginBottom: 10 }} message="草稿操作未完成" description={draftActionError} onClose={() => setDraftActionError(null)} /> : null}

        <Table
          size="small" rowKey="id" loading={draftsLoading} dataSource={drafts} scroll={{ x: 'max-content' }}
          locale={{ emptyText: '暂无本地草稿。可点击上方「基于最近查询证据生成草稿」创建离线证据草稿。' }}
          columns={[
            { title: '类型 kind', key: 'kind', width: 110, render: (_: any, d: any) => <Tag color={draftKindOf(d) === 'FOLLOWUP' ? 'blue' : 'purple'}>{draftKindOf(d)}</Tag> },
            { title: '状态 state', dataIndex: 'state', width: 110, render: (s: string) => <StatusTag value={s} /> },
            { title: '创建时间', key: 'ct', width: 160, render: (_: any, d: any) => formatDateTime(d.createdAt || d.created_at) },
            {
              title: '内容预览 body', key: 'body',
              render: (_: any, d: any) => <span style={{ fontSize: 12 }}>{String(d.body || '').slice(0, 90)}{String(d.body || '').length > 90 ? '…' : ''}</span>
            },
            {
              title: '操作', key: 'op', width: 340,
              render: (_: any, d: any) => (
                <Space size={4} wrap>
                  <Button size="small" onClick={() => { setEditDraftTarget(d); setEditBody(String(d.body || '')); }}>编辑</Button>
                  {d.state !== 'CONFIRMED' ? <Button size="small" onClick={() => void handleConfirmDraft(d)}>标记已确认</Button> : <Tag color="green">已确认草稿</Tag>}
                  {draftKindOf(d) === 'FOLLOWUP' ? (
                    <Button size="small" type="primary" data-testid={`convert-followup-${d.id}`} onClick={() => openConvertModal(d)}>转为正式跟进记录</Button>
                  ) : null}
                  <Popconfirm title="放弃该草稿？" description="放弃草稿不改变任何成绩或正式跟进记录。" onConfirm={() => void handleDiscardDraft(d)}>
                    <Button size="small" danger>放弃草稿</Button>
                  </Popconfirm>
                </Space>
              )
            }
          ]}
        />
      </Card>

      <Modal
        title="确认导出已预览报告快照" open={exportModalOpen}
        onCancel={() => { if (!exporting) setExportModalOpen(false); }}
        onOk={() => void handleConfirmExport()} confirmLoading={exporting} okText="确认导出并选择位置"
      >
        {preview ? (
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <div>报告标题：<strong>{preview.title}</strong></div>
            <div>导出格式：<Tag color="blue">{exportFormat}</Tag></div>
            <div>记录数：<strong>{preview.totalRows ?? (preview.rows?.length || 0)}</strong> 行（严格导出预览快照内容）</div>
            <div>快照数据版本：<strong>R{preview.dataRevision}</strong></div>
            <div>隐私选项：{!includeName || preview.filter?.fieldSelection?.includeName === false ? <Tag color="green">匿名代号模式（不含真实姓名）</Tag> : <Tag color="orange">包含真实姓名（请妥善保管导出文件）</Tag>} {includeIdentifiers ? <Tag color="orange">包含编号</Tag> : <Tag>不含编号</Tag>}</div>
            <Alert type="info" showIcon message="确认后将打开系统保存对话框选择本地保存位置；若预览后数据库已修订，导出仍严格保持快照版本。" />
          </Space>
        ) : null}
      </Modal>

      <Modal
        title="编辑草稿内容 body" open={Boolean(editDraftTarget)}
        onCancel={() => setEditDraftTarget(null)}
        onOk={async () => {
          if (!editDraftTarget || !editBody.trim()) { message.warning('草稿内容不能为空'); return; }
          try {
            await callApi(() => window.studyAPI.ai.editDraft({ draftId: editDraftTarget.id, body: editBody }));
            message.success('草稿已保存修改（仍为草稿状态，需教师确认）');
            setEditDraftTarget(null);
            await loadDrafts();
          } catch (err) {
            message.error(friendlyError(err));
          }
        }}
        okText="保存草稿修改" okButtonProps={{ disabled: !editBody.trim() }}
      >
        <Input.TextArea rows={10} aria-label="编辑草稿内容" value={editBody} onChange={(e) => setEditBody(e.target.value)} />
      </Modal>

      <Modal
        title="转为正式跟进记录（通过正式业务接口 followups.create 写入）"
        open={Boolean(convertDraft)} onCancel={() => setConvertDraft(null)}
        onOk={() => void handleConvertToFollowup()} confirmLoading={convSaving}
        okText="确认写入正式跟进" okButtonProps={{ disabled: !convStudentId || !convMetricRef.trim() }}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Alert type="warning" showIcon message="提交后将创建真实正式关注记录（source=AI_DRAFT_CONFIRMED），并追加指导措施条目、确认草稿。请核对以下信息。" />
          <div>
            <div>学生（必选）</div>
            <Select
              {...SELECT_COMMON} aria-label="转正式跟进学生" style={{ width: '100%' }}
              placeholder="选择要跟进的学生" value={convStudentId || undefined} onChange={setConvStudentId}
              options={students.map((s: any) => ({ value: s.id, label: s.displayName }))}
            />
          </div>
          <div>
            <div>关注指标 metricRef（必填）</div>
            <Input aria-label="转正式跟进指标" placeholder="如 subject:math:raw、total:source:new_gaokao" value={convMetricRef} onChange={(e) => setConvMetricRef(e.target.value)} />
          </div>
          <div>
            <div>关注原因 reason</div>
            <Input.TextArea rows={3} aria-label="转正式跟进原因" value={convReason} onChange={(e) => setConvReason(e.target.value)} />
          </div>
          <div>
            <div>指导措施文本（作为 ACTION 条目追加到该跟进）</div>
            <Input.TextArea rows={5} aria-label="转正式跟进措施" value={convBody} onChange={(e) => setConvBody(e.target.value)} />
          </div>
        </Space>
      </Modal>
    </div>
  );
}
