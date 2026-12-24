import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, DatePicker, Form, Input, InputNumber, Modal, Space, Table, message } from 'antd';
import dayjs from 'dayjs';
import { callApi, newWriteGuard } from '../../api';
import { useRegisterPageContext } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import { EmptyState, ErrorNotice, LoadingBlock, Pill, SectionCard, V2PageHeader, examDateLabel, formatScore } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import type { HistoryExamSummary } from '../../../shared/history-domain';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT } from '../../../shared/history-domain';

export function ExamsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const scope = useHistoryScope({ requireExam: false });
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm();

  useRegisterPageContext({ pageId: 'exam-list', classId: scope.classId || undefined, subjectCode: 'history', metricCode: HISTORY_RAW_METRIC, filters: {} });

  const listQ = useQuery({
    queryKey: ['history', 'examList', scope.classId || 'ALL'],
    enabled: Boolean(scope.classId),
    queryFn: () => callApi<{ items: HistoryExamSummary[]; total: number; dataRevision: number; latestHistoryExamId: string | null }>(
      () => window.studyAPI.analysis.historyExamList({ classId: scope.classId || undefined })
    )
  });

  const items = listQ.data?.items || [];
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((e) => e.name.toLowerCase().includes(q) || e.examDate.includes(q));
  }, [items, search]);

  const withScope = (path: string, extra?: Record<string, string>) => {
    const sp = new URLSearchParams();
    if (scope.classId) sp.set('classId', scope.classId);
    for (const [k, v] of Object.entries(extra || {})) sp.set(k, v);
    return `${path}${sp.toString() ? `?${sp.toString()}` : ''}`;
  };

  const submitCreate = async () => {
    try {
      const values = await form.validateFields();
      setCreating(true);
      const maxPoints = values.maxPoints;
      const maxU = typeof maxPoints === 'number' && maxPoints > 0 ? Math.round(maxPoints * 10000) : null;
      const guard = await newWriteGuard('创建空历史考试');
      const res = await callApi<{ item: { id: string }; dataRevision: number }>(() => window.studyAPI.exams.create({
        data: {
          name: String(values.name).trim(),
          examDate: values.examDate.format('YYYY-MM-DD'),
          examType: '历史考试',
          status: 'ACTIVE',
          subjects: [{ subjectCode: HISTORY_SUBJECT, maxRawU: maxU }],
          metrics: [{
            metricCode: HISTORY_RAW_METRIC, kind: 'SUBJECT', scoreBasis: 'RAW', maxU,
            subjectCode: HISTORY_SUBJECT, displayName: '历史原始分'
          }]
        },
        guard
      }));
      message.success('已创建历史考试，下一步可补充成绩数据');
      setCreateOpen(false);
      form.resetFields();
      await queryClient.invalidateQueries();
      navigate(withScope(`/exams/${encodeURIComponent(res.item.id)}`, { tab: 'data' }));
    } catch (err) {
      if ((err as { errorFields?: unknown }).errorFields) return;
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const columns: any[] = [
    {
      title: '日期', dataIndex: 'examDate', width: 112, sorter: (a: any, b: any) => String(a.examDate).localeCompare(String(b.examDate)),
      render: (v: string) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{examDateLabel(v)}</span>
    },
    {
      title: '考试名称', dataIndex: 'name',
      render: (v: string, r: HistoryExamSummary) => (
        <Space size={6} wrap>
          {r.hasHistorySubject
            ? <Button type="link" size="small" style={{ padding: 0, fontWeight: 600, fontSize: 14 }} onClick={() => navigate(withScope(`/exams/${encodeURIComponent(r.id)}`))}>{v}</Button>
            : <span style={{ fontWeight: 600 }}>{v}</span>}
          {!r.hasHistorySubject ? <Pill tone="neutral">缺历史数据</Pill> : !r.hasHistoryScores ? <Pill tone="warn">待导入历史成绩</Pill> : null}
        </Space>
      )
    },
    {
      title: '历史满分 / 状态', key: 'max', width: 150,
      render: (_: unknown, r: HistoryExamSummary) => r.hasHistorySubject
        ? (r.maxConfirmed ? <span>{formatScore(r.maxPoints, 0)} 分 <Pill tone="ok">已确认</Pill></span> : <Pill tone="warn">满分待确认</Pill>)
        : <span style={{ color: tokens.color.textMuted }}>—</span>
    },
    {
      title: '有效成绩 / 应考', key: 'valid', width: 150,
      render: (_: unknown, r: HistoryExamSummary) => r.hasHistoryScores
        ? <span>{r.validCount} / {r.expectedCount}{r.absentCount ? <span style={{ color: tokens.color.textMuted }}>（缺考 {r.absentCount}）</span> : null}</span>
        : <span style={{ color: tokens.color.textMuted }}>—</span>
    },
    {
      title: '逐题状态', key: 'q', width: 110,
      render: (_: unknown, r: HistoryExamSummary) => r.questionStatus === 'COMPLETE'
        ? <Pill tone="ok">已齐（{r.questionCount} 题）</Pill>
        : r.questionStatus === 'PARTIAL' ? <Pill tone="warn">部分</Pill> : <Pill tone="neutral">无逐题</Pill>
    },
    {
      title: '操作', key: 'op', width: 190, fixed: 'right',
      render: (_: unknown, r: HistoryExamSummary) => (
        <Space size={8}>
          {r.hasHistorySubject ? <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(withScope(`/exams/${encodeURIComponent(r.id)}`))}>查看分析</Button> : null}
          <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(withScope(`/exams/${encodeURIComponent(r.id)}`, { tab: 'data' }))}>补数据</Button>
        </Space>
      )
    }
  ];

  return (
    <div data-testid="exams-page">
      <V2PageHeader
        title="历史考试"
        description={<>按真实考试日期从新到旧；当前班级：{scope.className}。所有指标仅按历史学科计算。</>}
        actions={
          <>
            <Button type="primary" data-testid="exams-import-btn" onClick={() => navigate(withScope('/exams/import'))}>导入新考试</Button>
            <Button onClick={() => setCreateOpen(true)}>创建空考试</Button>
          </>
        }
      />
      {scope.resetNotice ? <Alert type="info" showIcon message={scope.resetNotice} style={{ marginBottom: 12 }} /> : null}
      {listQ.error ? <ErrorNotice error={listQ.error} onRetry={() => void listQ.refetch()} /> : null}
      <SectionCard
        title={<span>共 {filtered.length} 场考试</span>}
        extra={<Input.Search allowClear placeholder="搜索考试名称或日期" style={{ width: 240 }} value={search} onChange={(e) => setSearch(e.target.value)} aria-label="搜索历史考试" />}
        bodyStyle={{ padding: 0 }}
      >
        {listQ.isLoading ? <LoadingBlock /> : filtered.length === 0 ? (
          <EmptyState
            testId="exams-empty"
            title={search ? '没有匹配的历史考试' : '还没有历史考试'}
            description={search ? '可以清空搜索条件查看全部考试。' : '导入一份历史成绩单即可建立考试并直接进入分析；不需要先去其它页面建班建考。'}
            primaryText={search ? undefined : '导入历史成绩'}
            primaryAction={search ? undefined : () => navigate(withScope('/exams/import'))}
          />
        ) : (
          <Table
            rowKey="id"
            size="small"
            dataSource={filtered}
            columns={columns}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            scroll={{ x: 'max-content' }}
            onRow={(r) => ({ onDoubleClick: () => { if (r.hasHistorySubject) navigate(withScope(`/exams/${encodeURIComponent(r.id)}`)); } })}
          />
        )}
      </SectionCard>

      <Modal
        title="创建空历史考试"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void submitCreate()}
        confirmLoading={creating}
        okText="创建并补充数据"
        cancelText="取消"
        destroyOnHidden
      >
        <Form form={form} layout="vertical" initialValues={{ examDate: dayjs(), maxPoints: undefined }}>
          <Form.Item name="name" label="考试名称" rules={[{ required: true, message: '请填写考试名称' }, { max: 160 }]}>
            <Input placeholder="例如：高二历史 12 月月考" data-testid="create-exam-name" />
          </Form.Item>
          <Form.Item name="examDate" label="考试日期" rules={[{ required: true, message: '请选择考试日期' }]}>
            <DatePicker style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="maxPoints" label="历史满分（可选）" extra="不确定可留空：成绩保留原始分，确认满分前不计算得分率与进退步。">
            <InputNumber min={1} max={300} precision={0} style={{ width: '100%' }} placeholder="例如 100" />
          </Form.Item>
        </Form>
        <div style={{ fontSize: 12, color: tokens.color.textMuted }}>只创建历史单科考试；不会自动生成其它学科。</div>
      </Modal>
    </div>
  );
}
