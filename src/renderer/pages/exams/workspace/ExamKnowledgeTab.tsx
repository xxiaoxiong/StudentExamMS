import React, { useMemo } from 'react';
import { Button, Table, Tag } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { callApi } from '../../../api';
import { EmptyState, ErrorNotice, LoadingBlock, Pill, SectionCard, formatScore } from '../../../components/history-ui';
import { tokens } from '../../../theme/tokens';

export function ExamKnowledgeTab(props: {
  examId: string;
  classId: string | null;
  overview: any;
  onGoQuestions: () => void;
  onOpenResources: () => void;
}) {
  const qaQ = useQuery({
    queryKey: ['history', 'questions', props.examId, props.classId],
    queryFn: () => callApi<any>(() => window.studyAPI.questions.historyAnalysis({ examId: props.examId, classId: props.classId || undefined, page: 1, pageSize: 200 }))
  });

  const items: any[] = qaQ.data?.items || [];
  const confirmed = useMemo(() => {
    const map = new Map<string, { tagId: string; label: string; code: string; namespace: string; questionCount: number; maxU: number; sumPointsU: number; lossU: number; questions: string[] }>();
    for (const q of items) {
      for (const t of (q.tags || [])) {
        if (t.status !== 'CONFIRMED' || t.namespace === 'QUESTION_TYPE') continue;
        const key = `${t.tagId || t.tag_id}:${t.namespace}`;
        const entry = map.get(key) || { tagId: t.tagId || t.tag_id, label: t.label || t.code, code: t.code, namespace: t.namespace, questionCount: 0, maxU: 0, sumPointsU: 0, lossU: 0, questions: [] as string[] };
        entry.questionCount += 1;
        entry.maxU += Number(q.sumMaxU || 0);
        entry.sumPointsU += Number(q.sumPointsU || 0);
        entry.lossU += Number(q.lossU || 0);
        entry.questions.push(q.displayNumber);
        map.set(key, entry);
      }
    }
    return [...map.values()].map((e) => ({ ...e, rate: e.maxU > 0 ? (e.sumPointsU / e.maxU) * 100 : null }))
      .sort((a, b) => b.lossU - a.lossU);
  }, [items]);

  const proposed = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ label: string; code: string; namespace: string; question: string }> = [];
    for (const q of items) {
      for (const t of (q.tags || [])) {
        if (t.status !== 'PROPOSED') continue;
        const key = `${t.tagId || t.tag_id}:${t.namespace}:${q.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ label: t.label || t.code, code: t.code, namespace: t.namespace, question: q.displayNumber });
      }
    }
    return list;
  }, [items]);

  const priority = useMemo(() => items
    .filter((q) => Number(q.lossU || 0) > 0)
    .slice()
    .sort((a, b) => Number(b.lossU || 0) - Number(a.lossU || 0))
    .slice(0, 3), [items]);

  if (qaQ.isLoading) return <LoadingBlock />;
  if (qaQ.error) return <ErrorNotice error={qaQ.error} onRetry={() => void qaQ.refetch()} />;

  if (!items.length) {
    return (
      <EmptyState
        testId="exam-knowledge-empty"
        title="还没有逐题与标签数据"
        description="先补充历史逐题数据并确认题型/知识标签，系统才会按主题查看得分与失分证据；未确认的标签不会进入正式统计。"
        primaryText="去题目分析"
        primaryAction={props.onGoQuestions}
      />
    );
  }

  const columns: any[] = [
    { title: '标签', key: 'label', render: (_: unknown, r: any) => <span><strong>{r.label}</strong> <span style={{ color: tokens.color.textMuted, fontSize: 12 }}>{r.code}</span></span> },
    { title: '类型', key: 'ns', width: 90, render: (_: unknown, r: any) => <Pill tone="info">{r.namespace === 'KNOWLEDGE' ? '知识点' : r.namespace === 'SKILL' ? '学科能力' : '考查维度'}</Pill> },
    { title: '覆盖题目', key: 'q', width: 130, render: (_: unknown, r: any) => `${r.questionCount} 题（${r.questions.join('、')}）` },
    { title: '加权得分率', key: 'rate', width: 120, render: (_: unknown, r: any) => (r.rate === null ? '—' : `${formatScore(r.rate, 1)}%`) },
    { title: '相关失分合计', key: 'loss', width: 120, render: (_: unknown, r: any) => formatScore(r.lossU / 10000, 1) }
  ];

  return (
    <div data-testid="exam-tab-knowledge">
      <SectionCard
        title="讲评优先级建议（基于失分贡献）"
        extra={<span style={{ fontSize: 12, color: tokens.color.textMuted }}>仅为排序建议，不替代教师判断</span>}
        style={{ marginBottom: 12 }}
      >
        {priority.length === 0 ? (
          <div style={{ color: tokens.color.textMuted, fontSize: 13 }}>暂无可计算失分贡献的题目。</div>
        ) : (
          <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 2 }}>
            {priority.map((q) => (
              <li key={q.id}>
                <strong>{q.displayNumber}</strong>：满分 {formatScore(Number(q.maxU || 0) / 10000, 1)}，平均得分率 {q.scoreRate !== null ? `${formatScore(Number(q.scoreRate), 1)}%` : '—'}，班级失分合计 {formatScore(Number(q.lossU || 0) / 10000, 1)}。
                <Button type="link" size="small" onClick={props.onGoQuestions}>查看证据</Button>
              </li>
            ))}
          </ol>
        )}
        <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 8 }}>历史学科常见分析维度（时间线/时序、史料解释、因果与比较、材料分析、论证）可作为可配置教学组织模板，在“设置 → 历史教学资料”中维护；系统不会自动断言学生能力或意图。</div>
      </SectionCard>

      <SectionCard
        title="已确认知识/维度覆盖与表现"
        extra={<Button size="small" type="link" onClick={props.onOpenResources}>管理历史教学资料</Button>}
        style={{ marginBottom: 12 }}
      >
        {confirmed.length === 0 ? (
          <div style={{ color: tokens.color.textMuted, fontSize: 13, lineHeight: 1.8 }}>
            还没有已确认的知识点/考查维度标签。只有教师确认的标签才进入正式统计，且标签覆盖不足时只显示“待验证”，不输出掌握概率。
            <div style={{ marginTop: 8 }}><Button size="small" onClick={props.onGoQuestions}>去题目分析确认标签</Button></div>
          </div>
        ) : (
          <Table rowKey={(r: any) => `${r.tagId}-${r.namespace}`} size="small" pagination={false} dataSource={confirmed} columns={columns} scroll={{ x: 'max-content' }} />
        )}
        {confirmed.some((c) => c.questionCount < 2) ? <div style={{ fontSize: 12, color: tokens.color.warning, marginTop: 8 }}>有标签仅覆盖 1 题：样本不足，结论待验证，不推断稳定掌握程度。</div> : null}
      </SectionCard>

      <SectionCard title={`待确认标签建议（${proposed.length} 项，不计入正式统计）`}>
        {proposed.length === 0 ? (
          <div style={{ color: tokens.color.textMuted, fontSize: 13 }}>暂无待确认建议。</div>
        ) : (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {proposed.map((p, i) => (
              <Tag key={i} color="orange" style={{ padding: '2px 8px' }}>{p.question} · {p.label}（{p.namespace === 'KNOWLEDGE' ? '知识' : p.namespace}）</Tag>
            ))}
          </div>
        )}
        <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 8 }}>在“题目分析”展开题目可确认题型与知识标签；AI 生成的建议只会写为待确认（PROPOSED）。</div>
      </SectionCard>
    </div>
  );
}
