import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Space, Table, Typography } from 'antd';
import ReactECharts from 'echarts-for-react';
import { callApi } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import {
  DataNoteDrawer, DirectionBadge, EmptyState, ErrorNotice, LoadingBlock, MetricTile, Pill, SectionCard,
  V2PageHeader, examDateLabel, formatScore
} from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import type { HistoryDashboardDTO } from '../../../shared/history-domain';
import { HISTORY_RAW_METRIC } from '../../../shared/history-domain';

export function DashboardPage() {
  const navigate = useNavigate();
  const scope = useHistoryScope();
  const dataRevision = useContextStore((s) => s.dataRevision);
  const [noteOpen, setNoteOpen] = useState(false);

  useRegisterPageContext({
    pageId: 'dashboard',
    classId: scope.classId || undefined,
    examId: scope.examId || undefined,
    subjectCode: 'history',
    metricCode: HISTORY_RAW_METRIC,
    filters: { scope: 'EXAM_PARTICIPANTS' }
  });

  const dashQ = useQuery({
    queryKey: ['history', 'dashboard', scope.classId, scope.examId, dataRevision],
    enabled: Boolean(scope.classId || scope.examId),
    queryFn: () => callApi<HistoryDashboardDTO & Record<string, unknown>>(() => window.studyAPI.analysis.historyDashboard({ scope: scope.scope }))
  });

  const dash = dashQ.data;


  const trendOption = useMemo(() => {
    const rows = dash?.trend || [];
    const anyRate = rows.some((t) => t.meanRate !== null && t.meanRate !== undefined);
    const seriesName = anyRate ? '历史平均得分率' : '历史平均分';
    const values = rows.map((t) => (anyRate ? t.meanRate : t.meanPoints));
    return {
      tooltip: { trigger: 'axis', valueFormatter: (v: any) => (v === null || v === undefined ? '—' : `${Number(v).toFixed(1)}${anyRate ? '%' : '分'}`) },
      grid: { left: 48, right: 24, top: 44, bottom: 42 },
      xAxis: {
        type: 'category',
        data: rows.map((t) => `${t.examName}\n${examDateLabel(t.examDate)}`),
        axisLabel: { fontSize: 11, lineHeight: 15, color: tokens.color.textSecondary, interval: 0, hideOverlap: true }
      },
      yAxis: anyRate
        ? { type: 'value', name: '得分率%', min: 0, max: 100, nameGap: 12, nameTextStyle: { color: tokens.color.textMuted, fontSize: 11, align: 'left' }, axisLabel: { color: tokens.color.textMuted, fontSize: 11 }, splitLine: { lineStyle: { color: '#eef2f7' } } }
        : { type: 'value', name: '均分', scale: true, nameGap: 12, nameTextStyle: { color: tokens.color.textMuted, fontSize: 11, align: 'left' }, axisLabel: { color: tokens.color.textMuted, fontSize: 11 }, splitLine: { lineStyle: { color: '#eef2f7' } } },
      series: [{
        name: seriesName,
        type: 'line',
        data: values,
        connectNulls: false,
        symbolSize: rows.length <= 2 ? 10 : 6,
        smooth: false,
        itemStyle: { color: tokens.color.primary },
        lineStyle: { width: 2.5, color: tokens.color.primary }
      }]
    };
  }, [dash]);

  const openPrimaryImport = (kind?: string) => {
    const sp = new URLSearchParams();
    if (scope.classId) sp.set('classId', scope.classId);
    if (kind) sp.set('kind', kind);
    navigate(`/exams/import${sp.toString() ? `?${sp.toString()}` : ''}`);
  };

  if (scope.loading || dashQ.isLoading) {
    return (
      <div data-testid="dashboard-page">
        <V2PageHeader title="今日工作台" />
        <LoadingBlock text="正在读取历史学情…" />
      </div>
    );
  }
  if (scope.error || dashQ.error) {
    return (
      <div data-testid="dashboard-page">
        <V2PageHeader title="今日工作台" />
        <ErrorNotice error={scope.error || dashQ.error} onRetry={() => { scope.refetchExams(); void dashQ.refetch(); }} />
      </div>
    );
  }

  if (!dash || !dash.hasData) {
    const reason = dash?.reason;
    const examNoHistory = reason === 'EXAM_NO_HISTORY';
    const hasScoresGap = reason === 'NO_HISTORY_SCORES';
    return (
      <div data-testid="dashboard-page">
        <V2PageHeader title="今日工作台" description="历史学情助手：导入历史考试，看懂学生和班级，找到失分与行动。" />
        {scope.resetNotice ? <Alert type="info" showIcon message={scope.resetNotice} style={{ marginBottom: 12 }} /> : null}
        <EmptyState
          testId="dashboard-empty-guide"
          title={examNoHistory ? '这场考试还没有历史学科数据' : hasScoresGap ? '历史成绩还未就绪' : '开始分析历史考试'}
          description={
            examNoHistory
              ? '本次选择的教学对象没有历史成绩（只有其它科目或尚未导入历史）。不会用总分或其它学科代替历史分析。'
              : hasScoresGap
                ? '这场考试已有历史学科信息，但还没有可用的历史有效成绩；请导入或确认历史成绩。'
                : (scope.classes.length
                  ? '导入一份历史成绩单即可开始；也可以在导入时顺便建立班级与第一次历史考试。所有文件只在本机处理。'
                  : '先导入一份历史成绩单（或学生名册），系统会在导入流程中引导建立班级和第一次历史考试。文件只在本机处理。')
          }
          primaryText="导入历史成绩"
          primaryAction={() => openPrimaryImport()}
          secondaryText="先导入学生名册"
          secondaryAction={() => openPrimaryImport('roster')}
          extra={hasScoresGap || examNoHistory ? <Button type="link" onClick={() => navigate(scope.examId ? `/exams/${scope.examId}?tab=data${scope.classId ? `&classId=${scope.classId}` : ''}` : '/exams')}>查看该考试数据详情</Button> : '支持 Excel / CSV / 粘贴；仅本机解析，不上传网络'}
        />
      </div>
    );
  }

  const m = dash.metrics;
  const latestExamId = dash.scope.examId || scope.examId || '';
  const goExam = (tab?: string) => navigate(`/exams/${encodeURIComponent(latestExamId)}?${new URLSearchParams({ ...(scope.classId ? { classId: scope.classId } : {}), ...(tab ? { tab } : {}) }).toString()}`);
  const reviewTarget = () => navigate(`/students?${new URLSearchParams({ ...(scope.classId ? { classId: scope.classId } : {}), review: '1' }).toString()}`);

  const recentColumns: any[] = [
    { title: '日期', dataIndex: 'examDate', width: 110, render: (v: string) => examDateLabel(v) },
    {
      title: '考试', dataIndex: 'name',
      render: (v: string, r: any) => (
        <Space size={6} wrap>
          <span style={{ fontWeight: 600 }}>{v}</span>
          {!r.hasHistorySubject ? <Pill tone="neutral">无历史数据</Pill> : !r.hasHistoryScores ? <Pill tone="warn">待历史成绩</Pill> : null}
        </Space>
      )
    },
    {
      title: '历史满分', key: 'max', width: 130,
      render: (_: unknown, r: any) => r.maxConfirmed ? <span>{formatScore(r.maxPoints, 0)} 分</span> : <Pill tone="warn">待确认</Pill>
    },
    {
      title: '实考 / 应考', key: 'attend', width: 130,
      render: (_: unknown, r: any) => r.hasHistoryScores ? <span>{r.validCount} / {r.expectedCount}{r.absentCount ? <span style={{ color: tokens.color.textMuted }}>（缺考 {r.absentCount}）</span> : null}</span> : <span style={{ color: tokens.color.textMuted }}>—</span>
    },
    {
      title: '逐题', key: 'q', width: 96,
      render: (_: unknown, r: any) => r.questionStatus === 'COMPLETE' ? <Pill tone="ok">已齐</Pill> : r.questionStatus === 'PARTIAL' ? <Pill tone="warn">部分</Pill> : <Pill tone="neutral">无</Pill>
    },
    {
      title: '', key: 'op', width: 110,
      render: (_: unknown, r: any) => r.hasHistorySubject
        ? <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/exams/${encodeURIComponent(r.id)}?${new URLSearchParams({ ...(scope.classId ? { classId: scope.classId } : {}) }).toString()}`)}>查看分析</Button>
        : <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/exams/${encodeURIComponent(r.id)}?tab=data${scope.classId ? `&classId=${scope.classId}` : ''}`)}>查看数据</Button>
    }
  ];

  return (
    <div data-testid="dashboard-page">
      <V2PageHeader
        title="今日工作台"
        description={<>最近考试：<strong>{dash.scope.examName}</strong> · {examDateLabel(dash.scope.examDate)} · {dash.scope.className}</>}
        actions={
          <>
            <Button type="primary" data-testid="dashboard-import-btn" onClick={() => openPrimaryImport()}>+ 导入新考试</Button>
            <Button onClick={() => goExam()}>查看本次分析</Button>
            <Button onClick={() => setNoteOpen(true)}>数据说明</Button>
          </>
        }
      />
      {scope.resetNotice ? <Alert type="info" showIcon message={scope.resetNotice} style={{ marginBottom: 12 }} /> : null}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, marginBottom: 12 }}>
        <MetricTile
          testId="card-valid-count"
          label="实考 / 应考"
          value={m.validCount}
          unit={`/ ${m.expectedCount} 人`}
          hint={`缺考 ${m.absentCount} 人${m.unknownCount ? `；未扫描/未知 ${m.unknownCount} 人` : ''}；真 0 分计入实考`}
          onClick={() => goExam('overview')}
        />
        <MetricTile
          testId="card-mean-score"
          label="历史平均分"
          value={m.meanPoints !== null ? formatScore(m.meanPoints, 1) : '—'}
          unit={m.maxStatus === 'CONFIRMED' ? `/ ${formatScore(m.maxPoints, 0)} 分` : ''}
          hint={m.maxStatus === 'CONFIRMED' ? `平均得分率 ${m.meanScoreRate !== null ? `${formatScore(m.meanScoreRate, 1)}%` : '—'}（含真 0，缺考排除）` : '满分待确认，暂不计算得分率与进退步'}
          tone={m.maxStatus === 'CONFIRMED' ? 'default' : 'warn'}
          onClick={() => goExam('overview')}
        />
        <MetricTile
          testId="card-delta"
          label="较上次变化"
          value={m.comparisonAvailable && m.deltaRate !== null ? <span><DirectionBadge delta={m.deltaRate} unit="pp" /></span> : '—'}
          hint={m.comparisonAvailable ? `基线：${m.baselineExamName}；共同可比 ${m.comparableCount ?? 0} 人（进步 ${m.improveCount ?? 0} / 退步 ${m.declineCount ?? 0}）${(m.notComparableCount ?? 0) > 0 ? `；不可比 ${m.notComparableCount}` : ''}` : (m.comparisonReason || '导入下一次考试后可对比')}
          tone={m.comparisonAvailable ? 'default' : 'warn'}
          onClick={() => (m.comparisonAvailable ? goExam('students') : setNoteOpen(true))}
        />
        <MetricTile
          testId="card-review"
          label="待复核学生"
          value={m.reviewCount}
          unit="人"
          hint={`基于历史关注规则的自动提示，需教师复核；不是结论或标签`}
          tone={m.reviewCount > 0 ? 'warn' : 'default'}
          onClick={reviewTarget}
        />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.1fr) minmax(0, 1fr)', gap: 12, marginBottom: 12 }} data-testid="dashboard-main-grid">
        <SectionCard
          title="教学待办 / 重点发现"
          testId="dashboard-todos"
          extra={<span style={{ fontSize: 12, color: tokens.color.textMuted }}>{dash.todos.length ? `${dash.todos.length} 项` : '暂无待办'}</span>}
        >
          {dash.todos.length === 0 ? (
            <div style={{ color: tokens.color.textMuted, padding: '18px 4px', fontSize: 13 }}>当前没有需要立即复核的项。可以查看本次考试分析，或为关注学生建立教学跟进。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {dash.todos.map((t, i) => (
                <button
                  key={`${t.kind}-${t.targetStudentId || i}`}
                  data-testid={`dashboard-todo-${t.kind}`}
                  onClick={() => {
                    if (!t.targetRoute || !scope.classId || t.targetRoute.includes('classId=')) { if (t.targetRoute) navigate(t.targetRoute); return; }
                    navigate(`${t.targetRoute}${t.targetRoute.includes('?') ? '&' : '?'}classId=${encodeURIComponent(scope.classId)}`);
                  }}
                  style={{ textAlign: 'left', border: `1px solid ${tokens.color.border}`, background: t.severity === 'WARN' ? '#fffbf2' : tokens.color.bgSubtle, borderRadius: tokens.radius.sm, padding: '10px 12px', cursor: 'pointer', display: 'flex', gap: 10, alignItems: 'flex-start' }}
                >
                  <span style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6, flexShrink: 0, background: t.severity === 'WARN' ? tokens.color.warning : tokens.color.accent }} />
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: 'block', fontWeight: 600, fontSize: 13, color: tokens.color.text }}>{t.title}</span>
                    <span style={{ display: 'block', fontSize: 12, color: tokens.color.textSecondary, marginTop: 2, lineHeight: 1.55 }}>{t.detail}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </SectionCard>

        <SectionCard
          title="历史成绩趋势"
          testId="dashboard-trend"
          extra={<span style={{ fontSize: 12, color: tokens.color.textMuted }}>{dash.scope.className} · 实际有效数据</span>}
        >
          {dash.trend.length === 0 ? (
            <div style={{ color: tokens.color.textMuted, padding: '18px 4px', fontSize: 13 }}>暂无趋势数据。</div>
          ) : (
            <>
              <ReactECharts option={trendOption} style={{ height: 230, width: '100%' }} notMerge />
              <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 4 }}>
                {dash.trend.length === 1
                  ? '仅一场历史考试，仅显示单点，不虚构趋势；导入下一次考试后可对比。'
                  : (dash.trend.every((t) => t.meanRate === null) ? '满分待确认的场次不计算得分率，图中缺失点断线而不补 0。' : '按同口径历史平均得分率绘制；缺失场次断线不补 0；不同试卷难度可能影响得分率解释。')}
              </div>
            </>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="最近考试记录"
        extra={<Button size="small" type="link" onClick={() => navigate('/exams')}>全部历史考试</Button>}
        bodyStyle={{ padding: 0 }}
      >
        <Table
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={dash.recentExams.slice(0, 6)}
          columns={recentColumns}
          scroll={{ x: 'max-content' }}
        />
      </SectionCard>

      <DataNoteDrawer open={noteOpen} onClose={() => setNoteOpen(false)}>
        <Typography.Paragraph>
          <strong>当前口径：</strong>历史学科（{dash.scope.subjectName}），主指标 {dash.scope.metricCode || HISTORY_RAW_METRIC}，数据版本 R{dash.dataRevision}。
        </Typography.Paragraph>
        <Typography.Paragraph>
          <strong>有效人数：</strong>真 0 分计入实考；缺考、未扫描、未知分开统计，不补 0。当前有效 {m.validCount}、应考 {m.expectedCount}、缺考 {m.absentCount}、未知 {m.unknownCount}。
        </Typography.Paragraph>
        <Typography.Paragraph>
          <strong>平均分与得分率：</strong>{m.maxStatus === 'CONFIRMED' ? `满分 ${formatScore(m.maxPoints, 0)} 分已确认，可计算得分率。` : '满分待确认，仅保留原始分，暂不计算得分率与进退步。'}
        </Typography.Paragraph>
        <Typography.Paragraph>
          <strong>进退步：</strong>{m.comparisonAvailable ? `基线 ${m.baselineExamName}，共同有效学生口径（可比 ${m.comparableCount} 人、不可比 ${m.notComparableCount} 人）；缺考不算退步。` : (m.comparisonReason || '缺少可比基线。')}
        </Typography.Paragraph>
        <Typography.Paragraph>
          <strong>覆盖：</strong>历史分 {dash.practice.coverage.score.available}/{dash.practice.coverage.score.expected}；逐题状态 {dash.practice.questionStatus === 'NONE' ? '暂无' : dash.practice.questionStatus === 'PARTIAL' ? '部分' : '已齐'}；已确认题型 {dash.practice.confirmedTypeTags}、已确认知识标签 {dash.practice.confirmedKnowledgeTags}（PROPOSED 不计入正式统计）。
        </Typography.Paragraph>
        <Typography.Paragraph type="secondary">
          所有数值来自本地 SQLite 事实与确定性计算；演示或外部数据不会混入当前工作区。数据进入更多维度后可在此查看来源与版本。
        </Typography.Paragraph>
      </DataNoteDrawer>
    </div>
  );
}
