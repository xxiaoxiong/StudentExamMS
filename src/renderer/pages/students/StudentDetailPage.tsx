import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Drawer, Form, Input, InputNumber, Modal, Segmented, Select, Space, Table, Typography, message } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import { callApi, newWriteGuard } from '../../api';
import { SourceDrawer } from '../../components/common';
import { ReportPreviewModal } from '../../components/ReportPreviewModal';
import { DiagnosticTaskDrawer } from '../../components/DiagnosticTaskDrawer';
import { friendlyError } from '../../utils/format';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import {
  DirectionBadge, EmptyState, ErrorNotice, LoadingBlock, Pill, SectionCard, V2PageHeader, examDateLabel, formatScore
} from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT, type HistoryStudentTimelineDTO, type HistoryTimelineRecord } from '../../../shared/history-domain';

export function StudentDetailPage() {
  const { id } = useParams();
  const studentId = String(id || '');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const scope = useHistoryScope({ requireExam: false });
  const dataRevision = useContextStore((s) => s.dataRevision);
  const [metricView, setMetricView] = useState<'points' | 'rate'>('points');
  const [selectedExamId, setSelectedExamId] = useState<string>(searchParams.get('examId') || '');
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [followOpen, setFollowOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [diagTaskId, setDiagTaskId] = useState<string | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagStarting, setDiagStarting] = useState(false);
  const [form] = Form.useForm();
  const targetKind = Form.useWatch('kind', form);

  useRegisterPageContext({
    pageId: 'student-detail', studentId, classId: scope.classId || undefined, examId: selectedExamId || undefined,
    subjectCode: 'history', metricCode: HISTORY_RAW_METRIC, filters: { metricView }
  });

  const timelineQ = useQuery({
    queryKey: ['history', 'studentTimeline', studentId, scope.classId, dataRevision],
    enabled: Boolean(studentId),
    queryFn: () => callApi<HistoryStudentTimelineDTO & Record<string, any>>(() => window.studyAPI.analysis.historyStudentTimeline({
      studentId, classId: scope.classId || undefined
    }))
  });
  const studentQ = useQuery({
    queryKey: ['students', 'get', studentId],
    enabled: Boolean(studentId),
    queryFn: () => callApi<any>(() => window.studyAPI.students.get({ studentId }))
  });

  const timeline = timelineQ.data;
  const records = useMemo(() => ((timeline?.records || []) as HistoryTimelineRecord[]).slice().reverse(), [timeline]);
  const selectedRecord = useMemo(() => {
    const all = (timeline?.records || []) as HistoryTimelineRecord[];
    return all.find((r) => r.examId === selectedExamId) || all[all.length - 1] || null;
  }, [timeline, selectedExamId]);

  useEffect(() => {
    if (!timeline) return;
    const all = timeline.records || [];
    if (!selectedExamId && all.length) setSelectedExamId(all[all.length - 1].examId);
    else if (selectedExamId && all.length && !all.some((r) => r.examId === selectedExamId)) setSelectedExamId(all[all.length - 1].examId);
  }, [timeline, selectedExamId]);

  const qaQ = useQuery({
    queryKey: ['history', 'studentQuestions', selectedExamId, studentId, scope.classId],
    enabled: Boolean(selectedExamId),
    queryFn: () => callApi<any>(() => window.studyAPI.questions.historyAnalysis({
      examId: selectedExamId, classId: scope.classId || undefined, studentId, page: 1, pageSize: 200
    }))
  });

  const chartOption = useMemo(() => {
    const rows = (timeline?.records || []) as HistoryTimelineRecord[];
    const values = rows.map((r) => {
      if (r.valueStatus !== 'VALID') return null;
      if (metricView === 'rate') return r.scoreRate;
      return r.points;
    });
    return {
      tooltip: { trigger: 'axis', valueFormatter: (v: any) => (v === null || v === undefined ? '不可用' : `${Number(v).toFixed(1)}${metricView === 'rate' ? '%' : '分'}`) },
      grid: { left: 48, right: 20, top: 44, bottom: 42 },
      xAxis: { type: 'category', data: rows.map((r) => `${r.examName}\n${examDateLabel(r.examDate)}`), axisLabel: { fontSize: 11, lineHeight: 15, color: tokens.color.textSecondary, interval: 0, hideOverlap: true } },
      yAxis: metricView === 'rate'
        ? { type: 'value', min: 0, max: 100, name: '得分率%', nameGap: 12, nameTextStyle: { color: tokens.color.textMuted, fontSize: 11, align: 'left' }, axisLabel: { color: tokens.color.textMuted, fontSize: 11 }, splitLine: { lineStyle: { color: '#eef2f7' } } }
        : { type: 'value', scale: true, name: '原始分', nameGap: 12, nameTextStyle: { color: tokens.color.textMuted, fontSize: 11, align: 'left' }, axisLabel: { color: tokens.color.textMuted, fontSize: 11 }, splitLine: { lineStyle: { color: '#eef2f7' } } },
      series: [{
        type: 'line', data: values, connectNulls: false, symbolSize: rows.length <= 2 ? 10 : 6,
        itemStyle: { color: tokens.color.accent }, lineStyle: { width: 2.5, color: tokens.color.accent }
      }]
    };
  }, [timeline, metricView]);

  const submitFollowup = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      const guard = await newWriteGuard('教师建立历史教学跟进');
      const target: Record<string, unknown> = {
        kind: values.kind || 'SCORE_RATE',
        subjectCode: HISTORY_SUBJECT,
        metricCode: HISTORY_RAW_METRIC,
        ...(selectedRecord?.examId ? { baselineExamId: selectedRecord.examId } : {}),
        ...(values.targetValue !== undefined && values.targetValue !== null ? { targetValue: Number(values.targetValue) } : {})
      };
      if (values.kind === 'RANK') target.rankScope = values.rankScope || 'SCHOOL';
      const res = await callApi<any>(() => window.studyAPI.followups.create({
        data: {
          studentId, classId: scope.classId || null, examId: selectedRecord?.examId || null,
          metricRef: HISTORY_RAW_METRIC, reason: String(values.reason).trim(), target, source: 'MANUAL'
        },
        guard
      }));
      if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
      message.success('已创建教学跟进；下次导入历史考试后会提示复查，系统不会自动关闭');
      setFollowOpen(false); form.resetFields();
      await queryClient.invalidateQueries();
    } catch (err) {
      if ((err as { errorFields?: unknown }).errorFields) return;
      message.error(err instanceof Error ? err.message : String(err));
    } finally { setSaving(false); }
  };

  const withScope = (path: string, extra?: Record<string, string>) => {
    const sp = new URLSearchParams();
    if (scope.classId) sp.set('classId', scope.classId);
    if (selectedExamId) sp.set('examId', selectedExamId);
    for (const [k, v] of Object.entries(extra || {})) sp.set(k, v);
    return `${path}${sp.toString() ? `?${sp.toString()}` : ''}`;
  };

  if (timelineQ.isLoading) return <div data-testid="student-detail-page"><LoadingBlock /></div>;
  if (timelineQ.error || !timeline) {
    return (
      <div data-testid="student-detail-page">
        <ErrorNotice error={timelineQ.error} onRetry={() => void timelineQ.refetch()} />
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate(withScope('/students'))}>返回学生列表</Button>
      </div>
    );
  }

  const rec = selectedRecord;
  const studentScores: any[] = (qaQ.data?.studentScores || []) as any[];
  const qaItems: any[] = (qaQ.data?.items || []) as any[];
  const qMaxMap = new Map(qaItems.map((q) => [q.id, q]));
  const scoredRows = studentScores.filter((s) => s.status === 'VALID' && s.pointsU !== null).map((s) => {
    const q = qMaxMap.get(s.questionId);
    const maxU = s.maxU ?? q?.maxU ?? null;
    const rate = maxU ? (Number(s.pointsU) / Number(maxU)) * 100 : null;
    const lossU = maxU ? Number(maxU) - Number(s.pointsU) : null;
    return { ...s, displayNumber: s.displayNumber || q?.displayNumber || '—', maxU, rate, lossU, loss: lossU !== null ? lossU / 10000 : null, tags: q?.tags || [] };
  }).sort((a, b) => Number(b.lossU || 0) - Number(a.lossU || 0));
  const worthReview = scoredRows.filter((r) => r.rate !== null && r.rate < 60).slice(0, 5);
  const recordColumns: any[] = [
    {
      title: '考试', dataIndex: 'examName', width: 170,
      render: (v: string, r: HistoryTimelineRecord) => (
        <Space size={6}>
          {r.examId === selectedExamId ? <Pill tone="info">当前查看</Pill> : null}
          <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setSelectedExamId(r.examId)}>{v}</Button>
        </Space>
      )
    },
    { title: '日期', dataIndex: 'examDate', width: 104, render: (v: string) => examDateLabel(v) },
    {
      title: '成绩状态', dataIndex: 'valueStatus', width: 100,
      render: (v: string) => v === 'VALID' ? <Pill tone="ok">有效</Pill> : v === 'ABSENT' ? <Pill tone="neutral">缺考</Pill> : v === 'NOT_SCANNED' ? <Pill tone="warn">未扫描</Pill> : <Pill tone="neutral">不可用</Pill>
    },
    {
      title: '原始分 / 满分', key: 'score', width: 140,
      render: (_: unknown, r: HistoryTimelineRecord) => r.valueStatus === 'VALID'
        ? <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>{formatScore(r.points, 1)}{r.maxConfirmed ? ` / ${formatScore(r.maxPoints, 0)}` : <span style={{ marginLeft: 6 }}><Pill tone="warn">满分待确认</Pill></span>}</span>
        : <span style={{ color: tokens.color.textMuted }}>—</span>
    },
    { title: '得分率', key: 'rate', width: 92, render: (_: unknown, r: HistoryTimelineRecord) => (r.scoreRate !== null && r.scoreRate !== undefined ? `${formatScore(r.scoreRate, 1)}%` : '—') },
    {
      title: '排名', key: 'rank', width: 150,
      render: (_: unknown, r: HistoryTimelineRecord) => r.rank !== null && r.rank !== undefined
        ? <span>{r.rank} 名{r.rankPopulationN ? ` / N=${r.rankPopulationN}` : '（N 未知）'} <span style={{ fontSize: 12, color: tokens.color.textMuted }}>{r.rankScope}</span></span>
        : <span style={{ color: tokens.color.textMuted }}>无真实排名</span>
    },
    { title: '', key: 'op', width: 120, render: (_: unknown, r: HistoryTimelineRecord) => r.sourceRefId ? <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setSourceRefId(r.sourceRefId!)}>查看来源</Button> : null }
  ];
  const questionColumns: any[] = [
    { title: '题号', dataIndex: 'displayNumber', width: 80, render: (v: string) => <strong>{v}</strong> },
    { title: '题型', key: 'type', width: 130, render: (_: unknown, r: any) => { const t = (r.tags || []).find((x: any) => x.namespace === 'QUESTION_TYPE' && x.status === 'CONFIRMED' && x.role === 'PRIMARY'); return t ? t.label || t.code : <span style={{ color: tokens.color.textMuted }}>未确认</span>; } },
    { title: '得分 / 满分', key: 'score', width: 120, render: (_: unknown, r: any) => `${formatScore(Number(r.pointsU) / 10000, 1)}${r.maxU ? ` / ${formatScore(Number(r.maxU) / 10000, 1)}` : ''}` },
    { title: '得分率', key: 'rate', width: 100, render: (_: unknown, r: any) => (r.rate !== null ? `${formatScore(r.rate, 1)}%` : '—') },
    { title: '失分', key: 'loss', width: 80, render: (_: unknown, r: any) => (r.loss !== null && r.loss !== undefined ? formatScore(r.loss, 1) : '—') },
    { title: '核对', key: 'q', width: 90, render: (_: unknown, r: any) => r.quality === 'VERIFIED' ? <Pill tone="ok">已核对</Pill> : <Pill tone="warn">未核对</Pill> }
  ];

  return (
    <div data-testid="student-detail-page">
      <V2PageHeader
        testId="student-header"
        breadcrumb={<Button type="link" size="small" style={{ padding: 0 }} icon={<ArrowLeftOutlined />} onClick={() => navigate(withScope('/students'))}>学生</Button>}
        title={<span>{timeline.displayName} <span style={{ fontSize: 14, fontWeight: 400, color: tokens.color.textSecondary }}>{timeline.currentClassName || scope.className}</span></span>}
        description="以历史成绩与诊断为先：趋势 → 最近问题 → 跟进；完整学号/编号收在“档案与编号”中。"
        actions={
          <>
            <Button type="primary" onClick={() => { setFollowOpen(true); }} data-testid="student-add-followup">添加跟进</Button>
            <Button onClick={() => window.dispatchEvent(new Event('studytrack:open-ai'))} data-testid="student-ask-ai">问 AI</Button>
            <Button onClick={() => setReportOpen(true)}>报告</Button>
            <Button onClick={() => setProfileOpen(true)}>档案与编号</Button>
          </>
        }
      />
      {timeline.warnings?.length ? <Alert type="info" showIcon message={timeline.warnings.join('；')} style={{ marginBottom: 12 }} /> : null}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.2fr) minmax(0, 1fr)', gap: 12, marginBottom: 12 }}>
        <SectionCard title="历史成绩趋势" extra={<Segmented size="small" value={metricView} onChange={(v) => setMetricView(v as 'points' | 'rate')} options={[{ label: '原始分', value: 'points' }, { label: '得分率', value: 'rate' }]} />}>
          {timeline.records.length === 0 ? (
            <EmptyState testId="student-no-history" title="还没有历史成绩" description="该学生暂无有效历史考试记录。可在历史考试导入后回来查看，或先检查班级范围。" />
          ) : (
            <>
              <ReactECharts option={chartOption} style={{ height: 220, width: '100%' }} notMerge />
              <div style={{ fontSize: 12, color: tokens.color.textMuted }}>缺考/未扫描点断开不补 0；满分未知时不计算得分率；{timeline.records.length === 1 ? '仅一次历史考试，不虚构趋势。' : ''}</div>
            </>
          )}
        </SectionCard>
        <SectionCard title={rec ? `本次查看：${rec.examName}` : '最近历史成绩'} extra={rec ? <Button size="small" type="link" onClick={() => navigate(withScope(`/exams/${encodeURIComponent(rec.examId)}`, { tab: 'overview' }))}>进入这场考试</Button> : null}>
          {rec ? (
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              <div style={{ display: 'flex', gap: 18, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontSize: 12, color: tokens.color.textMuted }}>历史原始分</div>
                  <div style={{ fontSize: 30, fontWeight: 700, color: tokens.color.primary, fontVariantNumeric: 'tabular-nums' }}>
                    {rec.valueStatus === 'VALID' ? formatScore(rec.points, 1) : (rec.valueStatus === 'ABSENT' ? '缺考' : '—')}
                    {rec.maxConfirmed ? <span style={{ fontSize: 14, color: tokens.color.textMuted }}> / {formatScore(rec.maxPoints, 0)}</span> : null}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 12, color: tokens.color.textMuted }}>得分率</div>
                  <div style={{ fontSize: 20, fontWeight: 600 }}>{rec.scoreRate !== null && rec.scoreRate !== undefined ? `${formatScore(rec.scoreRate, 1)}%` : '满分待确认'}</div>
                </div>
                <div>
                  <div style={{ fontSize: 12, color: tokens.color.textMuted }}>较上次可比</div>
                  <div style={{ fontSize: 16 }}>
                    {timeline.previousComparable && rec.examId === timeline.latest?.examId ? (
                      timeline.deltaRate !== null ? <DirectionBadge delta={timeline.deltaRate} unit="pp" /> : (timeline.deltaPoints !== null ? <DirectionBadge delta={timeline.deltaPoints} unit="point" /> : <span style={{ color: tokens.color.textMuted }}>不可比</span>)
                    ) : <span style={{ color: tokens.color.textMuted }}>—</span>}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 12, color: tokens.color.textSecondary }}>
                {rec.rank !== null && rec.rank !== undefined ? `排名：${rec.rank} 名${rec.rankPopulationN ? ` / N=${rec.rankPopulationN}` : '（N 未知，不算百分位）'}（${rec.rankScope || '范围未定'}）；` : '暂无真实排名；'}
                {rec.quality === 'UNVERIFIED' ? '成绩未核对；' : ''}
                {rec.examId !== timeline.latest?.examId ? '正在查看较早考试；' : ''}
                {timeline.comparisonReason ? timeline.comparisonReason : (timeline.previousComparable ? `对比基线：${timeline.previousComparable.examName}` : '')}
              </div>
              {rec.sourceRefId ? <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setSourceRefId(rec.sourceRefId!)}>查看原始来源单元格</Button> : null}
            </Space>
          ) : <div style={{ color: tokens.color.textMuted }}>暂无记录</div>}
        </SectionCard>
      </div>

      <SectionCard title="历史考试记录" bodyStyle={{ padding: 0 }} style={{ marginBottom: 12 }}>
        <Table rowKey="examId" size="small" dataSource={records} columns={recordColumns} pagination={false} scroll={{ x: 'max-content' }} />
      </SectionCard>

      <SectionCard
        title={`题目表现${rec ? `（${rec.examName}）` : ''}`}
        extra={rec ? <Button size="small" type="link" onClick={() => navigate(withScope(`/exams/${encodeURIComponent(rec.examId)}`, { tab: 'questions' }))}>去考试题目分析</Button> : null}
        style={{ marginBottom: 12 }}
      >
        {qaQ.isLoading ? <LoadingBlock /> : scoredRows.length === 0 ? (
          <EmptyState
            testId="student-no-questions"
            title="该场暂无逐题数据"
            description="有逐题后可按题目查看个人得分、失分与题型，定位值得复核的题目。"
            primaryText="去补充逐题数据"
            primaryAction={() => navigate(withScope('/exams/import', rec ? { examId: rec.examId, kind: 'questions' } : {}))}
          />
        ) : (
          <>
            {worthReview.length ? (
              <Alert
                type="warning" showIcon style={{ marginBottom: 10 }}
                message="值得复核的题目（个人得分率 < 60%）"
                description={worthReview.map((r) => `${r.displayNumber}（得分率 ${formatScore(r.rate, 1)}%，失分 ${formatScore(r.loss, 1)}）`).join('；') + '。仅作复核线索，不判断能力或态度。'}
              />
            ) : null}
            <Table rowKey="questionId" size="small" dataSource={scoredRows} columns={questionColumns} pagination={{ pageSize: 20, hideOnSinglePage: true }} scroll={{ x: 'max-content' }} />
          </>
        )}
      </SectionCard>

      <SectionCard
        title="教学跟进记录"
        extra={
          <Space>
            <Button
              size="small" loading={diagStarting} data-testid="student-generate-followup-draft"
              onClick={async () => {
                setDiagStarting(true);
                try {
                  const t = await callApi<any>(() => window.studyAPI.ai.startFollowupReviewTask({
                    studentId, classId: scope.classId || null, examId: selectedRecord?.examId || timeline.latest?.examId || null, dataRevision: timeline.dataRevision
                  }));
                  setDiagTaskId(t.id); setDiagOpen(true);
                } catch (err) { message.error(friendlyError(err)); }
                finally { setDiagStarting(false); }
              }}
            >生成复查草稿</Button>
            <Button size="small" type="link" onClick={() => navigate(withScope('/followups'))}>全部跟进</Button>
          </Space>
        }
      >
        {timeline.followups.length === 0 ? (
          <div style={{ color: tokens.color.textMuted, fontSize: 13 }}>还没有为这位学生建立教学跟进。可从“添加跟进”记录依据、计划行动和复查目标；下一次历史考试导入后会提示复查。</div>
        ) : (
          <Table
            rowKey="id" size="small" pagination={false}
            dataSource={timeline.followups}
            columns={[
              { title: '状态', dataIndex: 'state', width: 110, render: (v: string) => <Pill tone={v === 'OPEN' ? 'warn' : v === 'REVIEW' ? 'info' : v === 'RESOLVED' ? 'ok' : 'neutral'}>{v === 'OPEN' ? '待处理' : v === 'REVIEW' ? '待复查' : v === 'RESOLVED' ? '已完成' : '已归档'}</Pill> },
              { title: '依据/计划', dataIndex: 'reason' },
              { title: '指标', dataIndex: 'metricRef', width: 180, render: (v: string) => <span style={{ fontSize: 12 }}>{v}</span> }
            ]}
          />
        )}
      </SectionCard>

      <Modal title="添加历史教学跟进" open={followOpen} onCancel={() => setFollowOpen(false)} onOk={() => void submitFollowup()} confirmLoading={saving} okText="确认创建跟进" cancelText="取消" destroyOnHidden>
        <Form form={form} layout="vertical" initialValues={{ kind: 'SCORE_RATE', rankScope: 'SCHOOL' }}>
          <Form.Item name="reason" label="依据与计划行动" rules={[{ required: true, message: '请填写依据与计划行动（至少 2 个字）' }, { min: 2 }]}>
            <Input.TextArea rows={3} placeholder="例如：本次历史材料题失分较多，计划课堂讲评后安排一次史料分析练习；下次月考复查得分率。" data-testid="followup-reason" />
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
              <InputNumber style={{ width: 150 }} placeholder={targetKind === 'RANK' ? '目标名次' : targetKind === 'POINTS' ? '目标分数' : '目标得分率%'} />
            </Form.Item>
            {targetKind === 'RANK' ? (
              <Form.Item name="rankScope" label="排名范围">
                <Select style={{ width: 130 }} options={[
                  { value: 'CLASS', label: '班级' }, { value: 'SCHOOL', label: '学校' }, { value: 'DISTRICT', label: '区县' }, { value: 'CITY', label: '市' }, { value: 'PROVINCE', label: '省' }
                ]} />
              </Form.Item>
            ) : null}
          </Space>
          <div style={{ fontSize: 12, color: tokens.color.textMuted }}>创建需教师确认；系统不会自动关闭跟进，也不允许 AI 改写成绩。</div>
        </Form>
      </Modal>

      <Drawer title="档案与编号（高级）" width={460} open={profileOpen} onClose={() => setProfileOpen(false)}>
        {studentQ.data ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions column={1} size="small" bordered items={[
              { key: 'name', label: '姓名', children: studentQ.data.displayName },
              { key: 'status', label: '档案状态', children: studentQ.data.status },
              { key: 'class', label: '当前班级', children: timeline.currentClassName || '—' }
            ]} />
            <div>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>编号（本机展示，不进入 AI/日志）</div>
              {(studentQ.data.identifiers || []).length === 0 ? <div style={{ color: tokens.color.textMuted, fontSize: 13 }}>暂无编号。</div> : (
                <Table
                  rowKey="id" size="small" pagination={false}
                  dataSource={studentQ.data.identifiers}
                  columns={[
                    { title: '类型', dataIndex: 'kind', width: 110 },
                    { title: '值', dataIndex: 'valueText' },
                    { title: '核对', dataIndex: 'verified', width: 70, render: (v: boolean) => v ? <Pill tone="ok">已验证</Pill> : <Pill tone="warn">未验证</Pill> }
                  ]}
                />
              )}
            </div>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>历史班级归属</div>
              <Table
                rowKey="id" size="small" pagination={false}
                dataSource={studentQ.data.memberships || []}
                columns={[
                  { title: '班级', dataIndex: 'className', render: (v: string, r: any) => v || r.classId },
                  { title: '起', dataIndex: 'fromDate', width: 100 },
                  { title: '止', dataIndex: 'toDate', width: 100, render: (v: string) => v || '至今' }
                ]}
              />
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>换考号、转班不会破坏历史记录（稳定 studentId 关联）；身份冲突修复请在设置高级工具中处理。</Typography.Text>
          </Space>
        ) : <LoadingBlock />}
      </Drawer>

      <ReportPreviewModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        title={`${timeline.displayName} · 个人历史成长报告预览`}
        suggestedName={`${timeline.displayName}_个人历史成长报告.xlsx`}
        request={{
          reportType: 'STUDENT',
          studentIds: [studentId],
          scope: {
            examIds: timeline.records.map((r) => r.examId),
            subjectCodes: [HISTORY_SUBJECT],
            metricCodes: [HISTORY_RAW_METRIC],
            ...(scope.classId ? { classIds: [scope.classId] } : {}),
            populationMode: 'EXAM_PARTICIPANTS'
          }
        }}
      />
      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
      <DiagnosticTaskDrawer
        taskId={diagTaskId} open={diagOpen} allowCreateFollowup
        onClose={() => setDiagOpen(false)}
        onChanged={async (t) => { if (t.followupId) { message.success(`已生成正式教学跟进：${t.followupId}`); await queryClient.invalidateQueries(); } }}
      />
    </div>
  );
}
