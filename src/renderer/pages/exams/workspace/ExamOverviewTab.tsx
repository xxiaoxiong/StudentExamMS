import React, { useMemo } from 'react';
import { Alert, Button, Space, Table } from 'antd';
import ReactECharts from 'echarts-for-react';
import { DirectionBadge, MetricTile, Pill, SectionCard, formatScore } from '../../../components/history-ui';
import { tokens } from '../../../theme/tokens';
import type { HistoryExamOverviewDTO } from '../../../../shared/history-domain';

export function ExamOverviewTab(props: {
  overview: HistoryExamOverviewDTO & Record<string, any>;
  onGoTab: (tab: string) => void;
  onImport: () => void;
}) {
  const { overview } = props;
  const m = overview.metric;
  const c = overview.comparison;

  const histOption = useMemo(() => ({
    tooltip: { trigger: 'axis' },
    grid: { left: 44, right: 18, top: 42, bottom: 32 },
    xAxis: {
      type: 'category',
      data: m.histogram.map((h) => h.label),
      axisTick: { alignWithLabel: true },
      axisLabel: { fontSize: 11, color: tokens.color.textSecondary, interval: 0, hideOverlap: true }
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      name: '人数',
      nameGap: 12,
      nameTextStyle: { color: tokens.color.textMuted, fontSize: 11, align: 'left' },
      axisLabel: { color: tokens.color.textMuted, fontSize: 11 },
      splitLine: { lineStyle: { color: '#eef2f7' } }
    },
    series: [{ type: 'bar', data: m.histogram.map((h) => h.count), barMaxWidth: 46, itemStyle: { color: tokens.color.primary, borderRadius: [4, 4, 0, 0] } }]
  }), [m.histogram]);

  const cohortColumns: any[] = [
    { title: '班级', dataIndex: 'className', width: 120 },
    { title: '统计范围', dataIndex: 'cohortLabel', width: 160, render: (v: string, r: any) => v || r.scopeType || '—' },
    { title: '班级均分', key: 'cls', width: 110, render: (_: unknown, r: any) => r.classMeanU !== null && r.classMeanU !== undefined ? formatScore(Number(r.classMeanU) / 10000, 1) : '—' },
    { title: '来源均分', key: 'src', width: 110, render: (_: unknown, r: any) => r.schoolMeanU !== null && r.schoolMeanU !== undefined ? formatScore(Number(r.schoolMeanU) / 10000, 1) : '—' },
    { title: '来源人数 N', key: 'n', width: 100, render: (_: unknown, r: any) => r.sourceValidCount ?? r.validCount ?? '未知' },
    { title: '可比性', key: 'cmp', render: (_: unknown, r: any) => <span style={{ fontSize: 12 }}>{r.comparability === 'COMPARABLE' ? '同口径可比' : '不可比'}：{(r.reasons || []).slice(0, 2).join('；')}</span> }
  ];

  return (
    <div data-testid="exam-tab-overview">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginBottom: 12 }}>
        <MetricTile
          label="历史平均分 / 满分"
          value={m.meanPoints !== null ? formatScore(m.meanPoints, 1) : '—'}
          unit={m.maxConfirmed ? `/ ${formatScore(m.maxPoints, 0)} 分` : '满分待确认'}
          hint={m.maxConfirmed ? `平均得分率 ${m.meanScoreRate !== null ? `${formatScore(m.meanScoreRate, 1)}%` : '—'}` : '保留原始分，不计算得分率'}
          tone={m.maxConfirmed ? 'default' : 'warn'}
        />
        <MetricTile
          label="实考 / 应考"
          value={m.validCount}
          unit={`/ ${m.expectedCount} 人`}
          hint={`缺考 ${m.absentCount}；未选考 ${m.notSelectedCount}；未扫描/未知 ${m.unknownCount}；真 0 分计入实考`}
        />
        <MetricTile
          label="较上次变化"
          value={c.available && c.deltaRate !== null ? <DirectionBadge delta={c.deltaRate} unit="pp" /> : '—'}
          hint={c.available
            ? `基线 ${c.baselineExamName}；共同可比 ${c.comparableCount} 人（进步 ${c.improveCount} / 退步 ${c.declineCount} / 持平 ${c.flatCount}）；不可比 ${c.notComparableCount}`
            : (c.reason || '缺少可比基线')}
          tone={c.available ? 'default' : 'warn'}
        />
        <MetricTile
          label="逐题 / 标签"
          value={overview.practice.questionStatus === 'NONE' ? '无逐题' : overview.practice.questionStatus === 'COMPLETE' ? '逐题已齐' : '逐题部分'}
          unit={overview.practice.questionCount ? `${overview.practice.questionCount} 题` : ''}
          hint={`已确认题型 ${overview.practice.confirmedTypeTags} 个、知识标签 ${overview.practice.confirmedKnowledgeTags} 个；待确认建议 ${overview.practice.coverage.tags.proposed} 个`}
          onClick={() => props.onGoTab(overview.practice.questionCount ? 'questions' : 'data')}
        />
      </div>

      {overview.todos.length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="数据提示"
          description={<ul style={{ margin: 0, paddingLeft: 18 }}>{overview.todos.map((t, i) => <li key={i}>{t.title}：{t.detail}</li>)}</ul>}
          action={overview.todos.some((t) => t.kind === 'MISSING_QUESTIONS') ? <Button size="small" onClick={() => props.onGoTab('questions')}>去补充</Button> : undefined}
        />
      ) : null}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 12, marginBottom: 12 }}>
        <SectionCard title="历史成绩分布" extra={m.maxConfirmed ? <span style={{ fontSize: 12, color: tokens.color.textMuted }}>有效 {m.validCount} 人</span> : <Pill tone="warn">满分待确认</Pill>}>
          {m.histogram.length ? <ReactECharts option={histOption} style={{ height: 220, width: '100%' }} notMerge /> : <div style={{ color: tokens.color.textMuted, padding: 16 }}>暂无有效历史成绩分布。</div>}
        </SectionCard>
        <SectionCard title="与上次可比考试" extra={c.available ? <Pill tone="info">共同学生口径</Pill> : <Pill tone="neutral">不可比</Pill>}>
          {c.available ? (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <div style={{ fontSize: 13 }}>基线：<strong>{c.baselineExamName}</strong>（{c.baselineExamDate}） → 本次：<strong>{overview.examName}</strong></div>
              <div style={{ fontSize: 13, color: tokens.color.textSecondary }}>
                共同学生 {c.commonStudentCount} 人（基线仅 {c.baseOnlyCount}、本次仅 {c.currentOnlyCount}）；可比 {c.comparableCount} 人，不可比 {c.notComparableCount} 人（缺考/无有效分不算退步）。
              </div>
              <Space size={16} wrap>
                <span>进步 <strong style={{ color: tokens.color.success }}>{c.improveCount}</strong> 人</span>
                <span>退步 <strong style={{ color: tokens.color.danger }}>{c.declineCount}</strong> 人</span>
                <span>持平 <strong>{c.flatCount}</strong> 人</span>
                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => props.onGoTab('students')}>查看学生表现</Button>
              </Space>
              <div style={{ fontSize: 12, color: tokens.color.textMuted }}>按同口径历史得分率比较；不同试卷难度可能影响得分率解释，不等同于能力变化。</div>
            </Space>
          ) : (
            <Space direction="vertical" size={8}>
              <div style={{ color: tokens.color.textSecondary, fontSize: 13 }}>{c.reason || '暂无可比的历史基线考试'}</div>
              <div style={{ fontSize: 12, color: tokens.color.textMuted }}>不会用总分或其它学科代替历史比较；缺考与未扫描不计为退步。</div>
            </Space>
          )}
        </SectionCard>
      </div>

      <SectionCard title="同口径真实群体对比" extra={<span style={{ fontSize: 12, color: tokens.color.textMuted }}>仅在存在真实来源群体统计时展示</span>}>
        {overview.cohorts.length ? (
          <Table rowKey={(r: any) => `${r.classId || ''}-${r.cohortId || ''}`} size="small" pagination={false} dataSource={overview.cohorts} columns={cohortColumns} scroll={{ x: 'max-content' }} />
        ) : (
          <div style={{ color: tokens.color.textMuted, fontSize: 13, padding: '8px 2px' }}>没有同口径的真实学校/年级群体统计（需要真实 N），系统不会把排行榜或其它口径误作总体，不虚构横向比较。</div>
        )}
      </SectionCard>
    </div>
  );
}
