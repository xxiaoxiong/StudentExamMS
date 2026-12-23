import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Col, Input, Modal, Row, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import ReactECharts from 'echarts-for-react';
import { callApi, newWriteGuard } from '../../api';
import { MetricCard, PageHeader, QueryState, RevisionNote, SourceDrawer, StatusTag, StatRow } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { formatNum, friendlyError, statusLabel } from '../../utils/format';

function isStaleRevision(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE_REVISION');
}

function listItems(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  return [];
}

function signalTargetKind(metricKey: string, metricFamily?: string): 'RANK' | 'POINTS' | 'SCORE_RATE' | 'ITEM_RATE' {
  if (metricFamily === 'ITEM_RATE' || metricKey === 'ITEM_RATE' || metricKey.startsWith('ITEM_RATE:')) return 'ITEM_RATE';
  if (metricKey === 'RANK') return 'RANK';
  if (metricKey === 'POINTS') return 'POINTS';
  return 'SCORE_RATE';
}

function formatMeasuredValue(mv: any): string {
  if (!mv) return '—';
  if (mv.value === null || mv.value === undefined || mv.state !== 'VALID') {
    return `${mv.metric || '指标'}：${statusLabel(mv.state)}（无数值）`;
  }
  const unit = mv.unit === 'percent' ? '%' : mv.unit === 'point' ? '分' : mv.unit === 'rank' ? '名' : mv.unit === 'pp' ? 'pp' : '';
  return `${mv.metric || '指标'}：${formatNum(mv.value, mv.precision ?? 1)}${unit}`;
}

export function DashboardPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const globalClassId = useContextStore((s) => s.globalClassId);
  const globalExamId = useContextStore((s) => s.globalExamId);
  const setGlobalClassId = useContextStore((s) => s.setGlobalClassId);
  const setGlobalExamId = useContextStore((s) => s.setGlobalExamId);

  const [classId, setClassId] = useState<string>(() => searchParams.get('classId') || globalClassId || '');
  const [examId, setExamId] = useState<string>(() => searchParams.get('examId') || globalExamId || '');

  const [signalTarget, setSignalTarget] = useState<any | null>(null);
  const [signalMetricRef, setSignalMetricRef] = useState('');
  const [signalTargetValue, setSignalTargetValue] = useState('');
  const [signalReason, setSignalReason] = useState('');
  const [signalSaving, setSignalSaving] = useState(false);
  const [attPage, setAttPage] = useState(1);
  const [showExcluded, setShowExcluded] = useState(false);
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);
  const [overrideTarget, setOverrideTarget] = useState<{ studentId: string; studentName?: string; ruleId: string; ruleName?: string; mode: 'EXCLUDE' | 'INCLUDE' | 'RESET'; pickStudent?: boolean } | null>(null);
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideSaving, setOverrideSaving] = useState(false);

  const syncUrl = (nextClassId: string, nextExamId: string) => {
    const sp = new URLSearchParams(searchParams);
    if (nextClassId) sp.set('classId', nextClassId); else sp.delete('classId');
    if (nextExamId) sp.set('examId', nextExamId); else sp.delete('examId');
    setSearchParams(sp, { replace: true });
  };

  useRegisterPageContext({
    pageId: 'dashboard',
    classId: classId || undefined,
    examId: examId || undefined,
    filters: { scope: 'EXAM_PARTICIPANTS' }
  });

  const classesQ = useQuery({
    queryKey: ['classes', 'dashboard-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200 }))
  });
  const examsQ = useQuery({
    queryKey: ['exams', 'dashboard-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200, sort: 'exam_date_asc' }))
  });

  const dashQ = useQuery({
    queryKey: ['analysis', 'dashboard', classId, examId],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.dashboard({
      scope: {
        examIds: examId ? [examId] : [],
        classIds: classId ? [classId] : [],
        populationMode: 'EXAM_PARTICIPANTS'
      },
      classId: classId || undefined,
      examId: examId || undefined
    }))
  });

  const classes = listItems(classesQ.data);
  const exams = listItems(examsQ.data).slice().sort((a, b) => String(a.examDate || '').localeCompare(String(b.examDate || '')));

  const attentionExamIds = useMemo(() => {
    const latestId = examId || '';
    const latestDate = latestId ? String(exams.find((e: any) => e.id === latestId)?.examDate || '') : '';
    const pool = latestDate ? exams.filter((e: any) => String(e.examDate || '') <= latestDate) : exams;
    const ids = pool.slice(-5).map((e: any) => String(e.id));
    return ids.length ? ids : (latestId ? [latestId] : []);
  }, [exams, examId]);

  const attentionQ = useQuery({
    queryKey: ['analysis', 'attention', 'dashboard', classId, examId, attentionExamIds.join(','), attPage, showExcluded],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.attention({
      scope: {
        examIds: attentionExamIds,
        classIds: classId ? [classId] : [],
        populationMode: 'EXAM_PARTICIPANTS'
      },
      page: attPage,
      pageSize: 20,
      includeExcluded: showExcluded
    }))
  });

  const rulesQ = useQuery({
    queryKey: ['analysis', 'attentionRules', 'dashboard'],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.getAttentionRules({}))
  });

  const pickStudentsQ = useQuery({
    queryKey: ['students', 'dashboard-override-pick', classId],
    enabled: Boolean(overrideTarget?.pickStudent),
    queryFn: () => callApi<any>(() => window.studyAPI.students.list({ filter: { status: 'ACTIVE', ...(classId ? { classId } : {}) }, page: 1, pageSize: 200 }))
  });

  const dash = dashQ.data;
  const className = classes.find((c: any) => c.id === classId)?.name || '全部班级';
  const latestExamId = examId || dash?.latestExamId || '';
  const examName = exams.find((e: any) => e.id === latestExamId)?.name || dash?.latestExamName || (latestExamId ? '所选考试' : '最新有效考试');

  const cardByKey = useMemo(() => {
    const m = new Map<string, any>();
    for (const c of dash?.cards || []) m.set(c.key, c);
    return m;
  }, [dash]);

  const trend = useMemo(() => {
    const rows: any[] = Array.isArray(dash?.trend) ? dash.trend : [];
    return rows.slice().sort((a, b) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
  }, [dash]);

  const trendOption = useMemo(() => ({
    tooltip: { trigger: 'axis' },
    legend: { data: ['平均得分率(%)', '均分(分)'], top: 0 },
    grid: { left: 50, right: 54, top: 40, bottom: 48 },
    xAxis: {
      type: 'category',
      data: trend.map((t) => `${t.examName}（${t.examDate}）`),
      axisLabel: { rotate: trend.length > 4 ? 20 : 0, fontSize: 11 }
    },
    yAxis: [
      { type: 'value', name: '得分率(%)', min: 0, max: 100, position: 'left' },
      { type: 'value', name: '均分(分)', position: 'right', splitLine: { show: false } }
    ],
    series: [
      {
        name: '平均得分率(%)', type: 'line', yAxisIndex: 0, connectNulls: false, smooth: false,
        data: trend.map((t) => (t.meanRate === null || t.meanRate === undefined ? null : Number(t.meanRate))),
        itemStyle: { color: '#1565a6' }
      },
      {
        name: '均分(分)', type: 'line', yAxisIndex: 1, connectNulls: false, smooth: false,
        data: trend.map((t) => (t.meanPoints === null || t.meanPoints === undefined ? null : Number(t.meanPoints))),
        itemStyle: { color: '#7c3aed' }
      }
    ]
  }), [trend]);

  const signals = attentionQ.data?.items || [];
  const activeTotal = attentionQ.data?.activeTotal ?? (attentionQ.isLoading ? (dash?.attention?.total ?? 0) : 0);
  const distinctCount = attentionQ.data?.distinctStudentCount ?? 0;
  const excludedTotal = attentionQ.data?.excludedTotal ?? 0;
  const signalTotal = attentionQ.data?.total ?? signals.length;
  const coverage = dash?.coverage || { overallPercent: null, complete: 0, partial: 0, missing: 0 };

  useEffect(() => {
    if (searchParams.get('focus') !== 'attention') return;
    const t = setTimeout(() => {
      document.getElementById('dashboard-attention-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
    return () => clearTimeout(t);
  }, [searchParams]);

  const focusAttentionList = () => {
    const sp = new URLSearchParams(searchParams);
    sp.set('focus', 'attention');
    setSearchParams(sp, { replace: true });
    document.getElementById('dashboard-attention-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const openOverrideModal = (target: NonNullable<typeof overrideTarget>) => {
    setOverrideTarget(target);
    setOverrideReason(
      target.mode === 'EXCLUDE' ? '教师核实后手工排除该信号' :
      target.mode === 'RESET' ? '教师确认恢复自动规则判定' : ''
    );
  };

  const submitOverride = async () => {
    if (!overrideTarget) return;
    if (!overrideTarget.studentId) { message.warning('请选择要纳入的学生'); return; }
    if (!overrideTarget.ruleId) { message.warning('请选择对应规则'); return; }
    if (overrideReason.trim().length < 2) { message.warning('请填写至少 2 个字的人工调整原因（写入审计）'); return; }
    setOverrideSaving(true);
    try {
      const res = await callApi<any>(async () => window.studyAPI.analysis.setAttentionOverride({
        studentId: overrideTarget.studentId,
        ruleId: overrideTarget.ruleId,
        mode: overrideTarget.mode,
        reason: overrideReason.trim(),
        guard: await newWriteGuard(overrideReason.trim().slice(0, 300))
      }));
      if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
      message.success(overrideTarget.mode === 'EXCLUDE' ? '已手工排除该信号（不删除任何成绩或证据）' : overrideTarget.mode === 'INCLUDE' ? '已手工纳入该学生信号（与自动信号标注区分）' : '已恢复自动规则判定');
      setOverrideTarget(null);
      await queryClient.invalidateQueries();
    } catch (err) {
      if (isStaleRevision(err)) {
        message.warning('数据已被其他操作更新，已刷新，请重试');
        await queryClient.invalidateQueries();
      } else {
        message.error(friendlyError(err));
      }
    } finally {
      setOverrideSaving(false);
    }
  };

  const openSignalModal = (signal: any) => {
    setSignalTarget(signal);
    setSignalMetricRef(signal.metricFamily === 'ITEM_RATE' ? 'ITEM_RATE' : (signal.metricKey || 'SCORE_RATE'));
    setSignalTargetValue('');
    setSignalReason(`${signal.ruleName || '关注信号'}：${signal.explanation || '自动规则提示，需教师复核'}`.slice(0, 900));
  };

  const submitSignalFollowup = async () => {
    if (!signalTarget) return;
    if (!signalMetricRef.trim()) {
      message.warning('请填写目标指标 metricRef');
      return;
    }
    if (signalReason.trim().length < 2) {
      message.warning('请填写关注原因与备注（至少 2 个字）');
      return;
    }
    const targetValueNum = signalTargetValue.trim() === '' ? null : Number(signalTargetValue);
    if (targetValueNum !== null && !Number.isFinite(targetValueNum)) {
      message.warning('目标值必须是有效数字');
      return;
    }
    setSignalSaving(true);
    try {
      const kind = signalTargetKind(signalTarget.metricKey, signalTarget.metricFamily);
      const target: Record<string, unknown> = { kind };
      if (targetValueNum !== null) target.targetValue = targetValueNum;
      const subMatch = signalMetricRef.trim().match(/^subject:([^:]+):/);
      if (subMatch) {
        target.subjectCode = subMatch[1];
        target.metricCode = signalMetricRef.trim();
      }
      const tagId = kind === 'ITEM_RATE' ? (signalTarget.tagId || undefined) : undefined;
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.followups.create({
        data: {
          studentId: signalTarget.studentId,
          classId: classId || undefined,
          examId: signalTarget.examIds?.slice(-1)[0] || latestExamId || undefined,
          metricRef: signalMetricRef.trim(),
          ...(tagId ? { tagId } : {}),
          reason: signalReason.trim(),
          target,
          source: 'ATTENTION_SIGNAL'
        },
        guard
      }));
      if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
      message.success('已创建正式跟进，自动信号与教师跟进分开管理');
      setSignalTarget(null);
      await queryClient.invalidateQueries();
    } catch (err) {
      if (isStaleRevision(err)) {
        message.warning('数据已被其他操作更新，已刷新，请重试');
        await queryClient.invalidateQueries();
      } else {
        message.error(friendlyError(err));
      }
    } finally {
      setSignalSaving(false);
    }
  };

  const improveVal = cardByKey.get('improveCount')?.value;
  const declineVal = cardByKey.get('declineCount')?.value;
  const meanRateVal = cardByKey.get('meanScoreRate')?.value;
  const meanScoreVal = cardByKey.get('meanScore')?.value;

  const signalColumns: any[] = [
    {
      title: '学生', dataIndex: 'studentName', width: 110,
      render: (_: unknown, r: any) => (
        <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/students/${r.studentId}`)}>
          {r.studentName || r.studentId}
        </Button>
      )
    },
    {
      title: '触发规则', dataIndex: 'ruleName', width: 180,
      render: (_: unknown, r: any) => <Space size={4} wrap><span>{r.ruleName || r.ruleId}</span><Tag>{r.metricKey}</Tag></Space>
    },
    {
      title: '触发规则解释', dataIndex: 'explanation',
      render: (v: string, r: any) => (
        <Space size={4} direction="vertical" style={{ fontSize: 12 }}>
          <span>{v || '—'}</span>
          {r.overrideMode ? (
            <Tag color={r.overrideMode === 'EXCLUDE' ? 'orange' : 'blue'} data-testid={`signal-override-tag-${r.studentId}-${r.ruleId}`}>
              {r.overrideMode === 'EXCLUDE' ? '手工排除' : '手工纳入'}：{r.overrideReason || ''}
            </Tag>
          ) : null}
        </Space>
      )
    },
    {
      title: '数值摘要（measuredValues）', dataIndex: 'measuredValues', width: 260,
      render: (vals: any[]) => (
        <Space size={4} wrap>
          {(vals || []).slice(0, 4).map((mv, i) => <Tag key={i} color={mv.state === 'VALID' ? 'blue' : 'default'}>{formatMeasuredValue(mv)}</Tag>)}
          {!vals?.length ? '—' : null}
        </Space>
      )
    },
    {
      title: '数据版本', dataIndex: 'dataRevision', width: 110,
      render: (v: number) => <Tag color="geekblue">R{v}</Tag>
    },
    {
      title: '操作', key: 'action', width: 300, fixed: 'right',
      render: (_: unknown, r: any) => (
        <Space size={4} wrap>
          <Button
            size="small" type="link" style={{ padding: 0 }}
            disabled={!r.sourceRefIds?.length}
            data-testid={`signal-source-${r.studentId}-${r.ruleId}`}
            onClick={() => setSourceRefId(r.sourceRefIds[0])}
          >来源</Button>
          {r.overrideMode !== 'EXCLUDE' ? (
            <Button size="small" type="link" style={{ padding: 0 }} data-testid={`to-followup-${r.studentId}`} onClick={() => openSignalModal(r)}>转为正式关注</Button>
          ) : null}
          {r.overrideMode !== 'EXCLUDE' ? (
            <Button size="small" type="link" danger style={{ padding: 0 }} data-testid={`signal-exclude-${r.studentId}-${r.ruleId}`} onClick={() => openOverrideModal({ studentId: r.studentId, studentName: r.studentName, ruleId: r.ruleId, ruleName: r.ruleName, mode: 'EXCLUDE' })}>排除</Button>
          ) : null}
          {r.overrideMode ? (
            <Button size="small" type="link" style={{ padding: 0 }} data-testid={`signal-reset-${r.studentId}-${r.ruleId}`} onClick={() => openOverrideModal({ studentId: r.studentId, studentName: r.studentName, ruleId: r.ruleId, ruleName: r.ruleName, mode: 'RESET' })}>恢复自动</Button>
          ) : null}
        </Space>
      )
    }
  ];

  return (
    <div data-testid="dashboard-page">
      <PageHeader
        title="班主任工作台"
        subtitle="面向当前班级与当前考试的真实学情总览；所有数值均来自本地库，缺失值不补 0，自动信号与教师正式跟进分开管理。"
        extra={
          <>
            <Button type="primary" data-testid="dashboard-import-btn" onClick={() => navigate('/data')}>导入数据</Button>
            <Button onClick={() => navigate('/exams')}>新建考试</Button>
          </>
        }
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <Space size={16} wrap>
          <Space size={6}>
            <span style={{ fontSize: 13, color: '#475569' }}>班级</span>
            <Select
              aria-label="工作台班级选择"
              showSearch
              optionFilterProp="label"
              value={classId || undefined}
              allowClear
              placeholder="全部班级"
              style={{ width: 200 }}
              options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
              onChange={(v) => {
                setClassId(v || '');
                setGlobalClassId(v || null);
                syncUrl(v || '', examId);
              }}
            />
          </Space>
          <Space size={6}>
            <span style={{ fontSize: 13, color: '#475569' }}>当前考试</span>
            <Select
              aria-label="工作台当前考试选择"
              showSearch
              optionFilterProp="label"
              value={examId || undefined}
              allowClear
              placeholder="最新有效考试"
              style={{ width: 260 }}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              onChange={(v) => {
                setExamId(v || '');
                setGlobalExamId(v || null);
                syncUrl(classId, v || '');
              }}
            />
          </Space>
          <RevisionNote revision={dash?.dataRevision} />
        </Space>
      </Card>

      {dashQ.error ? (
        <Alert
          type="error" showIcon message="工作台数据读取失败" description={friendlyError(dashQ.error)}
          action={<Button size="small" onClick={() => void dashQ.refetch()}>重试</Button>} style={{ marginBottom: 12 }}
        />
      ) : null}

      {dash && !dash.hasData && !dashQ.isLoading ? (
        <Card size="small" style={{ marginBottom: 12, background: '#f8fbff', borderColor: '#bfdbfe' }} data-testid="dashboard-empty-guide">
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <Typography.Text strong>尚未有可用于工作台的有效成绩数据</Typography.Text>
            <Typography.Text type="secondary">
              下一步：1）先建班并导入学生花名册（同名学生不会自动合并）；2）新建考试或导入成绩单；3）至少两次考试后才能计算进退步对比。
            </Typography.Text>
            <Space wrap>
              <Button type="primary" onClick={() => navigate('/data')}>去导入花名册/成绩</Button>
              <Button onClick={() => navigate('/exams')}>新建考试</Button>
              <Button onClick={() => navigate('/students')}>学生建档</Button>
            </Space>
          </Space>
        </Card>
      ) : null}

      <QueryState loading={dashQ.isLoading && !dash} error={null} empty={false}>
        <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
          <Col flex="1 1 180px">
            <MetricCard
              testId="card-valid-count"
              title="有效 / 参评人数"
              value={cardByKey.get('validCount')?.value !== null && cardByKey.get('validCount')?.value !== undefined ? `${cardByKey.get('validCount').value} 人` : '—'}
              hint={cardByKey.get('validCount')?.hint || `对象：${className} · ${examName}；分母口径见考试详情覆盖表`}
              onClick={() => navigate(cardByKey.get('validCount')?.drillDown || `/class?examId=${encodeURIComponent(latestExamId)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}`)}
            />
          </Col>
          <Col flex="1 1 180px">
            <MetricCard
              testId="card-mean-rate"
              title="平均得分率"
              value={meanRateVal !== null && meanRateVal !== undefined ? `${formatNum(Number(meanRateVal), 1)}%` : '—'}
              hint={meanScoreVal !== null && meanScoreVal !== undefined
                ? `均分 ${formatNum(Number(meanScoreVal), 2)} 分；${cardByKey.get('meanScoreRate')?.hint || `${className} · ${examName}`}`
                : (cardByKey.get('meanScoreRate')?.hint || `对象：${className} · ${examName}；按同口径得分率统计`)}
              onClick={() => navigate(cardByKey.get('meanScoreRate')?.drillDown || `/class?examId=${encodeURIComponent(latestExamId)}`)}
            />
          </Col>
          <Col flex="1 1 180px">
            <MetricCard
              title="数据覆盖率"
              value={coverage.overallPercent !== null && coverage.overallPercent !== undefined ? `${Number(coverage.overallPercent).toFixed(1)}%` : '—'}
              hint={`对象：${className} · ${examName}；分数/排名完整 ${coverage.complete} 项、部分 ${coverage.partial} 项、缺失 ${coverage.missing} 项`}
              status={coverage.overallPercent !== null && Number(coverage.overallPercent) < 100 ? 'WARN' : undefined}
              onClick={() => navigate(cardByKey.get('coveragePercent')?.drillDown || `/data${latestExamId ? `?examId=${encodeURIComponent(latestExamId)}` : ''}`)}
            />
          </Col>
          <Col flex="1 1 180px">
            <MetricCard
              testId="card-improve"
              title="进步人数"
              value={improveVal !== null && improveVal !== undefined ? `${improveVal} 人` : '—'}
              hint={cardByKey.get('improveCount')?.hint || `对象：${className}；需至少两次同口径可比考试`}
              onClick={() => navigate(cardByKey.get('improveCount')?.drillDown || `/compare?directionFilter=IMPROVE`)}
            />
          </Col>
          <Col flex="1 1 180px">
            <MetricCard
              testId="card-decline"
              title="退步人数"
              value={declineVal !== null && declineVal !== undefined ? `${declineVal} 人` : '—'}
              hint={cardByKey.get('declineCount')?.hint || `对象：${className}；需至少两次同口径可比考试`}
              onClick={() => navigate(cardByKey.get('declineCount')?.drillDown || `/compare?directionFilter=DECLINE`)}
            />
          </Col>
          <Col flex="1 1 200px">
            <MetricCard
              testId="card-attention"
              title="关注信号（条 / 人）"
              value={`${activeTotal} 条 / ${distinctCount} 人`}
              hint={`对象：${className}；与下方信号列表同范围、同规则、同版本，点击定位列表`}
              status={activeTotal > 0 ? 'WARN' : undefined}
              onClick={focusAttentionList}
            />
          </Col>
        </Row>
      </QueryState>

      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col xs={24} lg={15}>
          <Card size="small" title="多考均分 / 得分率趋势（缺失考试断线，不补 0）" extra={<span style={{ fontSize: 12, color: '#64748b' }}>{className}</span>}>
            <QueryState
              loading={dashQ.isLoading}
              error={null}
              empty={!dashQ.isLoading && !dashQ.error && (trend.length === 0 || !dash?.hasData)}
              emptyText="暂无趋势数据。请先在数据中心导入花名册与至少两次考试成绩；单次或无有效分考试不会虚构趋势连线。"
              onRetry={() => void dashQ.refetch()}
            >
              {trend.length > 0 ? <ReactECharts option={trendOption} style={{ height: 260, width: '100%' }} notMerge /> : null}
            </QueryState>
          </Card>
        </Col>
        <Col xs={24} lg={9}>
          <Card size="small" title="覆盖摘要与快速入口" extra={latestExamId ? <Button size="small" type="link" onClick={() => navigate(`/exams/${latestExamId}`)}>考试详情</Button> : null}>
            <StatRow items={[
              { title: '完整覆盖项', value: coverage.complete ?? 0 },
              { title: '部分覆盖项', value: coverage.partial ?? 0 },
              { title: '缺失覆盖项', value: coverage.missing ?? 0 }
            ]} />
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
              覆盖率 {coverage.overallPercent !== null && coverage.overallPercent !== undefined ? `${Number(coverage.overallPercent).toFixed(1)}%` : '—'}。缺失科目、缺考人数与未核对项请在考试详情“数据覆盖表”逐项核对；不在名单不等于 0 分。
            </Typography.Paragraph>
            <Space wrap>
              <Button size="small" onClick={() => navigate(latestExamId ? `/exams/${latestExamId}` : '/exams')}>去考试详情看缺失科目</Button>
              <Button size="small" onClick={() => navigate('/compare')}>进退步矩阵</Button>
              <Button size="small" onClick={() => navigate('/class')}>班级学情</Button>
            </Space>
          </Card>
        </Col>
      </Row>

      <Card
        id="dashboard-attention-section"
        data-testid="dashboard-attention-section"
        size="small"
        title={`关注信号列表（有效 ${activeTotal} 条 / ${distinctCount} 人${excludedTotal ? `；已手工排除 ${excludedTotal} 条` : ''}）`}
        extra={
          <Space wrap size={8}>
            <span style={{ fontSize: 12 }}>显示已排除项 <Switch size="small" checked={showExcluded} onChange={(c) => { setShowExcluded(c); setAttPage(1); }} aria-label="显示已排除信号" /></span>
            <Button size="small" data-testid="attention-manual-include-btn" onClick={() => openOverrideModal({ studentId: '', ruleId: '', mode: 'INCLUDE', pickStudent: true })}>手工纳入学生</Button>
            {attentionQ.error ? <Button size="small" onClick={() => void attentionQ.refetch()}>重试信号</Button> : <StatusTag value={activeTotal ? 'REVIEW' : 'COMPLETE'} />}
          </Space>
        }
      >
        {attentionQ.error && !signals.length ? (
          <Alert type="warning" showIcon message="关注信号读取失败" description={friendlyError(attentionQ.error)} style={{ marginBottom: 8 }} />
        ) : null}
        <QueryState
          loading={attentionQ.isLoading && !signals.length}
          error={null}
          empty={!attentionQ.isLoading && signals.length === 0}
          emptyText={dash?.hasData ? '当前范围暂无触发规则的关注信号；可前往班级学情或进退步矩阵主动核查，信号不自动变为教师结论。' : '暂无成绩数据，导入成绩后将按确定性规则生成复核信号。'}
          onRetry={() => void attentionQ.refetch()}
        >
          <Table
            rowKey={(r: any) => `${r.studentId}-${r.ruleId}-${(r.examIds || []).join('_')}`}
            columns={signalColumns}
            dataSource={signals}
            size="small"
            scroll={{ x: 'max-content' }}
            pagination={{ current: attPage, pageSize: 20, total: signalTotal, onChange: (p) => setAttPage(p), showTotal: (t) => `共 ${t} 条` }}
          />
        </QueryState>
      </Card>

      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />

      <Modal
        title={overrideTarget?.mode === 'EXCLUDE' ? '手工排除关注信号' : overrideTarget?.mode === 'RESET' ? '恢复自动规则判定' : '手工纳入关注信号'}
        open={Boolean(overrideTarget)}
        onCancel={() => setOverrideTarget(null)}
        onOk={() => void submitOverride()}
        confirmLoading={overrideSaving}
        okText="确认提交"
        cancelText="取消"
        destroyOnHidden
      >
        {overrideTarget ? (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {overrideTarget.pickStudent ? (
              <>
                <div>
                  <div style={{ marginBottom: 4 }}>选择学生</div>
                  <Select
                    aria-label="手工纳入学生选择" style={{ width: '100%' }} placeholder="选择要手工纳入的学生"
                    data-testid="override-student-select"
                    value={overrideTarget.studentId || undefined}
                    onChange={(v) => setOverrideTarget({ ...overrideTarget, studentId: v || '' })}
                    options={listItems(pickStudentsQ.data).map((s: any) => ({ value: s.id, label: s.displayName || s.id }))}
                  />
                </div>
                <div>
                  <div style={{ marginBottom: 4 }}>关联规则</div>
                  <Select
                    aria-label="手工纳入规则选择" style={{ width: '100%' }} placeholder="选择规则"
                    data-testid="override-rule-select"
                    value={overrideTarget.ruleId || undefined}
                    onChange={(v) => setOverrideTarget({ ...overrideTarget, ruleId: v || '' })}
                    options={(Array.isArray(rulesQ.data) ? rulesQ.data : (rulesQ.data?.items || [])).map((r: any) => ({ value: r.id, label: r.name || r.id }))}
                  />
                </div>
              </>
            ) : (
              <Alert
                type="info" showIcon
                message={`学生：${overrideTarget.studentName || overrideTarget.studentId}｜规则：${overrideTarget.ruleName || overrideTarget.ruleId}`}
                description={overrideTarget.mode === 'RESET' ? '恢复后将按当前已保存规则自动判定，清除该学生该规则的人工排除/纳入记录。' : '人工纳入/排除只改变信号视图并记录审计原因，不改动任何成绩事实，也不会自动创建或关闭正式跟进。'}
              />
            )}
            <div>
              <div style={{ marginBottom: 4 }}>调整原因（必填，写入审计）</div>
              <Input.TextArea rows={3} aria-label="人工纳入排除原因" data-testid="override-reason-input" value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} placeholder="请填写具体原因" />
            </div>
          </Space>
        ) : null}
      </Modal>

      <Modal
        title="将自动信号转为正式教师关注"
        open={Boolean(signalTarget)}
        onCancel={() => setSignalTarget(null)}
        onOk={() => void submitSignalFollowup()}
        confirmLoading={signalSaving}
        okText="确认创建正式跟进"
        cancelText="取消"
        destroyOnHidden
      >
        {signalTarget ? (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            <Alert
              type="info" showIcon
              message={`学生：${signalTarget.studentName || signalTarget.studentId}｜规则：${signalTarget.ruleName || signalTarget.ruleId}`}
              description="自动信号仅作复核线索。创建后进入教师正式跟进列表，与自动信号分开管理，不会自动关闭。"
            />
            <div>
              <div style={{ marginBottom: 4 }}>目标指标（metricRef）</div>
              <Input data-testid="signal-metric-ref-input" aria-label="关注目标指标" value={signalMetricRef} onChange={(e) => setSignalMetricRef(e.target.value)} placeholder="如 subject:math:raw 或 SCORE_RATE" />
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>阶段目标值（可选）</div>
              <Input type="number" data-testid="signal-target-value-input" aria-label="关注目标值" value={signalTargetValue} onChange={(e) => setSignalTargetValue(e.target.value)} placeholder="留空则仅作过程关注" />
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>关注原因与备注（必填）</div>
              <Input.TextArea rows={3} data-testid="signal-reason-input" aria-label="关注原因与备注" value={signalReason} onChange={(e) => setSignalReason(e.target.value)} />
            </div>
          </Space>
        ) : null}
      </Modal>
    </div>
  );
}
