import React, { useMemo, useState } from 'react';
import { Alert, Button, Segmented, Select, Table } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { callApi } from '../../../api';
import { DirectionBadge, EmptyState, ErrorNotice, LoadingBlock, SectionCard, formatScore } from '../../../components/history-ui';
import { tokens } from '../../../theme/tokens';
import type { HistoryCompareResult, HistoryExamOverviewDTO } from '../../../../shared/history-domain';

export function ExamStudentsTab(props: {
  examId: string;
  examDate?: string;
  classId: string | null;
  baselineExamId: string | null;
  classExams: Array<{ id: string; name: string; examDate?: string }>;
  overview: HistoryExamOverviewDTO & Record<string, any>;
  onBaselineChange: (id: string | null) => void;
  onOpenStudent: (studentId: string) => void;
}) {
  const { overview } = props;
  const autoBaseline = overview.comparison.baselineExamId || null;
  const effectiveBaseline = props.baselineExamId || autoBaseline;
  const [filter, setFilter] = useState<'ALL' | 'IMPROVE' | 'DECLINE' | 'NOT_COMPARABLE'>('ALL');
  const [page, setPage] = useState(1);

  const cmpQ = useQuery({
    queryKey: ['history', 'compare', props.examId, effectiveBaseline, props.classId, 'COMMON_STUDENTS'],
    enabled: Boolean(effectiveBaseline),
    queryFn: () => callApi<HistoryCompareResult & Record<string, any>>(() => window.studyAPI.analysis.historyCompare({
      baselineExamId: effectiveBaseline!, currentExamId: props.examId, classId: props.classId || undefined,
      populationMode: 'COMMON_STUDENTS', directionFilter: 'ALL', page: 1, pageSize: 200
    }))
  });

  const baselineOptions = useMemo(() => props.classExams
    .filter((e) => e.id !== props.examId && (!props.examDate || !e.examDate || e.examDate <= props.examDate))
    .map((e) => ({ value: e.id, label: `${e.name}（${e.examDate || ''}）` })), [props.classExams, props.examId, props.examDate]);

  const compare = cmpQ.data;
  const metricKey = compare?.metricKey || overview.comparison.metricKey || null;
  const rows = useMemo(() => {
    const all = (compare?.items || []) as any[];
    if (filter === 'ALL') return all;
    return all.filter((r) => {
      const cell = metricKey ? r.metrics?.[metricKey] : null;
      if (filter === 'NOT_COMPARABLE') return !cell || cell.comparability !== 'COMPARABLE' || cell.direction === 'UNKNOWN';
      return cell && cell.comparability === 'COMPARABLE' && cell.direction === filter;
    });
  }, [compare, filter, metricKey]);

  if (!effectiveBaseline) {
    return (
      <EmptyState
        testId="exam-students-empty"
        title="还没有可比的历史考试"
        description="本次是第一场（或缺少更早同口径历史考试）。导入下一次历史考试后，可在这里查看学生进退步；缺考不会算作退步。"
      />
    );
  }
  if (cmpQ.isLoading) return <LoadingBlock />;
  if (cmpQ.error) return <ErrorNotice error={cmpQ.error} onRetry={() => void cmpQ.refetch()} />;
  if (!compare) return null;

  const scoreText = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${formatScore(v, 1)}%`);

  const columns: any[] = [
    {
      title: '学生', dataIndex: 'studentName', width: 120, fixed: 'left',
      render: (v: string, r: any) => <Button type="link" size="small" style={{ padding: 0, fontWeight: 600 }} onClick={() => props.onOpenStudent(r.studentId)}>{v || '学生'}</Button>
    },
    {
      title: '本次得分率', key: 'current', width: 130,
      render: (_: unknown, r: any) => {
        const cell = metricKey ? r.metrics?.[metricKey] : null;
        if (!cell) return <span style={{ color: tokens.color.textMuted }}>无有效分</span>;
        return cell.currentValue === null || cell.currentValue === undefined ? <span style={{ color: tokens.color.textMuted }}>{r.currentStatus === 'ABSENT' || r.participationCurrent === false ? '缺考/无有效分' : '—'}</span> : <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>{scoreText(cell.currentValue)}</span>;
      }
    },
    {
      title: '基线得分率', key: 'base', width: 130,
      render: (_: unknown, r: any) => {
        const cell = metricKey ? r.metrics?.[metricKey] : null;
        if (!cell) return '—';
        return cell.baseValue === null || cell.baseValue === undefined ? <span style={{ color: tokens.color.textMuted }}>基线无有效分</span> : <span style={{ fontVariantNumeric: 'tabular-nums' }}>{scoreText(cell.baseValue)}</span>;
      }
    },
    {
      title: '变化', key: 'delta', width: 150,
      render: (_: unknown, r: any) => {
        const cell = metricKey ? r.metrics?.[metricKey] : null;
        if (!cell) return <span style={{ color: tokens.color.textMuted }}>不可比</span>;
        return <DirectionBadge delta={cell.delta} unit="pp" direction={cell.direction} comparability={cell.comparability} reason={(cell.reasons || []).join('；')} />;
      }
    },
    {
      title: '口径说明', key: 'reasons',
      render: (_: unknown, r: any) => {
        const cell = metricKey ? r.metrics?.[metricKey] : null;
        const reasons = (cell?.reasons || []) as string[];
        const absent = cell?.comparability !== 'COMPARABLE';
        return <span style={{ fontSize: 12, color: absent ? tokens.color.warning : tokens.color.textSecondary }}>{reasons.length ? reasons.slice(0, 2).join('；') : '同口径得分率可比'}</span>;
      }
    },
    {
      title: '', key: 'op', width: 96, fixed: 'right',
      render: (_: unknown, r: any) => <Button type="link" size="small" style={{ padding: 0 }} onClick={() => props.onOpenStudent(r.studentId)}>打开档案</Button>
    }
  ];

  return (
    <div data-testid="exam-tab-students">
      <SectionCard
        title="学生表现与进退步"
        extra={
          <Select
            aria-label="选择比较基线"
            style={{ width: 250 }}
            size="small"
            value={effectiveBaseline || undefined}
            options={baselineOptions}
            onChange={(v) => { setPage(1); props.onBaselineChange(v || null); }}
          />
        }
      >
        {!compare.comparable ? (
          <Alert type="warning" showIcon message="本次暂不能按同口径比较" description={(compare.reasons || []).join('；')} style={{ marginBottom: 10 }} />
        ) : (
          <>
            <div style={{ fontSize: 13, color: tokens.color.textSecondary, marginBottom: 10, lineHeight: 1.7 }}>
              比较口径：<strong>共同有效学生</strong> · 同口径历史得分率（{compare.metricBase || 'subject:history:raw'}）。共同学生 {compare.commonStudentCount} 人；可比 {compare.comparableCount} 人（进步 {compare.improveCount} / 退步 {compare.declineCount} / 持平 {compare.flatCount}）；不可比 {compare.notComparableCount} 人。缺考不算退步。
            </div>
            <Segmented
              value={filter}
              onChange={(v) => { setFilter(v as typeof filter); setPage(1); }}
              options={[
                { label: `全部 (${(compare.items || []).length})`, value: 'ALL' },
                { label: `进步 (${compare.improveCount})`, value: 'IMPROVE' },
                { label: `退步 (${compare.declineCount})`, value: 'DECLINE' },
                { label: `不可比 (${compare.notComparableCount})`, value: 'NOT_COMPARABLE' }
              ]}
              style={{ marginBottom: 10 }}
            />
            <Table
              rowKey="studentId"
              size="small"
              dataSource={rows}
              columns={columns}
              pagination={{ current: page, pageSize: 50, onChange: setPage, hideOnSinglePage: true }}
              scroll={{ x: 'max-content' }}
              onRow={(r: any) => ({ style: { cursor: 'pointer' }, onDoubleClick: () => props.onOpenStudent(r.studentId) })}
            />
          </>
        )}
      </SectionCard>
    </div>
  );
}
