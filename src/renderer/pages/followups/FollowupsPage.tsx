import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Checkbox, Descriptions, Drawer, Input, InputNumber, Modal, Select, Space,
  Table, Tag, Timeline, Typography, message
} from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { friendlyError, formatDateTime } from '../../utils/format';
import { DirectionCell, PageHeader, QueryState, StatusTag } from '../../components/common';

const SELECT_COMMON = { showSearch: true, optionFilterProp: 'label' as const, size: 'small' as const };

function normItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.items) ? res.items : [];
}

function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const ENTRY_KIND_LABEL: Record<string, string> = {
  OBSERVATION: '课堂观察', ACTION: '指导措施', REVIEW: '教师复查'
};

function targetSummary(target: any): string {
  if (!target || typeof target !== 'object') return '—';
  const parts: string[] = [];
  if (target.kind) parts.push(`类型 ${target.kind}`);
  if (target.targetValue !== undefined && target.targetValue !== null) parts.push(`目标值 ${target.targetValue}`);
  if (target.rankScope) parts.push(`范围 ${target.rankScope}`);
  if (target.direction) parts.push(`方向 ${target.direction}`);
  if (target.baselineExamId) parts.push(`基线 ${String(target.baselineExamId).slice(0, 8)}`);
  if (target.reviewExamId) parts.push(`复查 ${String(target.reviewExamId).slice(0, 8)}`);
  if (target.reviewBy) parts.push(`复查期限 ${target.reviewBy}`);
  return parts.join('；') || JSON.stringify(target);
}

export function FollowupsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const globalClassId = useContextStore((s) => s.globalClassId);

  const [studentId, setStudentId] = useState<string>(() => searchParams.get('studentId') || '');
  const [classId, setClassId] = useState<string>(() => searchParams.get('classId') || globalClassId || '');
  const [state, setState] = useState<string>(() => searchParams.get('state') || 'ALL');
  const [overdueOnly, setOverdueOnly] = useState<boolean>(() => searchParams.get('overdueOnly') === '1');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);

  const [listData, setListData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const [classes, setClasses] = useState<any[]>([]);
  const [students, setStudents] = useState<any[]>([]);
  const [exams, setExams] = useState<any[]>([]);
  const [typeTags, setTypeTags] = useState<any[]>([]);

  const [createOpen, setCreateOpen] = useState<boolean>(() => searchParams.get('create') === '1');
  const [creating, setCreating] = useState(false);
  const [cStudentId, setCStudentId] = useState<string>(() => searchParams.get('studentId') || '');
  const [cMetricRef, setCMetricRef] = useState<string>(() => searchParams.get('metricRef') || (searchParams.get('tagId') ? 'ITEM_RATE' : ''));
  const [cTagId, setCTagId] = useState<string>(() => searchParams.get('tagId') || '');
  const [cExamId, setCExamId] = useState<string>(() => searchParams.get('examId') || '');
  const [cReason, setCReason] = useState('');
  const [cKind, setCKind] = useState<string>(() => searchParams.get('kind') || (searchParams.get('tagId') ? 'ITEM_RATE' : 'POINTS'));
  const [cTargetValue, setCTargetValue] = useState<number | null>(null);
  const [cDirection, setCDirection] = useState('');
  const [cBaseExamId, setCBaseExamId] = useState<string | undefined>(undefined);
  const [cReviewExamId, setCReviewExamId] = useState<string | undefined>(undefined);
  const [cRankScope, setCRankScope] = useState<string | undefined>(undefined);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailOverride, setDetailOverride] = useState<any>(null);
  const [entryKind, setEntryKind] = useState<'ACTION' | 'OBSERVATION' | 'REVIEW'>('ACTION');
  const [entryText, setEntryText] = useState('');
  const [entryDate, setEntryDate] = useState(localToday());
  const [entrySaving, setEntrySaving] = useState(false);

  const [reviewCurrentExamId, setReviewCurrentExamId] = useState<string>('');
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewModalOpen, setReviewModalOpen] = useState(false);
  const [reviewResult, setReviewResult] = useState<any>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);

  const [stateModal, setStateModal] = useState<{ state: string; label: string } | null>(null);
  const [stateReason, setStateReason] = useState('');
  const [stateSaving, setStateSaving] = useState(false);

  useRegisterPageContext({
    pageId: 'followup',
    studentId: studentId || undefined,
    classId: classId || undefined,
    filters: { state, overdueOnly }
  });

  const syncUrl = useCallback((patch: Record<string, string | undefined>) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v) next.set(k, v); else next.delete(k);
      }
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const loadBase = useCallback(async () => {
    try {
      const [cls, stu, ex, tags] = await Promise.all([
        callApi<any>(() => window.studyAPI.classes.list({ page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.students.list({ page: 1, pageSize: 200, filter: { status: 'ACTIVE' } })),
        callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.knowledge.catalog({ namespace: 'QUESTION_TYPE', includeInactive: false })).catch(() => [])
      ]);
      setClasses(normItems(cls));
      setStudents(normItems(stu));
      setExams(normItems(ex));
      setTypeTags(normItems(tags));
    } catch (err) {
      message.error(friendlyError(err));
    }
  }, []);

  useEffect(() => { void loadBase(); }, [loadBase]);

  // Keep URL ?studentId= changes reactive (e.g. navigating from another page while already on /followups).
  const urlStudentId = searchParams.get('studentId');
  const urlCreate = searchParams.get('create');
  const urlTagId = searchParams.get('tagId');
  const urlMetricRef = searchParams.get('metricRef');
  const urlKind = searchParams.get('kind');
  const urlExamParam = searchParams.get('examId');
  const urlClassParam = searchParams.get('classId');
  useEffect(() => {
    if (urlStudentId !== null && urlStudentId !== studentId) {
      setStudentId(urlStudentId);
      setCStudentId(urlStudentId);
      setPage(1);
    }
  }, [urlStudentId]);
  useEffect(() => {
    if (urlCreate !== '1') return;
    setCreateOpen(true);
    setCTagId(urlTagId || '');
    setCMetricRef(urlMetricRef || (urlTagId ? 'ITEM_RATE' : ''));
    setCKind(urlKind || (urlTagId ? 'ITEM_RATE' : 'POINTS'));
    setCExamId(urlExamParam || '');
    if (urlStudentId) setCStudentId(urlStudentId);
    if (urlClassParam) { setClassId(urlClassParam); }
  }, [urlCreate, urlTagId, urlMetricRef, urlKind, urlExamParam, urlStudentId, urlClassParam]);

  const closeCreateModal = () => {
    setCreateOpen(false);
    if (searchParams.get('create')) syncUrl({ create: undefined });
  };

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.followups.list({
        studentId: studentId || undefined,
        classId: classId || undefined,
        state: (state || 'ALL') as any,
        overdueOnly: overdueOnly || undefined,
        page, pageSize: 20
      }));
      setListData(res);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [studentId, classId, state, overdueOnly, page]);

  useEffect(() => { void loadList(); }, [loadList]);

  const detailFromList = useMemo(() => {
    if (!detailId) return null;
    return normItems(listData).find((r: any) => r.id === detailId) || null;
  }, [detailId, listData]);
  const detail = detailOverride && detailOverride.id === detailId ? detailOverride : detailFromList;

  const openDetail = (row: any) => {
    setDetailId(row.id);
    setDetailOverride(row);
    setEntryText('');
    setEntryDate(localToday());
    setReviewResult(null);
    setReviewError(null);
  };

  const handleCreate = async () => {
    if (!cStudentId) { message.warning('请选择关注学生'); return; }
    const metricRefFinal = cMetricRef.trim() || (cTagId ? 'ITEM_RATE' : '');
    if (!metricRefFinal) { message.warning('请填写关注学科/指标 metricRef（如 subject:math:raw）'); return; }
    if (!cReason.trim()) { message.warning('请填写关注原因 reason'); return; }
    if (cKind === 'RANK' && !cRankScope) { message.warning('目标类型为排名 RANK 时，必须选择排名范围 rankScope（如 CLASS/SCHOOL）'); return; }
    if (cKind === 'ITEM_RATE' && !cTagId.trim()) { message.warning('目标类型为 ITEM_RATE 题型得分率时，必须选择关联题型标签'); return; }
    setCreating(true);
    try {
      const target: Record<string, unknown> = { kind: cKind };
      if (cTargetValue !== null && cTargetValue !== undefined && Number.isFinite(cTargetValue)) target.targetValue = Number(cTargetValue);
      if (cDirection.trim()) target.direction = cDirection.trim();
      if (cBaseExamId) target.baselineExamId = cBaseExamId;
      if (cReviewExamId) target.reviewExamId = cReviewExamId;
      if (cKind === 'RANK' && cRankScope) target.rankScope = cRankScope;
      const subMatch = metricRefFinal.match(/^subject:([^:]+):/);
      if (subMatch) target.subjectCode = subMatch[1];
      await callApi(async () => window.studyAPI.followups.create({
        data: {
          studentId: cStudentId,
          classId: classId || null,
          examId: cExamId || cBaseExamId || null,
          metricRef: metricRefFinal,
          tagId: cTagId.trim() || null,
          reason: cReason.trim(),
          target,
          ownerLabel: '班主任',
          source: 'MANUAL'
        },
        guard: await newWriteGuard('新建教学关注')
      }));
      message.success('已新建关注记录');
      closeCreateModal();
      setCMetricRef(''); setCTagId(''); setCReason(''); setCTargetValue(null); setCDirection(''); setCExamId('');
      void loadList();
    } catch (err) {
      if ((err as any)?.code === 'STALE_REVISION') message.warning('数据版本已变化（STALE_REVISION），请重试提交');
      else message.error(friendlyError(err));
    } finally {
      setCreating(false);
    }
  };

  const handleAddEntry = async () => {
    if (!detailId) return;
    if (!entryText.trim()) { message.warning('请填写记录文字内容'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) { message.warning('记录日期须为 YYYY-MM-DD 格式'); return; }
    setEntrySaving(true);
    try {
      await callApi(async () => window.studyAPI.followups.addEntry({
        followupId: detailId, kind: entryKind, text: entryText.trim(), entryDate,
        comparisonRef: { source: 'TEACHER_ENTRY', recordedAt: new Date().toISOString() },
        guard: await newWriteGuard(`追加${ENTRY_KIND_LABEL[entryKind]}记录`)
      }));
      message.success('已追加跟进记录（关注状态保持不变，需教师手动确认变更）');
      setEntryText('');
      void loadList();
      setDetailOverride(null);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setEntrySaving(false);
    }
  };

  const handleReview = async () => {
    if (!detailId) return;
    setReviewLoading(true);
    setReviewError(null);
    setReviewResult(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.followups.review({
        followupId: detailId, ...(reviewCurrentExamId ? { currentExamId: reviewCurrentExamId } : {})
      }));
      setReviewResult(res);
      setReviewModalOpen(true);
    } catch (err) {
      setReviewError(friendlyError(err));
      message.error(friendlyError(err));
    } finally {
      setReviewLoading(false);
    }
  };

  const handleUpdateState = async () => {
    if (!detailId || !stateModal) return;
    if (stateReason.trim().length < 2) { message.warning('请填写至少2个字的具体原因'); return; }
    setStateSaving(true);
    try {
      await callApi(async () => window.studyAPI.followups.updateState({
        followupId: detailId, state: stateModal.state as any, note: stateReason.trim(),
        guard: await newWriteGuard(stateReason.trim())
      }));
      message.success(`跟进状态已更新为「${stateModal.label}」`);
      setStateModal(null);
      setStateReason('');
      void loadList();
      setDetailOverride(null);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setStateSaving(false);
    }
  };

  const rows = normItems(listData).filter((r: any) => {
    if (!keyword.trim()) return true;
    const kw = keyword.trim().toLowerCase();
    return String(r.metricRef || '').toLowerCase().includes(kw)
      || String(r.reason || '').toLowerCase().includes(kw)
      || String(r.studentName || '').toLowerCase().includes(kw);
  });

  const comp = reviewResult?.comparison;
  const metricVal = (v: any) => (v && typeof v === 'object' ? (v.value === null || v.value === undefined ? '—' : String(v.value)) : (v === null || v === undefined ? '—' : String(v)));

  const columns: any[] = [
    {
      title: '学生姓名', key: 'student', width: 120,
      render: (_: any, r: any) => <Link to={`/students/${r.studentId}`}>{r.studentName || r.studentId}</Link>
    },
    { title: '关注指标 metricRef', dataIndex: 'metricRef', width: 180 },
    { title: '关注原因', dataIndex: 'reason', width: 220, render: (t: string) => <Typography.Text ellipsis={{ tooltip: t }} style={{ maxWidth: 220 }}>{t}</Typography.Text> },
    { title: '目标摘要', key: 'target', width: 240, render: (_: any, r: any) => <span style={{ fontSize: 12 }}>{targetSummary(r.target)}</span> },
    { title: '状态', dataIndex: 'state', width: 100, render: (s: string) => <StatusTag value={s} /> },
    {
      title: '复查提示', key: 'due', width: 120,
      render: (_: any, r: any) => {
        const due = Boolean(r.dueForReview) || r.reviewPreview?.state === 'READY_FOR_REVIEW';
        return due ? <Tag color="orange">建议复查</Tag> : <span style={{ fontSize: 12, color: '#94a3b8' }}>—</span>;
      }
    },
    { title: '更新时间', dataIndex: 'updatedAt', width: 160, render: (v: string) => formatDateTime(v) },
    { title: '操作', key: 'op', width: 110, render: (_: any, r: any) => <Button size="small" type="link" onClick={() => openDetail(r)}>详情与处理</Button> }
  ];

  return (
    <div data-testid="followups-page">
      <PageHeader
        title="教学跟进"
        subtitle="关注、指导措施与复查均由教师记录与确认；系统只提供对比证据，绝不自动判定结束或改变成绩"
        extra={
          <Button type="primary" data-testid="followup-create-btn" onClick={() => { setCStudentId(studentId || ''); setCreateOpen(true); }}>
            新建关注
          </Button>
        }
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap size={12}>
          <span>状态
            <Select
              {...SELECT_COMMON} aria-label="跟进状态筛选" style={{ width: 150, marginLeft: 6 }}
              value={state}
              options={[
                { value: 'ALL', label: '全部未归档' }, { value: 'OPEN', label: 'OPEN 跟进中' },
                { value: 'REVIEW', label: 'REVIEW 待复查' }, { value: 'RESOLVED', label: 'RESOLVED 已结束' },
                { value: 'ARCHIVED', label: 'ARCHIVED 已归档' }
              ]}
              onChange={(v) => { setState(v); setPage(1); syncUrl({ state: v === 'ALL' ? undefined : v }); }}
            />
          </span>
          <span>班级
            <Select
              {...SELECT_COMMON} allowClear aria-label="跟进班级筛选" style={{ width: 160, marginLeft: 6 }}
              placeholder="全部班级" value={classId || undefined}
              options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
              onChange={(v) => { setClassId(v || ''); setPage(1); syncUrl({ classId: v || undefined }); }}
            />
          </span>
          <span>学生
            <Select
              {...SELECT_COMMON} allowClear aria-label="跟进学生筛选" style={{ width: 180, marginLeft: 6 }}
              placeholder="全部学生" value={studentId || undefined}
              options={
                (studentId && !students.some((s) => s.id === studentId) ? [{ value: studentId, label: `学生 ${studentId}` }] : [])
                  .concat(students.map((s: any) => ({ value: s.id, label: s.displayName })))
              }
              onChange={(v) => { setStudentId(v || ''); setPage(1); syncUrl({ studentId: v || undefined }); }}
            />
          </span>
          <Checkbox checked={overdueOnly} onChange={(e) => { setOverdueOnly(e.target.checked); setPage(1); syncUrl({ overdueOnly: e.target.checked ? '1' : undefined }); }}>
            只看待复查/逾期
          </Checkbox>
          <Input
            size="small" allowClear aria-label="跟进关键词筛选" placeholder="关键词（筛选指标/原因/姓名）"
            style={{ width: 210 }} value={keyword} onChange={(e) => setKeyword(e.target.value)}
          />
        </Space>
      </Card>

      <QueryState
        loading={loading} error={error} onRetry={() => void loadList()}
        empty={!loading && !error && rows.length === 0}
        emptyText="当前筛选条件下暂无关注记录。可点击右上角「新建关注」为学生创建阶段目标与跟进记录。"
      >
        <Table
          size="small" rowKey="id" columns={columns} dataSource={rows} scroll={{ x: 'max-content' }}
          pagination={{ current: page, pageSize: 20, total: Number(listData?.total || rows.length), onChange: (p) => setPage(p), showTotal: (t) => `共 ${t} 条` }}
        />
      </QueryState>

      <Modal
        title="新建关注与阶段目标" open={createOpen} onCancel={closeCreateModal}
        onOk={() => void handleCreate()} confirmLoading={creating} okText="创建关注" width={640}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <div>
            <div>学生（必选）</div>
            <Select
              {...SELECT_COMMON} aria-label="新建关注学生" style={{ width: '100%' }}
              placeholder="选择学生" value={cStudentId || undefined} onChange={setCStudentId}
              options={students.map((s: any) => ({ value: s.id, label: `${s.displayName}（${s.id.slice(0, 8)}）` }))}
            />
          </div>
          <div>
            <div>关联考试（可选，复查对比默认上下文考试）</div>
            <Select
              {...SELECT_COMMON} allowClear aria-label="关注关联考试" style={{ width: '100%' }}
              placeholder="选择考试（可选）" value={cExamId || undefined} onChange={(v) => setCExamId(v || '')}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
            />
          </div>
          <div>
            <div>关注学科/指标 metricRef（必填）</div>
            <Input
              aria-label="关注指标" value={cMetricRef} onChange={(e) => setCMetricRef(e.target.value)}
              placeholder="示例：subject:math:raw、total:source:new_gaokao 或 ITEM_RATE（题型指标）" maxLength={120}
            />
          </div>
          <div>
            <div>关联题型标签（可选；选择后自动按 ITEM_RATE 题型得分率目标跟踪）</div>
            <Select
              {...SELECT_COMMON} allowClear aria-label="关注标签ID" style={{ width: '100%' }}
              placeholder="从题型字典选择标签（无需手输 UUID）"
              value={cTagId || undefined}
              onChange={(v) => {
                setCTagId(v || '');
                if (v) {
                  setCKind('ITEM_RATE');
                  if (!cMetricRef.trim()) setCMetricRef('ITEM_RATE');
                }
              }}
              options={
                (cTagId && !typeTags.some((t: any) => t.id === cTagId) ? [{ value: cTagId, label: `当前标签 ${cTagId}` }] : [])
                  .concat(typeTags.map((t: any) => ({ value: t.id, label: `${t.label}（${t.code || ''}${t.subjectCode || t.subject_code ? ' · ' + (t.subjectCode || t.subject_code) : ''}）` })))
              }
            />
          </div>
          <div>
            <div>关注原因 reason（必填）</div>
            <Input.TextArea aria-label="关注原因" rows={3} value={cReason} onChange={(e) => setCReason(e.target.value)} placeholder="具体说明关注原因与课堂观察证据（自由备注默认不外发 AI）" maxLength={1000} />
          </div>
          <Card size="small" type="inner" title="目标设置 target">
            <Space direction="vertical" style={{ width: '100%' }} size={8}>
              <Space wrap>
                <span>目标类型
                  <Select
                    {...SELECT_COMMON} aria-label="目标类型" style={{ width: 140, marginLeft: 6 }} value={cKind} onChange={setCKind}
                    options={[
                      { value: 'POINTS', label: 'POINTS 分数' }, { value: 'RANK', label: 'RANK 名次' },
                      { value: 'SCORE_RATE', label: 'SCORE_RATE 得分率' }, { value: 'ITEM_RATE', label: 'ITEM_RATE 题型得分率' }
                    ]}
                  />
                </span>
                <span>目标值
                  <InputNumber aria-label="目标值" style={{ marginLeft: 6, width: 140 }} value={cTargetValue} onChange={setCTargetValue} placeholder="数值" />
                </span>
                <span>方向说明
                  <Input size="small" aria-label="方向说明" style={{ marginLeft: 6, width: 150 }} value={cDirection} onChange={(e) => setCDirection(e.target.value)} placeholder="如 HIGHER_BETTER" />
                </span>
              </Space>
              <Space wrap>
                <span>基线考试
                  <Select
                    {...SELECT_COMMON} allowClear aria-label="基线考试" style={{ width: 220, marginLeft: 6 }} placeholder="选择基线考试"
                    value={cBaseExamId} onChange={setCBaseExamId}
                    options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
                  />
                </span>
                <span>复查考试
                  <Select
                    {...SELECT_COMMON} allowClear aria-label="复查考试" style={{ width: 220, marginLeft: 6 }} placeholder="可选指定复查考试"
                    value={cReviewExamId} onChange={setCReviewExamId}
                    options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
                  />
                </span>
              </Space>
              <div>
                <span>排名范围 rankScope{cKind === 'RANK' ? '（RANK 必选）' : '（仅排名目标）'}</span>
                <Select
                  {...SELECT_COMMON} allowClear aria-label="排名范围" style={{ width: 220, marginLeft: 8, marginTop: 4 }}
                  placeholder={cKind === 'RANK' ? '排名目标必须选择范围' : '选择排名范围（可选）'}
                  value={cRankScope} onChange={setCRankScope}
                  options={[
                    { value: 'CLASS', label: 'CLASS 班级' }, { value: 'SCHOOL', label: 'SCHOOL 学校/年级' },
                    { value: 'DISTRICT', label: 'DISTRICT 区县' }, { value: 'CITY', label: 'CITY 市' }, { value: 'PROVINCE', label: 'PROVINCE 省' }
                  ]}
                />
              </div>
            </Space>
          </Card>
        </Space>
      </Modal>

      <Drawer
        title={detail ? `关注详情：${detail.studentName || detail.studentId} - ${detail.metricRef}` : '关注详情'}
        width={680} open={Boolean(detailId)} onClose={() => { setDetailId(null); setDetailOverride(null); }}
      >
        {detail ? (
          <Space direction="vertical" style={{ width: '100%' }} size={14}>
            <Descriptions size="small" column={1} bordered>
              <Descriptions.Item label="学生">{detail.studentName || detail.studentId}（<Link to={`/students/${detail.studentId}`}>查看档案</Link>）</Descriptions.Item>
              <Descriptions.Item label="指标">{detail.metricRef}</Descriptions.Item>
              <Descriptions.Item label="关注原因">{detail.reason}</Descriptions.Item>
              <Descriptions.Item label="目标">{targetSummary(detail.target)}</Descriptions.Item>
              <Descriptions.Item label="状态"><StatusTag value={detail.state} /> {detail.dueForReview ? <Tag color="orange" style={{ marginLeft: 8 }}>建议复查（状态仍由教师决定）</Tag> : null}</Descriptions.Item>
              <Descriptions.Item label="负责人 / 来源">{detail.ownerLabel || '班主任'}</Descriptions.Item>
            </Descriptions>

            <Card
              size="small" title="复查对比证据"
              extra={
                <Space size={6} wrap>
                  <Select
                    {...SELECT_COMMON} allowClear aria-label="复查当前考试" style={{ width: 180 }}
                    placeholder="默认自动选取后续考试" value={reviewCurrentExamId || undefined} onChange={(v) => setReviewCurrentExamId(v || '')}
                    options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
                  />
                  <Button size="small" type="primary" loading={reviewLoading} onClick={() => void handleReview()}>复查对比</Button>
                </Space>
              }
            >
              {reviewError ? <Alert type="error" message={reviewError} style={{ marginBottom: 8 }} /> : null}
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
                复查对比只计算基线与复查考试的同口径变化，不会自动改变跟进状态。底部按钮需教师确认原因后才会更新状态。
              </Typography.Paragraph>
              <Space wrap>
                <Button size="small" onClick={() => { setStateModal({ state: 'REVIEW', label: '待复查' }); setStateReason(''); }}>标记进入复查</Button>
                <Button size="small" type="primary" onClick={() => { setStateModal({ state: 'RESOLVED', label: '已结束' }); setStateReason(''); }}>确认改善并结束</Button>
                <Button size="small" onClick={() => { setStateModal({ state: 'OPEN', label: '跟进中' }); setStateReason(''); }}>继续跟进</Button>
                <Button size="small" danger onClick={() => { setStateModal({ state: 'ARCHIVED', label: '已归档' }); setStateReason(''); }}>归档</Button>
              </Space>
            </Card>

            <Card size="small" title="追加记录（不会自动改变关注状态）">
              <Space direction="vertical" style={{ width: '100%' }} size={8}>
                <Space wrap>
                  <Select
                    {...SELECT_COMMON} aria-label="记录类型" style={{ width: 200 }} value={entryKind} onChange={(v) => setEntryKind(v)}
                    options={[
                      { value: 'ACTION', label: 'ACTION 指导措施' },
                      { value: 'OBSERVATION', label: 'OBSERVATION 课堂观察' },
                      { value: 'REVIEW', label: 'REVIEW 教师复查说明' }
                    ]}
                  />
                  <Input type="date" aria-label="记录日期" style={{ width: 170 }} value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
                </Space>
                <Input.TextArea rows={3} aria-label="记录文字" value={entryText} onChange={(e) => setEntryText(e.target.value)} placeholder="记录本次指导措施、课堂观察表现或复查说明" maxLength={2000} />
                <Button type="primary" loading={entrySaving} onClick={() => void handleAddEntry()}>追加记录</Button>
              </Space>
            </Card>

            <Card size="small" title={`跟进记录时间线（${Array.isArray(detail.entries) ? detail.entries.length : 0}）`}>
              <Timeline
                items={(Array.isArray(detail.entries) ? detail.entries : []).slice().reverse().map((e: any, idx: number) => ({
                  key: e.id || idx,
                  children: (
                    <div>
                      <Space size={6} wrap>
                        <Tag color={e.kind === 'ACTION' ? 'blue' : e.kind === 'REVIEW' ? 'green' : 'default'}>{ENTRY_KIND_LABEL[e.kind] || e.kind}</Tag>
                        <span style={{ fontSize: 12, color: '#64748b' }}>{e.entryDate || formatDateTime(e.createdAt)}</span>
                        {e.authorLabel ? <span style={{ fontSize: 12, color: '#64748b' }}>记录人：{e.authorLabel}</span> : null}
                      </Space>
                      <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{e.text}</div>
                      {e.comparisonRef && Object.keys(e.comparisonRef).length > 0 ? (
                        <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 2 }}>comparisonRef：{JSON.stringify(e.comparisonRef).slice(0, 160)}</div>
                      ) : null}
                    </div>
                  )
                }))}
              />
            </Card>
          </Space>
        ) : null}
      </Drawer>

      <Modal
        title="复查对比结果（仅作证据，不自动下结论）" open={reviewModalOpen}
        onCancel={() => setReviewModalOpen(false)} width={640}
        footer={
          <Space wrap>
            <Button onClick={() => { setReviewModalOpen(false); setStateModal({ state: 'REVIEW', label: '待复查' }); setStateReason(''); }}>标记进入复查</Button>
            <Button type="primary" onClick={() => { setReviewModalOpen(false); setStateModal({ state: 'RESOLVED', label: '已结束' }); setStateReason(''); }}>确认改善并结束</Button>
            <Button onClick={() => { setReviewModalOpen(false); setStateModal({ state: 'OPEN', label: '跟进中' }); setStateReason(''); }}>继续跟进</Button>
            <Button danger onClick={() => { setReviewModalOpen(false); setStateModal({ state: 'ARCHIVED', label: '已归档' }); setStateReason(''); }}>归档</Button>
          </Space>
        }
      >
        {reviewResult ? (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            {!reviewResult.sufficient || !reviewResult.comparable ? (
              <Alert
                type="warning" showIcon
                message="数据不足或口径不可比（含缺考/未知N），保持待教师核查，不做自动结论"
                description={reviewResult.message}
              />
            ) : (
              <Alert type="success" showIcon message="本次基线与复查指标口径可比，以下变化供教师参考" description="是否改善、继续跟进或结束仍须教师核实课堂表现后确认。" />
            )}
            {comp ? (
              <Descriptions bordered size="small" column={1}>
                <Descriptions.Item label="基线值 base.value">{metricVal(comp.base)}</Descriptions.Item>
                <Descriptions.Item label="复查值 current.value">{metricVal(comp.current)}</Descriptions.Item>
                <Descriptions.Item label="变化 delta / 方向">
                  {comp.delta === null || comp.delta === undefined ? '—' : String(comp.delta)}{comp.unit ? ` ${comp.unit}` : ''}{' '}
                  <DirectionCell delta={comp.delta} direction={comp.direction} comparability={comp.comparability} unit={comp.unit} reasons={reviewResult.reasons} />
                </Descriptions.Item>
                <Descriptions.Item label="可比性">{comp.comparability || '—'}</Descriptions.Item>
                <Descriptions.Item label="单位">{comp.unit || '—'}</Descriptions.Item>
              </Descriptions>
            ) : <Alert type="info" message="无可展示的对比数值" />}
            <div><strong>系统说明 message：</strong>{reviewResult.message || '—'}</div>
            {Array.isArray(reviewResult.reasons) && reviewResult.reasons.length ? (
              <div>
                <strong>原因 reasons：</strong>
                <ul style={{ marginTop: 4, paddingLeft: 20 }}>{reviewResult.reasons.map((r: string, i: number) => <li key={i}>{r}</li>)}</ul>
              </div>
            ) : null}
          </Space>
        ) : null}
      </Modal>

      <Modal
        title={`确认状态变更：${stateModal?.label || ''}`} open={Boolean(stateModal)}
        onCancel={() => setStateModal(null)} onOk={() => void handleUpdateState()}
        confirmLoading={stateSaving} okText="确认变更" okButtonProps={{ disabled: stateReason.trim().length < 2 }}
      >
        <p>教师是跟进状态的唯一决策者。本次变更会写入审计与复查记录。</p>
        <Input.TextArea
          rows={3} aria-label="状态变更原因" placeholder="请填写具体原因（至少2字）"
          value={stateReason} onChange={(e) => setStateReason(e.target.value)}
        />
      </Modal>
    </div>
  );
}
