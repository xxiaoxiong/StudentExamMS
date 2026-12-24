import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Form, Input, InputNumber, Modal, Segmented, Select, Space, Table, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import { DirectionBadge, EmptyState, ErrorNotice, LoadingBlock, Pill, SectionCard, V2PageHeader, formatScore } from '../../components/history-ui';
import { ReportPreviewModal } from '../../components/ReportPreviewModal';
import { tokens } from '../../theme/tokens';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT } from '../../../shared/history-domain';

const STATE_LABEL: Record<string, string> = { OPEN: '进行中', REVIEW: '待复查', RESOLVED: '已完成', ARCHIVED: '已归档' };
const STATE_TONE: Record<string, 'warn' | 'info' | 'ok' | 'neutral'> = { OPEN: 'warn', REVIEW: 'info', RESOLVED: 'ok', ARCHIVED: 'neutral' };

export function FollowupsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const scope = useHistoryScope({ requireExam: false });
  const dataRevision = useContextStore((s) => s.dataRevision);
  const [bucket, setBucket] = useState<'active' | 'review' | 'done' | 'all'>('active');
  const [reviewTarget, setReviewTarget] = useState<any | null>(null);
  const [reviewResult, setReviewResult] = useState<any | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [decisionNote, setDecisionNote] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [form] = Form.useForm();
  const kindWatch = Form.useWatch('kind', form);

  useRegisterPageContext({ pageId: 'followup', classId: scope.classId || undefined, subjectCode: 'history', metricCode: HISTORY_RAW_METRIC, filters: { bucket } });

  const listQ = useQuery({
    queryKey: ['followups', 'list', scope.classId, bucket, dataRevision],
    queryFn: () => callApi<any>(() => window.studyAPI.followups.list({
      classId: scope.classId || undefined, page: 1, pageSize: 100,
      state: bucket === 'active' ? 'ACTIVE' : bucket === 'review' ? 'REVIEW' : bucket === 'done' ? 'RESOLVED' : 'ALL'
    }))
  });
  const studentsQ = useQuery({
    queryKey: ['students', 'options', scope.classId],
    enabled: Boolean(createOpen),
    queryFn: () => callApi<any>(() => window.studyAPI.students.list({ filter: { status: 'ACTIVE', ...(scope.classId ? { classId: scope.classId } : {}) }, page: 1, pageSize: 200 }))
  });

  const items: any[] = listQ.data?.items || [];
  const filtered = bucket === 'active' ? items.filter((i) => i.state === 'OPEN' || i.state === 'REVIEW') : bucket === 'done' ? items.filter((i) => i.state === 'RESOLVED') : items;

  const openReview = async (f: any) => {
    setReviewTarget(f); setReviewResult(null); setDecisionNote(''); setReviewLoading(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.followups.review({ followupId: f.id }));
      setReviewResult(res);
    } catch (err) {
      setReviewResult({ sufficient: false, message: err instanceof Error ? err.message : String(err), comparison: null, reasons: [] });
    } finally { setReviewLoading(false); }
  };

  const decide = async (mode: 'COMPLETE' | 'CONTINUE' | 'ARCHIVE') => {
    if (!reviewTarget) return;
    if (decisionNote.trim().length < 2) { message.warning('请填写教师确认说明（至少 2 个字）'); return; }
    setDeciding(true);
    try {
      if (mode === 'COMPLETE' || mode === 'ARCHIVE') {
        const guard = await newWriteGuard(`教师确认${mode === 'COMPLETE' ? '完成' : '归档'}跟进：${decisionNote.trim()}`);
        const res = await callApi<any>(() => window.studyAPI.followups.updateState({
          followupId: reviewTarget.id, state: mode === 'COMPLETE' ? 'RESOLVED' : 'ARCHIVED', note: decisionNote.trim(), guard
        }));
        if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
      } else {
        const guard = await newWriteGuard(`教师复查后继续关注：${decisionNote.trim()}`);
        const comparisonRef = reviewResult?.comparison ? { baselineExamId: reviewResult.baselineExamId, reviewExamId: reviewResult.reviewExamId, comparable: reviewResult.comparable, delta: reviewResult.comparison.delta, direction: reviewResult.comparison.direction } : {};
        await callApi<any>(() => window.studyAPI.followups.addEntry({
          followupId: reviewTarget.id, kind: 'REVIEW', text: decisionNote.trim(), comparisonRef, guard
        }));
        const guard2 = await newWriteGuard(`教师复查后继续关注：${decisionNote.trim()}`);
        await callApi<any>(() => window.studyAPI.followups.updateState({ followupId: reviewTarget.id, state: 'OPEN', note: decisionNote.trim(), guard: guard2 }));
      }
      message.success(mode === 'COMPLETE' ? '已由教师确认完成（系统不会自动关单）' : mode === 'ARCHIVE' ? '已归档' : '已记录复查并继续关注');
      setReviewTarget(null); setReviewResult(null);
      await queryClient.invalidateQueries();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally { setDeciding(false); }
  };

  const submitCreate = async () => {
    try {
      const values = await form.validateFields();
      setCreating(true);
      const guard = await newWriteGuard('教师新建历史教学跟进');
      const target: Record<string, unknown> = {
        kind: values.kind || 'SCORE_RATE', subjectCode: HISTORY_SUBJECT, metricCode: HISTORY_RAW_METRIC,
        ...(values.targetValue !== undefined && values.targetValue !== null ? { targetValue: Number(values.targetValue) } : {})
      };
      if (values.kind === 'RANK') target.rankScope = values.rankScope || 'SCHOOL';
      const res = await callApi<any>(() => window.studyAPI.followups.create({
        data: {
          studentId: values.studentId, classId: scope.classId || null,
          examId: scope.latestHistoryExamId || null, metricRef: HISTORY_RAW_METRIC,
          reason: String(values.reason).trim(), target, source: 'MANUAL'
        },
        guard
      }));
      if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
      message.success('已创建历史教学跟进');
      setCreateOpen(false); form.resetFields();
      await queryClient.invalidateQueries();
    } catch (err) {
      if ((err as { errorFields?: unknown }).errorFields) return;
      message.error(err instanceof Error ? err.message : String(err));
    } finally { setCreating(false); }
  };

  const columns: any[] = [
    {
      title: '学生', dataIndex: 'studentName', width: 110,
      render: (v: string, r: any) => <Button type="link" size="small" style={{ padding: 0, fontWeight: 600 }} onClick={() => { const sp = new URLSearchParams(); if (scope.classId) sp.set('classId', scope.classId); if (r.examId) sp.set('examId', r.examId); navigate(`/students/${encodeURIComponent(r.studentId)}${sp.toString() ? `?${sp}` : ''}`); }}>{v || '学生'}</Button>
    },
    { title: '依据与计划行动', dataIndex: 'reason', width: 300, render: (v: string) => <span style={{ fontSize: 13 }}>{v}</span> },
    {
      title: '复查目标', key: 'target', width: 170,
      render: (_: unknown, r: any) => {
        const t = r.target || {};
        const kind = t.kind || 'POINTS';
        return <span style={{ fontSize: 12 }}>{kind === 'SCORE_RATE' ? '历史得分率' : kind === 'RANK' ? `历史排名（${t.rankScope || '范围未定'}）` : '历史原始分'}{t.targetValue !== undefined && t.targetValue !== null ? ` · 目标 ${t.targetValue}${kind === 'SCORE_RATE' ? '%' : kind === 'RANK' ? ' 名' : ' 分'}` : ''}</span>;
      }
    },
    { title: '状态', dataIndex: 'state', width: 96, render: (v: string) => <Pill tone={STATE_TONE[v] || 'neutral'}>{STATE_LABEL[v] || v}</Pill> },
    {
      title: '复查证据', key: 'preview', width: 230,
      render: (_: unknown, r: any) => {
        const p = r.reviewPreview;
        if (!p) return <span style={{ color: tokens.color.textMuted }}>—</span>;
        if (p.state === 'READY_FOR_REVIEW') {
          return (
            <Space direction="vertical" size={2}>
              <Pill tone="ok">有可比新证据</Pill>
              {p.comparison ? <span style={{ fontSize: 12 }}>变化：<DirectionBadge delta={p.comparison.delta} unit={p.comparison.unit === 'pp' ? 'pp' : p.comparison.unit === 'point' ? 'point' : 'rank'} direction={p.comparison.direction} comparability={p.comparison.comparability} /></span> : null}
            </Space>
          );
        }
        return <span style={{ fontSize: 12, color: tokens.color.textMuted }} title={p.message}>待复查：{String(p.message || '').slice(0, 30)}</span>;
      }
    },
    {
      title: '操作', key: 'op', width: 200, fixed: 'right',
      render: (_: unknown, r: any) => (
        <Space size={8}>
          <Button size="small" type="link" style={{ padding: 0 }} onClick={() => void openReview(r)}>{r.reviewPreview?.state === 'READY_FOR_REVIEW' ? '查看复查' : '复查'}</Button>
          <Button size="small" type="link" style={{ padding: 0 }} onClick={() => { const sp = new URLSearchParams(); if (scope.classId) sp.set('classId', scope.classId); navigate(`/students/${encodeURIComponent(r.studentId)}${sp.toString() ? `?${sp}` : ''}`); }}>学生档案</Button>
        </Space>
      )
    }
  ];

  return (
    <div data-testid="followups-page">
      <V2PageHeader
        title="教学跟进"
        description="自动信号只是复核线索；这里是教师确认后的正式跟进。下次导入历史考试后会提示可比新证据，由教师手动确认继续或完成，AI 不会自动关单。"
        actions={
          <>
            <Button onClick={() => setReportOpen(true)} data-testid="followups-export-btn">导出跟进汇总</Button>
            <Button type="primary" onClick={() => setCreateOpen(true)} data-testid="followups-create-btn">新建跟进</Button>
          </>
        }
      />
      {scope.resetNotice ? <Alert type="info" showIcon message={scope.resetNotice} style={{ marginBottom: 12 }} /> : null}
      {listQ.error ? <ErrorNotice error={listQ.error} onRetry={() => void listQ.refetch()} /> : null}
      <SectionCard
        title={<span>当前班级：{scope.className} · 共 {filtered.length} 条</span>}
        extra={<Segmented value={bucket} onChange={(v) => setBucket(v as typeof bucket)} options={[{ label: '进行中/待复查', value: 'active' }, { label: '待复查', value: 'review' }, { label: '已完成', value: 'done' }, { label: '全部', value: 'all' }]} />}
        bodyStyle={{ padding: 0 }}
      >
        {listQ.isLoading ? <LoadingBlock /> : filtered.length === 0 ? (
          <EmptyState
            testId="followups-empty"
            title={bucket === 'done' ? '还没有已完成的教学跟进' : '还没有教学跟进'}
            description="可以从学生档案或消息复核中建立跟进，写明依据、计划行动和复查目标；下一次导入历史考试后会提示复查效果。"
            primaryText="新建跟进"
            primaryAction={() => setCreateOpen(true)}
          />
        ) : (
          <Table rowKey="id" size="small" dataSource={filtered} columns={columns} pagination={{ pageSize: 20, hideOnSinglePage: true }} scroll={{ x: 'max-content' }} />
        )}
      </SectionCard>

      <Modal
        title="教师复查与决定"
        open={Boolean(reviewTarget)}
        onCancel={() => setReviewTarget(null)}
        footer={null}
        width={680}
        destroyOnHidden
      >
        {reviewLoading ? <LoadingBlock text="正在核对同口径历史数据…" /> : reviewTarget ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div style={{ fontSize: 13 }}>学生：<strong>{reviewTarget.studentName || '学生'}</strong>；依据：{reviewTarget.reason}</div>
            {reviewResult ? (
              <>
                <Alert
                  type={reviewResult.sufficient ? (reviewResult.comparable ? 'success' : 'warning') : 'info'}
                  showIcon
                  message={reviewResult.sufficient ? (reviewResult.comparable ? '已找到可比的历史证据' : '有新数据但口径不可比') : '尚无足够新的可比证据'}
                  description={<div><div>{reviewResult.message}</div>{(reviewResult.reasons || []).length ? <div style={{ fontSize: 12, marginTop: 4 }}>{reviewResult.reasons.join('；')}</div> : null}</div>}
                />
                {reviewResult.comparison ? (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
                    <div style={{ background: tokens.color.bgSubtle, padding: 10, borderRadius: 8 }}>
                      <div style={{ fontSize: 12, color: tokens.color.textMuted }}>基线 → 复查</div>
                      <div style={{ fontWeight: 600, marginTop: 4 }}>{formatScore(reviewResult.comparison.base?.value, 1)} → {formatScore(reviewResult.comparison.current?.value, 1)}</div>
                    </div>
                    <div style={{ background: tokens.color.bgSubtle, padding: 10, borderRadius: 8 }}>
                      <div style={{ fontSize: 12, color: tokens.color.textMuted }}>同口径变化</div>
                      <div style={{ marginTop: 4 }}><DirectionBadge delta={reviewResult.comparison.delta} unit={reviewResult.comparison.unit === 'pp' ? 'pp' : reviewResult.comparison.unit === 'point' ? 'point' : 'rank'} direction={reviewResult.comparison.direction} comparability={reviewResult.comparison.comparability} /></div>
                    </div>
                    <div style={{ background: tokens.color.bgSubtle, padding: 10, borderRadius: 8 }}>
                      <div style={{ fontSize: 12, color: tokens.color.textMuted }}>可比性</div>
                      <div style={{ fontWeight: 600, marginTop: 4 }}>{reviewResult.comparable ? '可比' : '不可比'}</div>
                    </div>
                  </div>
                ) : null}
                {reviewResult.comparison?.reasons?.length ? <div style={{ fontSize: 12, color: tokens.color.textMuted }}>{reviewResult.comparison.reasons.slice(0, 3).join('；')}</div> : null}
                <Input.TextArea rows={2} placeholder="教师确认说明（必填，写入跟进记录）" value={decisionNote} onChange={(e) => setDecisionNote(e.target.value)} data-testid="followup-decision-note" />
                <Space wrap>
                  <Button type="primary" loading={deciding} onClick={() => void decide('COMPLETE')} data-testid="followup-confirm-complete">确认完成</Button>
                  <Button loading={deciding} onClick={() => void decide('CONTINUE')} data-testid="followup-confirm-continue">继续关注</Button>
                  <Button loading={deciding} onClick={() => void decide('ARCHIVE')}>归档</Button>
                  <Button onClick={() => setReviewTarget(null)}>暂不决定</Button>
                </Space>
                <div style={{ fontSize: 12, color: tokens.color.textMuted }}>所有决定均由教师显式确认；系统仅记录，不自动修改成绩、不自动关闭跟进。</div>
              </>
            ) : null}
          </Space>
        ) : null}
      </Modal>

      <ReportPreviewModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        title="历史教学跟进与复查汇总报告预览"
        suggestedName="历史教学跟进与复查汇总报告.xlsx"
        request={{
          reportType: 'FOLLOWUP_SUMMARY',
          scope: {
            examIds: scope.classExams.map((e) => e.id),
            ...(scope.classId ? { classIds: [scope.classId] } : {}),
            subjectCodes: [HISTORY_SUBJECT], metricCodes: [HISTORY_RAW_METRIC], populationMode: 'EXAM_PARTICIPANTS'
          }
        }}
      />

      <Modal title="新建历史教学跟进" open={createOpen} onCancel={() => setCreateOpen(false)} onOk={() => void submitCreate()} confirmLoading={creating} okText="确认创建" cancelText="取消" destroyOnHidden>
        <Form form={form} layout="vertical" initialValues={{ kind: 'SCORE_RATE', rankScope: 'SCHOOL' }}>
          <Form.Item name="studentId" label="学生" rules={[{ required: true, message: '请选择学生' }]}>
            <Select
              showSearch optionFilterProp="label" placeholder="选择学生"
              options={((studentsQ.data?.items || []) as any[]).map((s) => ({ value: s.id, label: s.displayName || s.name || '学生' }))}
            />
          </Form.Item>
          <Form.Item name="reason" label="依据与计划行动" rules={[{ required: true, message: '请填写依据与计划行动' }, { min: 2 }]}>
            <Input.TextArea rows={3} placeholder="写明依据、计划行动与期望复查点" />
          </Form.Item>
          <Space size={12} wrap>
            <Form.Item name="kind" label="复查指标">
              <Select style={{ width: 190 }} options={[
                { value: 'SCORE_RATE', label: '历史得分率（同口径，推荐）' },
                { value: 'POINTS', label: '历史原始分' },
                { value: 'RANK', label: '历史排名（需范围）' }
              ]} />
            </Form.Item>
            <Form.Item name="targetValue" label="目标值（可选）">
              <InputNumber style={{ width: 140 }} />
            </Form.Item>
            {kindWatch === 'RANK' ? (
              <Form.Item name="rankScope" label="排名范围">
                <Select style={{ width: 120 }} options={[{ value: 'CLASS', label: '班级' }, { value: 'SCHOOL', label: '学校' }, { value: 'DISTRICT', label: '区县' }, { value: 'CITY', label: '市' }]} />
              </Form.Item>
            ) : null}
          </Space>
          <div style={{ fontSize: 12, color: tokens.color.textMuted }}>基线默认为当前最近历史考试；导入下一次考试后自动提示复查。</div>
        </Form>
      </Modal>
    </div>
  );
}
