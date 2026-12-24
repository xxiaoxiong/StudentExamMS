import React, { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Input, Space, Table } from 'antd';
import { callApi } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import { DirectionBadge, EmptyState, ErrorNotice, LoadingBlock, Pill, SectionCard, V2PageHeader, formatScore } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import { HISTORY_RAW_METRIC } from '../../../shared/history-domain';

interface StudentRow {
  id: string;
  displayName: string;
  currentClassName: string | null;
  latest: any;
  latestValid: any;
  deltaRate: number | null;
  deltaPoints: number | null;
  comparisonReason: string | null;
  rank: number | null;
  rankScope: string | null;
  rankPopulationN: number | null;
  reviewSignals: Array<{ ruleId: string; ruleName: string; explanation: string }>;
  followupOpenCount: number;
  followupLatestState: string | null;
}

export function StudentsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const scope = useHistoryScope({ requireExam: false });
  const dataRevision = useContextStore((s) => s.dataRevision);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [reviewOnly, setReviewOnlyState] = useState(searchParams.get('review') === '1');
  const [page, setPage] = useState(1);

  const setReviewOnly = (v: boolean) => {
    setReviewOnlyState(v); setPage(1);
    setSearchParams((prev) => {
      const sp = new URLSearchParams(prev);
      if (v) sp.set('review', '1'); else sp.delete('review');
      return sp;
    }, { replace: true });
  };

  useRegisterPageContext({ pageId: 'student-list', classId: scope.classId || undefined, subjectCode: 'history', metricCode: HISTORY_RAW_METRIC, filters: { reviewOnly } });

  const listQ = useQuery({
    queryKey: ['history', 'students', scope.classId, search, reviewOnly, page, dataRevision],
    enabled: Boolean(scope.classId || search),
    queryFn: () => callApi<{ items: StudentRow[]; total: number; page: number; pageSize: number; reviewCount: number }>(() => window.studyAPI.analysis.historyStudents({
      classId: scope.classId || undefined, search: search || undefined, reviewOnly, page, pageSize: 50
    }))
  });

  const rows = listQ.data?.items || [];
  const withScope = (path: string, extra?: Record<string, string>) => {
    const sp = new URLSearchParams();
    if (scope.classId) sp.set('classId', scope.classId);
    for (const [k, v] of Object.entries(extra || {})) sp.set(k, v);
    return `${path}${sp.toString() ? `?${sp.toString()}` : ''}`;
  };

  const columns: any[] = useMemo(() => [
    {
      title: '学生', dataIndex: 'displayName', width: 130, fixed: 'left',
      render: (v: string, r: StudentRow) => (
        <Space size={6}>
          <Button type="link" size="small" style={{ padding: 0, fontWeight: 600, fontSize: 14 }} onClick={() => navigate(withScope(`/students/${encodeURIComponent(r.id)}`))}>{v}</Button>
        </Space>
      )
    },
    {
      title: '最近历史成绩', key: 'score', width: 190,
      render: (_: unknown, r: StudentRow) => r.latestValid ? (
        <div>
          <div style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
            {formatScore(r.latestValid.points, 1)}{r.latestValid.maxConfirmed ? ` / ${formatScore(r.latestValid.maxPoints, 0)}` : ''}
            {!r.latestValid.maxConfirmed ? <span style={{ marginLeft: 6 }}><Pill tone="warn">满分待确认</Pill></span> : null}
          </div>
          <div style={{ fontSize: 12, color: tokens.color.textMuted }}>{r.latestValid.examName} · {r.latestValid.examDate?.slice(5)}</div>
        </div>
      ) : <span style={{ color: tokens.color.textMuted }}>{r.latest?.valueStatus === 'ABSENT' ? '最近考试缺考' : '暂无历史成绩'}</span>
    },
    {
      title: '变化', key: 'delta', width: 190,
      render: (_: unknown, r: StudentRow) => {
        if (r.deltaRate !== null) return <DirectionBadge delta={r.deltaRate} unit="pp" />;
        if (r.deltaPoints !== null) return <DirectionBadge delta={r.deltaPoints} unit="point" />;
        return <span style={{ fontSize: 12, color: tokens.color.textMuted }} title={r.comparisonReason || ''}>{r.latest?.valueStatus === 'ABSENT' ? '缺考，不算退步' : (r.comparisonReason || '不可比')}</span>;
      }
    },
    {
      title: '最近可比排名', key: 'rank', width: 176,
      render: (_: unknown, r: StudentRow) => r.rank !== null && r.rank !== undefined ? (
        <div>
          <div style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
            {r.rank} 名{r.rankPopulationN ? ` / N=${r.rankPopulationN}` : ''}
            {r.rankScope ? <span style={{ fontWeight: 400, fontSize: 12, color: tokens.color.textMuted, marginLeft: 6 }}>{r.rankScope}</span> : null}
          </div>
          {!r.rankPopulationN ? <div style={{ fontSize: 12, color: tokens.color.textMuted }}>N 未知，不算百分位</div> : null}
        </div>
      ) : <span style={{ color: tokens.color.textMuted }}>无真实排名</span>
    },
    {
      title: '待复核 / 跟进', key: 'status', width: 190,
      render: (_: unknown, r: StudentRow) => (
        <Space size={6} wrap>
          {r.reviewSignals.length ? <span title={r.reviewSignals.map((s) => `${s.ruleName}：${s.explanation}`).join('\n')}><Pill tone="warn">待复核 {r.reviewSignals.length}</Pill></span> : null}
          {r.followupOpenCount > 0 ? <Pill tone="info">跟进中 {r.followupOpenCount}</Pill> : null}
          {!r.reviewSignals.length && r.followupOpenCount === 0 ? <span style={{ color: tokens.color.textMuted }}>—</span> : null}
        </Space>
      )
    },
    { title: '', key: 'op', width: 96, fixed: 'right', render: (_: unknown, r: StudentRow) => <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(withScope(`/students/${encodeURIComponent(r.id)}`))}>打开档案</Button> }
  ], [navigate, scope.classId]);

  if (scope.loading && !search) {
    return <div data-testid="students-page"><V2PageHeader title="学生" /><LoadingBlock /></div>;
  }
  if (listQ.error || scope.error) {
    return <div data-testid="students-page"><V2PageHeader title="学生" /><ErrorNotice error={listQ.error || scope.error} onRetry={() => void listQ.refetch()} /></div>;
  }

  return (
    <div data-testid="students-page">
      <V2PageHeader
        title="学生"
        description={<>当前班级：{scope.className}。以历史成绩和诊断为主；完整学号/编号在个人档案高级面板中查看。</>}
        actions={<Button onClick={() => navigate(withScope('/exams/import', { kind: 'roster' }))}>导入学生名册</Button>}
      />
      {scope.resetNotice ? <Alert type="info" showIcon message={scope.resetNotice} style={{ marginBottom: 12 }} /> : null}
      <SectionCard
        title={<span>共 {listQ.data?.total ?? rows.length} 人{listQ.data?.reviewCount ? `，其中待复核 ${listQ.data.reviewCount} 人` : ''}</span>}
        extra={
          <Space size={10} wrap>
            <Checkbox checked={reviewOnly} onChange={(e) => setReviewOnly(e.target.checked)} data-testid="students-review-only">只看待复核学生</Checkbox>
            <Input.Search
              allowClear
              placeholder="搜索姓名或编号（本机）"
              style={{ width: 220 }}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onSearch={(v) => { setSearch(v.trim()); setPage(1); }}
            />
          </Space>
        }
        bodyStyle={{ padding: 0 }}
      >
        {listQ.isLoading ? <LoadingBlock /> : rows.length === 0 ? (
          <EmptyState
            testId="students-empty"
            title={reviewOnly ? '当前没有需要复核的学生' : search ? '没有匹配的学生' : '当前班级还没有学生'}
            description={reviewOnly ? '自动规则提示只是复核线索；没有触发不代表没有值得关注的学生，可查看全部学生主动核查。' : search ? '可以清空搜索词或换一个班级查看。' : '导入一份学生名册，或直接导入历史成绩单时由系统提议新建学生。'}
            primaryText={reviewOnly ? '查看全部学生' : search ? undefined : '导入学生名册'}
            primaryAction={reviewOnly ? () => setReviewOnly(false) : search ? undefined : () => navigate(withScope('/exams/import', { kind: 'roster' }))}
          />
        ) : (
          <Table
            rowKey="id"
            size="small"
            dataSource={rows}
            columns={columns}
            pagination={{ current: page, pageSize: 50, total: listQ.data?.total ?? 0, onChange: setPage, hideOnSinglePage: true }}
            scroll={{ x: 'max-content' }}
          />
        )}
      </SectionCard>
    </div>
  );
}
