import React, { useMemo, useState } from 'react';
import { Button, Select, Space, Table, Tag, message } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { callApi, newWriteGuard } from '../../../api';
import { SourceDrawer } from '../../../components/common';
import { EmptyState, ErrorNotice, LoadingBlock, Pill, SectionCard, formatScore } from '../../../components/history-ui';
import { tokens } from '../../../theme/tokens';
import type { HistoryExamOverviewDTO } from '../../../../shared/history-domain';

export function ExamQuestionsTab(props: {
  examId: string;
  classId: string | null;
  overview: HistoryExamOverviewDTO & Record<string, any>;
  onImportQuestions: () => void;
}) {
  const queryClient = useQueryClient();
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);
  const [savingQ, setSavingQ] = useState<string | null>(null);
  const [typeDraft, setTypeDraft] = useState<Record<string, string>>({});
  const [knowledgeDraft, setKnowledgeDraft] = useState<Record<string, string[]>>({});

  const qaQ = useQuery({
    queryKey: ['history', 'questions', props.examId, props.classId],
    queryFn: () => callApi<any>(() => window.studyAPI.questions.historyAnalysis({ examId: props.examId, classId: props.classId || undefined, page: 1, pageSize: 200 }))
  });
  const catalogQ = useQuery({
    queryKey: ['knowledge', 'catalog', 'history'],
    queryFn: () => callApi<any>(() => window.studyAPI.knowledge.catalog({ subjectCode: 'history' }))
  });

  const catalog = useMemo(() => Array.isArray(catalogQ.data) ? catalogQ.data : (catalogQ.data?.items || []), [catalogQ.data]);
  const typeTags = useMemo(() => catalog.filter((t: any) => t.namespace === 'QUESTION_TYPE' && t.active !== false), [catalog]);
  const knowledgeTags = useMemo(() => catalog.filter((t: any) => t.namespace === 'KNOWLEDGE' && t.active !== false), [catalog]);

  const items: any[] = useMemo(() => {
    const list = (qaQ.data?.items || []) as any[];
    return list.slice().sort((a, b) => Number(b.lossU ?? -1) - Number(a.lossU ?? -1));
  }, [qaQ.data]);
  const totalLossU = useMemo(() => items.reduce((s, it) => s + Math.max(0, Number(it.lossU || 0)), 0), [items]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['history', 'questions', props.examId] });
    await queryClient.invalidateQueries({ queryKey: ['history', 'examOverview', props.examId] });
  };

  const confirmType = async (q: any) => {
    const tagId = typeDraft[q.id] || (q.tags || []).find((t: any) => t.namespace === 'QUESTION_TYPE' && t.status === 'CONFIRMED' && t.role === 'PRIMARY')?.tagId;
    if (!tagId) { message.warning('请先选择题型'); return; }
    setSavingQ(q.id);
    try {
      await callApi(() => window.studyAPI.questions.setType({ questionId: q.id, tagId, guard: newWriteGuard('确认历史题型') }));
      message.success(`已确认 ${q.displayNumber} 的题型`);
      await refresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally { setSavingQ(null); }
  };

  const confirmKnowledge = async (q: any) => {
    const tagIds = knowledgeDraft[q.id] || (q.tags || []).filter((t: any) => t.namespace === 'KNOWLEDGE' && t.status === 'CONFIRMED').map((t: any) => t.tagId || t.tag_id).filter(Boolean);
    if (!tagIds.length) { message.warning('请先选择知识标签'); return; }
    setSavingQ(q.id);
    try {
      const guard = await newWriteGuard('确认历史知识标签');
      await callApi(() => window.studyAPI.knowledge.map({ questionId: q.id, tagIds, status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY', guard }));
      message.success(`已确认 ${q.displayNumber} 的知识标签`);
      await refresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally { setSavingQ(null); }
  };

  if (qaQ.isLoading) return <LoadingBlock />;
  if (qaQ.error) return <ErrorNotice error={qaQ.error} onRetry={() => void qaQ.refetch()} />;
  const total = Number(qaQ.data?.total || 0);
  if (!total && !props.overview.practice.questionCount) {
    return (
      <EmptyState
        testId="exam-questions-empty"
        title="本场暂无历史逐题数据"
        description="补充历史逐题分析表后，可按题目查看有效样本、平均得分率、班级失分贡献与来源；官方历史原始分不会被覆盖。没有现成文件？点击下方按钮进入后可下载“历史逐题分析表模板”，按模板逐行填写再上传。"
        primaryText="下载模板并补充历史逐题数据"
        primaryAction={props.onImportQuestions}
      />
    );
  }

  const columns: any[] = [
    { title: '题号', dataIndex: 'displayNumber', width: 96, render: (v: string) => <strong>{v}</strong> },
    {
      title: '题型', key: 'type', width: 150,
      render: (_: unknown, r: any) => {
        const confirmed = (r.tags || []).find((t: any) => t.namespace === 'QUESTION_TYPE' && t.status === 'CONFIRMED' && t.role === 'PRIMARY');
        return confirmed ? <Tag color="blue" style={{ marginInlineEnd: 0 }}>{confirmed.label || confirmed.code}</Tag> : <Pill tone="neutral">题型未确认</Pill>;
      }
    },
    { title: '满分', key: 'max', width: 84, render: (_: unknown, r: any) => (r.maxU ? formatScore(Number(r.maxU) / 10000, 1) : '—') },
    { title: '有效样本', key: 'valid', width: 110, render: (_: unknown, r: any) => `${r.validCount} / ${r.expectedParticipantCount ?? '—'}` },
    { title: '平均得分', key: 'mean', width: 100, render: (_: unknown, r: any) => (r.meanU !== null && r.meanU !== undefined ? formatScore(Number(r.meanU) / 10000, 2) : '—') },
    { title: '平均得分率', key: 'rate', width: 110, render: (_: unknown, r: any) => (r.scoreRate !== null && r.scoreRate !== undefined ? `${formatScore(Number(r.scoreRate), 1)}%` : '—') },
    {
      title: '班级失分合计', key: 'loss', width: 120,
      render: (_: unknown, r: any) => (r.lossU !== null && r.lossU !== undefined ? formatScore(Number(r.lossU) / 10000, 1) : '—')
    },
    {
      title: '失分贡献', key: 'share', width: 130,
      sorter: (a: any, b: any) => Number(a.lossU || 0) - Number(b.lossU || 0),
      defaultSortOrder: 'descend' as const,
      render: (_: unknown, r: any) => {
        const loss = Math.max(0, Number(r.lossU || 0));
        const share = totalLossU > 0 ? (loss / totalLossU) * 100 : null;
        return share === null ? '—' : <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: share >= 15 ? tokens.color.danger : tokens.color.text }}>{share.toFixed(1)}%</span>;
      }
    },
    { title: '核对', key: 'v', width: 90, render: (_: unknown, r: any) => r.verificationState === 'VERIFIED' ? <Pill tone="ok">已核对</Pill> : r.verificationState === 'UNVERIFIED' ? <Pill tone="warn">未核对</Pill> : <Pill tone="neutral">无数据</Pill> }
  ];

  return (
    <div data-testid="exam-tab-questions">
      <SectionCard
        title={`历史逐题分析（${total} 题，按班级失分贡献排序）`}
        extra={(
          <Space size={8}>
            <span
              title={qaQ.data?.questionScopeDescription || ''}
              style={{ fontSize: 12, color: tokens.color.textMuted, display: 'inline-block', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', verticalAlign: 'bottom' }}
            >
              {qaQ.data?.questionScopeDescription || ''}
            </span>
            <Button size="small" onClick={props.onImportQuestions}>补充逐题数据</Button>
          </Space>
        )}
        bodyStyle={{ padding: 0 }}
      >
        <Table
          rowKey="id"
          size="small"
          dataSource={items}
          columns={columns}
          pagination={{ pageSize: 50, hideOnSinglePage: true }}
          scroll={{ x: 'max-content' }}
          expandable={{
            expandedRowRender: (r: any) => (
              <div style={{ padding: '4px 8px', display: 'grid', gap: 10 }}>
                <div style={{ fontSize: 12, color: tokens.color.textSecondary }}>
                  未满分 {r.nonFullCount ?? 0} 人；缺考 {r.absentCount ?? 0} 人；未选考 {r.notSelectedCount ?? 0} 人；未核对 {r.unverifiedCount ?? 0} 条；失分计算口径：满分 × 有效样本 − 有效得分合计（不重复计分）。
                </div>
                {(r.tags || []).length ? (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {(r.tags || []).map((t: any) => (
                      <Tag key={t.id || `${t.tagId}-${t.status}`} color={t.status === 'CONFIRMED' ? 'green' : t.status === 'PROPOSED' ? 'orange' : 'default'}>
                        {t.namespace === 'KNOWLEDGE' ? '知识' : t.namespace === 'SKILL' ? '能力' : '题型'}：{t.label || t.code}（{t.status === 'CONFIRMED' ? '已确认' : t.status === 'PROPOSED' ? '待确认建议' : '已拒绝'}）
                      </Tag>
                    ))}
                  </div>
                ) : <div style={{ fontSize: 12, color: tokens.color.textMuted }}>暂无标签。</div>}
                <Space wrap size={10}>
                  <span style={{ fontSize: 12 }}>确认题型：</span>
                  <Select
                    size="small"
                    style={{ width: 180 }}
                    placeholder="选择题型"
                    value={typeDraft[r.id]}
                    onChange={(v) => setTypeDraft((d) => ({ ...d, [r.id]: v }))}
                    options={typeTags.map((t: any) => ({ value: t.id, label: t.label || t.code }))}
                  />
                  <Button size="small" loading={savingQ === r.id} onClick={() => void confirmType(r)}>确认题型</Button>
                  <span style={{ fontSize: 12, marginLeft: 8 }}>确认知识标签：</span>
                  <Select
                    size="small"
                    mode="multiple"
                    style={{ minWidth: 220 }}
                    placeholder="选择知识标签（可多选）"
                    value={knowledgeDraft[r.id] || (r.tags || []).filter((t: any) => t.namespace === 'KNOWLEDGE' && t.status === 'CONFIRMED').map((t: any) => t.tagId || t.tag_id)}
                    onChange={(v) => setKnowledgeDraft((d) => ({ ...d, [r.id]: v }))}
                    options={knowledgeTags.map((t: any) => ({ value: t.id, label: t.label || t.code }))}
                  />
                  <Button size="small" loading={savingQ === r.id} onClick={() => void confirmKnowledge(r)}>确认知识标签</Button>
                  {(r.sourceRefIds || []).slice(0, 1).map((sid: string) => (
                    <Button key={sid} size="small" type="link" onClick={() => setSourceRefId(sid)}>查看来源</Button>
                  ))}
                </Space>
                {(typeTags.length === 0 || knowledgeTags.length === 0) ? (
                  <div style={{ fontSize: 12, color: tokens.color.textMuted }}>标签目录为空？可在“设置 → 历史教学资料”添加历史题型与知识标签（含历史学科维度模板）。</div>
                ) : null}
              </div>
            )
          }}
        />
      </SectionCard>
      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
    </div>
  );
}
