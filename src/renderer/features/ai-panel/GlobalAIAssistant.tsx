import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Checkbox, Collapse, Divider, Drawer, Input, List, Modal, Select, Space, Spin, Switch, Tag, Tooltip, Typography } from 'antd';
import {
  BulbOutlined, CloseOutlined, DeleteOutlined, DownOutlined, HistoryOutlined, InfoCircleOutlined, PlusOutlined, RobotOutlined,
  SendOutlined, StopOutlined, LockOutlined, UnlockOutlined, DatabaseOutlined, RightOutlined
} from '@ant-design/icons';
import type { AIResult, AIRunEvent, AnswerBlock, EvidenceCard, EvidenceDetail, PageContext, AIRequest } from '../../../shared/contracts/ai';
import { callApi, friendlyError } from '../../api';
import { useContextStore } from '../../stores/context';
import { formatDateTime, statusLabel } from '../../utils/format';

export interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  pending?: boolean;
  runId?: string;
  clientRequestId?: string;
  dataRevision?: number;
  usage?: { promptTokens: number; completionTokens: number };
  stateLabel?: string;
  state?: string;
  source?: 'MODEL' | 'LOCAL_DETERMINISTIC';
  blocks: AnswerBlock[];
  streamedBlocks?: AnswerBlock[];
  cards: EvidenceCard[];
  toolLogs?: Array<{ tool: string; message: string; state: string }>;
  warnings: string[];
  error?: { code: string; message: string };
  clarification?: { token: string; options: Array<{ alias: string; label: string; kind: string }> };
  consent?: { token: string; categories: string[]; scopeSummary: string; targetHost: string; checked: string[] };
  finalStatus?: string;
  originalQuestion?: string;
}

export const CATEGORY_LABELS: Record<string, string> = {
  QUESTION_TEXT: '脱敏后的问题文本（替换已知姓名/编号）',
  AGGREGATE: '班级/群体聚合统计（小样本群体自动抑制）',
  INDIVIDUAL_DETAIL: '个人成绩/排名明细（仅以本 run 匿名别名发送，需单独许可）'
};

// V2 history-only suggestion prompts: context-aware, never mention other subjects or total scores.
const HISTORY_EXAMPLES_STUDENT = [
  '查看他的历史成绩和趋势',
  '他哪道题失分最多？',
  '他的跟进记录有哪些？',
  '根据当前证据生成一份跟进草稿'
];
const HISTORY_EXAMPLES_EXAM = [
  '这次班级主要失分在哪里？',
  '这次历史均分是多少，实际参加多少人？',
  '最难的题是哪几道',
  '这次历史前5名是谁',
  '分析这次考试，给一份教学讲评草稿'
];
const HISTORY_EXAMPLES_EMPTY = [
  '工作区数据总览',
  '最近一次考试整体情况',
  '如何导入一份历史成绩单？'
];

const TOOL_BUSINESS_LABELS: Record<string, string> = {
  resolve_entities: '正在核对对象身份',
  get_exam_catalog: '正在核对历史考试目录',
  get_student_profile: '正在读取学生历史档案',
  get_student_trend: '正在查看学生历史趋势',
  compare_exams: '正在对比两次历史考试',
  get_class_statistics: '正在汇总班级历史统计',
  compare_cohorts: '正在核对同口径群体比较',
  get_question_analysis: '正在汇总历史失分题',
  get_type_trend: '正在查看历史题型表现',
  get_attention_signals: '正在复核待关注学生',
  get_followup_summary: '正在查看教学跟进',
  get_data_quality: '正在检查历史数据缺口',
  get_evidence_details: '正在核对证据详情',
  get_knowledge_trend: '正在查看历史知识点覆盖',
  local_workspace_overview: '正在汇总工作区数据',
  local_list_classes: '正在读取班级列表',
  local_list_students: '正在读取学生名单',
  local_get_exam_detail: '正在汇总考试整体情况',
  local_get_class_ranking: '正在计算成绩排名',
  local_get_question_catalog: '正在分析逐题得分',
  local_get_absentees: '正在核对缺考与未选考名单',
  local_get_knowledge_catalog: '正在读取知识点/题型标签',
  local_get_followup_details: '正在读取教学跟进记录',
  local_get_report_history: '正在读取报告导出记录',
  local_get_import_history: '正在读取导入批次记录',
  local_search: '正在检索全部数据',
  get_workspace_overview: '正在汇总工作区数据',
  list_directory: '正在读取目录列表',
  get_exam_overview: '正在汇总考试整体情况',
  get_class_ranking: '正在计算成绩排名',
  get_question_catalog: '正在分析逐题得分',
  list_absentees: '正在核对缺考与未选考名单',
  get_followup_records: '正在读取教学跟进记录',
  search_workspace: '正在检索工作区记录',
  get_operation_history: '正在读取报告与导入记录'
};

export function eventReducer(entry: ChatEntry, ev: AIRunEvent): ChatEntry {
  const next = { ...entry, cards: [...entry.cards], warnings: [...entry.warnings], toolLogs: [...(entry.toolLogs || [])] };
  switch (ev.type) {
    case 'STATE': {
      next.state = ev.state;
      const labels: Record<string, string> = {
        VALIDATING_SCOPE: '正在核对对象与范围', NEEDS_CLARIFICATION: '等待确认对象', NEEDS_CONSENT: '等待出站数据授权',
        PLANNING: '正在规划受控查询', QUERYING: '正在查询业务数据', INTERPRETING: '正在整理结果',
        VALIDATING_ANSWER: '正在核验事实与引用', COMPLETE: '已完成', PARTIAL: '部分完成（含限制说明）',
        CANCELLED: '已取消', FAILED: '未完成'
      };
      next.stateLabel = ev.message || labels[ev.state] || ev.state;
      break;
    }
    case 'TOOL_PROGRESS':
      next.toolLogs = [...(next.toolLogs || []), { tool: TOOL_BUSINESS_LABELS[ev.tool] || '正在查询本地数据', message: ev.message, state: ev.state }].slice(-30);
      next.stateLabel = TOOL_BUSINESS_LABELS[ev.tool] || '正在查询本地数据';
      break;
    case 'EVIDENCE':
      if (!next.cards.some((c) => c.evidenceId === ev.card.evidenceId)) next.cards.push(ev.card);
      break;
    case 'ANSWER_BLOCK':
      next.streamedBlocks = [...(next.streamedBlocks || []), ev.block];
      break;
    case 'WARNING':
      if (ev.message && !next.warnings.includes(ev.message)) next.warnings.push(ev.message);
      break;
    case 'CLARIFICATION':
      next.clarification = { token: ev.clarificationToken, options: ev.options };
      next.pending = true;
      next.stateLabel = '请确认具体对象';
      break;
    case 'CONSENT_REQUIRED': {
      // Privacy by default: individual details are NOT pre-checked.
      const defaultChecked = ev.categories.filter((c) => c !== 'INDIVIDUAL_DETAIL');
      next.consent = { token: ev.consentToken, categories: ev.categories, scopeSummary: ev.scopeSummary, targetHost: ev.targetHost, checked: defaultChecked };
      next.pending = true;
      next.stateLabel = '等待出站范围确认（当前未发送任何数据）';
      break;
    }
    case 'ERROR':
      next.error = { code: ev.code, message: ev.message };
      next.pending = false;
      next.stateLabel = '未完成';
      break;
    case 'DONE': {
      const r: AIResult = ev.result;
      next.pending = false;
      next.runId = r.runId;
      next.dataRevision = r.dataRevision;
      next.usage = r.usage;
      next.state = r.state || (r.status === 'COMPLETE' ? 'COMPLETE' : r.status);
      next.stateLabel = r.state === 'CANCELLED'
        ? '已取消'
        : r.status === 'COMPLETE'
          ? '已完成'
          : r.status === 'PARTIAL'
            ? '已完成（含限制或部分结果）'
            : r.status === 'CLARIFICATION'
              ? '需要补充信息'
              : r.answerBlocks?.some((b) => b.type === 'fact-table')
                ? '已给出本地结果'
                : '未完成';
      const rawBlocks = r.answerBlocks?.length ? r.answerBlocks : (entry.streamedBlocks || []);
      const seenBlocks = new Set<string>();
      next.blocks = rawBlocks.filter((b) => {
        const key = `${b.type}|${b.title || ''}|${b.content || ''}`;
        if (seenBlocks.has(key)) return false;
        seenBlocks.add(key);
        return true;
      });
      const merged = [...next.cards, ...(r.evidenceCards || [])];
      const dedup = new Map<string, EvidenceCard>();
      for (const c of merged) if (!dedup.has(c.evidenceId)) dedup.set(c.evidenceId, c);
      next.cards = [...dedup.values()];
      next.source = r.source;
      next.finalStatus = r.status;
      next.clarification = undefined;
      next.consent = undefined;
      if (r.errorMessage) next.error = { code: r.errorCode || 'MODEL_PROTOCOL_ERROR', message: r.errorMessage };
      break;
    }
  }
  return next;
}

const METRIC_LABEL_CN: Record<string, string> = {
  POINTS: '分数', SCORE_RATE: '得分率', RANK: '名次', MEAN: '均分', QUESTION_LOSS: '失分'
};

export function EvidenceCardView({ card, onOpenDetail }: { card: EvidenceCard; onOpenDetail: (c: EvidenceCard) => void }) {
  const navigate = useNavigate();
  const jump = () => {
    const a = card.localAction;
    if (!a) return;
    const scopeExamId = card.scope?.examIds?.[0] || '';
    if (a.kind === 'OPEN_STUDENT') navigate(`/students/${encodeURIComponent(a.entityId)}`);
    else if (a.kind === 'OPEN_EXAM') navigate(a.entityId ? `/exams/${encodeURIComponent(a.entityId)}` : '/exams');
    else if (a.kind === 'OPEN_COMPARE') navigate(a.entityId ? `/exams/${encodeURIComponent(a.entityId)}?tab=students` : '/exams');
    else if (a.kind === 'OPEN_QUESTION') {
      const examId = scopeExamId;
      navigate(examId ? `/exams/${encodeURIComponent(examId)}?tab=questions` : '/exams');
    } else navigate('/exams');
  };
  const previewVals = (card.values || []).slice(0, 3);
  const hasTablePreview = Boolean(card.previewRows?.length && card.previewColumns?.length);
  return (
    <div style={{ border: '1px solid #e2e8f0', borderRadius: 6, padding: '8px 10px', background: '#fbfdff', marginBottom: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 12, color: '#133a5e' }}>{card.label}</strong>
        <Space size={4}>
          <Tag style={{ fontSize: 11, marginInlineEnd: 0 }}>R{card.dataRevision}</Tag>
          {card.localAction ? (
            <Button size="small" type="link" style={{ padding: 0, fontSize: 12 }} onClick={jump} data-testid="evidence-card-jump">
              {card.localAction.kind === 'OPEN_EXAM' && !card.localAction.entityId ? '去考试页' : '下钻'} <RightOutlined style={{ fontSize: 10 }} />
            </Button>
          ) : null}
          <Button size="small" type="link" style={{ padding: 0, fontSize: 12 }} onClick={() => onOpenDetail(card)} data-testid="evidence-card-detail-btn">详情</Button>
        </Space>
      </div>
      <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>{card.querySummary}</div>
      {hasTablePreview ? (
        <div style={{ marginTop: 6, overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 11.5 }} data-testid="evidence-card-preview">
            <thead>
              <tr>
                {card.previewColumns!.slice(0, 4).map((c) => (
                  <th key={c} style={{ background: '#f1f5f9', border: '1px solid #e8eef5', padding: '3px 6px', textAlign: 'left', fontWeight: 600, color: '#475569', whiteSpace: 'nowrap' }}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {card.previewRows!.slice(0, 2).map((r, i) => (
                <tr key={i}>
                  {card.previewColumns!.slice(0, 4).map((c) => (
                    <td key={c} style={{ border: '1px solid #eef2f6', padding: '3px 6px', color: '#334155', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {r[c] === null || r[c] === undefined || r[c] === '' ? '—' : String(r[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : previewVals.length > 0 ? (
        <div style={{ fontSize: 12, marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {previewVals.map((v, i) => (
            <span key={i} style={{ fontVariantNumeric: 'tabular-nums', color: '#334155' }}>
              {METRIC_LABEL_CN[String(v.metric)] || String(v.metric)} {v.value === null || v.value === undefined ? '—' : Number(v.value.toFixed(v.precision ?? 1))}{v.unit === 'percent' ? '%' : v.unit === 'point' ? '分' : v.unit === 'rank' ? '名' : ''}
            </span>
          ))}
        </div>
      ) : (
        <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>本地检索记录 · 点击“详情”查看完整结果与来源</div>
      )}
      <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
        {card.sourceRefs?.length ? `来源引用 ${card.sourceRefs.length} 处（详情可查文件与位置）` : '本地业务库直接检索 · 详情可查看来源说明'}
      </div>
    </div>
  );
}

const SOURCE_KIND_CN: Record<string, string> = {
  DIRECT_CELL: '直接单元格', RULE_DERIVED: '规则推导', MANUAL: '人工录入', COMPUTED: '计算汇总'
};

const SUMMARY_LABEL_CN: Record<string, string> = {
  totalCount: '总计', validCount: '有效人数', participantCount: '参考人数', subjectCount: '科目数',
  questionCount: '题目数', absentCount: '缺考人数', hitCount: '命中数', baselineExamName: '基线考试', currentExamName: '本次考试',
  examName: '考试', className: '班级', populationMode: '统计口径', metricName: '指标'
};

/**
 * Shared evidence detail modal: fetches full persisted rows + Chinese fact table + source locations
 * from ai.getEvidence (works for both live messages and reopened historical sessions, even without runId).
 */
export function EvidenceDetailModal({ target, onClose }: { target: { card: EvidenceCard; runId?: string } | null; onClose: () => void }) {
  const [detail, setDetail] = useState<EvidenceDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setLoadError(null);
    if (!target) return;
    setLoading(true);
    const params = target.runId ? { runId: target.runId, evidenceId: target.card.evidenceId } : { evidenceId: target.card.evidenceId };
    callApi<EvidenceDetail>(() => window.studyAPI.ai.getEvidence(params))
      .then((r) => { if (alive) setDetail(r); })
      .catch((err) => { if (alive) setLoadError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [target]);

  const table = detail?.factTable && detail.factTable.type === 'fact-table' ? detail.factTable : null;
  const tColumns = table?.columns?.length ? table.columns : (table?.rows?.[0] ? Object.keys(table.rows[0]) : []);
  const tRows = (table?.rows || []).slice(0, 50);
  const totalRows = detail ? detail.totalCount : (target?.card.totalCount ?? target?.card.rowCount);
  const rowCount = detail ? detail.rowCount : target?.card.rowCount;
  const summaryEntries = detail?.summary
    ? Object.entries(detail.summary).filter(([k, v]) => SUMMARY_LABEL_CN[k] && (typeof v === 'string' || typeof v === 'number') && v !== '').slice(0, 10)
    : [];

  return (
    <Modal
      title="证据卡核查详情（本地视图）"
      open={Boolean(target)}
      onCancel={onClose}
      width={860}
      footer={<Button onClick={onClose}>关闭</Button>}
      data-testid="evidence-detail-modal"
    >
      {target ? (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
            <Typography.Text strong style={{ fontSize: 14 }}>{detail?.label || target.card.label}</Typography.Text>
            <Tag style={{ marginInlineEnd: 0 }}>数据版本 R{detail?.dataRevision ?? target.card.dataRevision}</Tag>
            {totalRows !== undefined ? <span style={{ fontSize: 12, color: '#64748b' }}>本次返回 {rowCount ?? 0} 条 / 总计 {totalRows} 条记录</span> : null}
          </div>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
            {detail?.querySummary || target.card.querySummary}
          </Typography.Paragraph>
          <Divider style={{ margin: '8px 0' }} />

          {loading ? <div style={{ padding: '14px 0', fontSize: 12, color: '#64748b' }}><Spin size="small" /> 正在从本地持久化证据库读取完整记录…</div> : null}
          {loadError ? (
            <Alert
              type="info" showIcon style={{ marginBottom: 10 }}
              message="未能读取持久化明细，以下展示卡片内已缓存的信息"
              description={`原因：${loadError}（若已清空历史或证据未落库，可重新提问生成新证据）`}
            />
          ) : null}

          <div style={{ fontSize: 12, fontWeight: 600, color: '#334155', margin: '6px 0' }}>已核查结果明细</div>
          {table ? (
            tRows.length > 0 && tColumns.length > 0 ? (
              <div style={{ overflowX: 'auto', maxHeight: 320, overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: 6 }} data-testid="evidence-detail-table">
                <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>
                  <thead>
                    <tr>
                      {tColumns.map((c, i) => (
                        <th key={`${c}-${i}`} style={{ position: 'sticky', top: 0, background: '#f1f5f9', borderBottom: '1px solid #dbe3ee', borderRight: '1px solid #e2e8f0', padding: '5px 8px', textAlign: 'left', whiteSpace: 'nowrap', color: '#1e293b' }}>
                          {table.columns?.[i] || c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {tRows.map((r, ri) => (
                      <tr key={ri}>
                        {tColumns.map((c, ci) => {
                          const colKey = table.columns?.[ci] || c;
                          const val = r[colKey];
                          return (
                            <td key={c} style={{ borderBottom: '1px solid #eef2f6', borderRight: '1px solid #f1f5f9', padding: '5px 8px', whiteSpace: 'nowrap', color: '#334155', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }} title={val === null || val === undefined ? '' : String(val)}>
                              {val === null || val === undefined || val === '' ? '—' : String(val)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {(detail?.rowCount ?? 0) > 50 ? <div style={{ fontSize: 11, color: '#64748b', padding: '4px 8px', background: '#f8fafc' }}>仅展示前 50 条（本次返回 {detail?.rowCount} 条）；上方对话中的事实表同样来自这批本地记录。</div> : null}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: '#64748b', background: '#f8fafc', padding: '10px 12px', borderRadius: 6 }} data-testid="evidence-detail-empty">
                该查询本次返回 0 条匹配记录{totalRows !== undefined ? `（总计 ${totalRows} 条）` : ''}；未匹配到数据，不是显示丢失。
              </div>
            )
          ) : !loading && !loadError ? (
            <div style={{ fontSize: 12, color: '#64748b' }}>正在准备表格…</div>
          ) : null}
          {table?.content ? <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 6 }}>{table.content}</div> : null}

          {summaryEntries.length > 0 ? (
            <div style={{ fontSize: 12, color: '#475569', marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 10 }}>
              {summaryEntries.map(([k, v]) => (
                <span key={k} style={{ background: '#f1f5f9', borderRadius: 4, padding: '2px 8px' }}>{SUMMARY_LABEL_CN[k]}：{String(v)}</span>
              ))}
            </div>
          ) : null}

          <Divider style={{ margin: '10px 0' }} />
          <div style={{ fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 6 }} data-testid="evidence-detail-source">
            数据来源与追溯{detail ? `（来源引用 ${detail.sourceRefCount} 处）` : ''}
          </div>
          {detail && detail.sourceDetails.length > 0 ? (
            <div>
              <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>
                <thead>
                  <tr>
                    {['来源文件', '工作表', '位置', '方式', '说明'].map((h) => (
                      <th key={h} style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', padding: '5px 8px', textAlign: 'left', color: '#475569' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {detail.sourceDetails.map((s) => (
                    <tr key={s.id}>
                      <td style={{ padding: '5px 8px', borderBottom: '1px solid #f1f5f9' }}>{s.fileDisplayName || '—'}</td>
                      <td style={{ padding: '5px 8px', borderBottom: '1px solid #f1f5f9' }}>{s.sheetName || '—'}</td>
                      <td style={{ padding: '5px 8px', borderBottom: '1px solid #f1f5f9' }}>
                        {(() => {
                          const base = s.cellRange || (s.rowNumber ? `第 ${s.rowNumber} 行` : '');
                          const pos = [base, s.columnLabel].filter(Boolean).join(' · ');
                          return pos || '—';
                        })()}
                      </td>
                      <td style={{ padding: '5px 8px', borderBottom: '1px solid #f1f5f9' }}>{SOURCE_KIND_CN[String(s.sourceKind)] || s.sourceKind || '—'}</td>
                      <td style={{ padding: '5px 8px', borderBottom: '1px solid #f1f5f9', color: '#64748b' }}>{s.description ? String(s.description).slice(0, 40) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {detail.sourceRefCount > detail.sourceDetails.length ? (
                <div style={{ fontSize: 11, color: '#64748b', marginTop: 4 }}>仅展示前 {detail.sourceDetails.length} 处来源定位，共 {detail.sourceRefCount} 处引用（通常对应多条成绩/排名的原始单元格）。</div>
              ) : null}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: '#64748b', background: '#f8fafc', borderRadius: 6, padding: '8px 10px', lineHeight: 1.65 }}>
              本条结果由本地业务数据库直接查询/汇总得到（例如考试目录、班级列表、题目统计等），并非只来自某一个 Excel 单元格，因此没有单元格级来源编号；可结合上方查询条件与数据版本 R{detail?.dataRevision ?? target.card.dataRevision} 核对，或在对应考试的「数据」页查看原始导入批次与文件。
            </div>
          )}

          {detail ? (
            <div style={{ marginTop: 10, fontSize: 12, color: '#166534' }} data-testid="evidence-detail-verified">
              ✓ 已从本地持久化证据库核验并读取上述完整记录（非仅模型文本）
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}

export function BlockView({ b }: { b: AnswerBlock }) {
  if (b.type === 'fact-table') {
    const rows = b.rows || [];
    const keys = rows.length ? Object.keys(rows[0]) : [];
    return (
      <div style={{ margin: '8px 0', border: '1px solid #d8e8dc', borderRadius: 6, background: '#fbfffc' }}>
        <div style={{ padding: '6px 10px', background: '#f0f9f2', borderBottom: '1px solid #e0efe4', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <strong style={{ fontSize: 12, color: '#166534' }}>{b.title || '已核查事实'}</strong>
          <Tag color="green" style={{ fontSize: 11, marginInlineEnd: 0 }}>本地证据核验</Tag>
        </div>
        <div style={{ padding: '8px 10px' }}>
          {b.content ? <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', marginBottom: rows.length ? 6 : 0 }}>{b.content}</div> : null}
          {rows.length > 0 && keys.length > 0 ? (
            <div style={{ overflowX: 'auto', maxHeight: 280, overflowY: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>
                <thead><tr>{keys.map((k, i) => <th key={k} style={{ position: 'sticky', top: 0, background: '#f1f5f9', border: '1px solid #e2e8f0', padding: '4px 6px', textAlign: 'left', whiteSpace: 'nowrap' }}>{b.columns?.[i] || k}</th>)}</tr></thead>
                <tbody>
                  {rows.slice(0, 50).map((r, ri) => (
                    <tr key={ri}>{keys.map((k) => <td key={k} style={{ border: '1px solid #eef2f6', padding: '4px 6px', whiteSpace: 'nowrap' }}>{r[k] === null || r[k] === undefined || r[k] === '' ? '—' : String(r[k])}</td>)}</tr>
                  ))}
                </tbody>
              </table>
              {rows.length > 50 ? <div style={{ fontSize: 11, color: '#64748b', marginTop: 4 }}>仅显示前 50 行，共 {rows.length} 行完整结果已纳入本次证据。</div> : null}
            </div>
          ) : null}
        </div>
      </div>
    );
  }
  if (b.type === 'suggestion') {
    return (
      <div data-testid="ai-suggestion-block" style={{ margin: '8px 0', border: '1px solid #dbe7f5', borderLeft: '3px solid #3b82f6', borderRadius: 8, background: '#f9fbff', padding: '8px 12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
          <BulbOutlined style={{ color: '#2563eb', fontSize: 13 }} />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: '#1e3a8a' }}>解释与建议</span>
          <span style={{ fontSize: 10.5, lineHeight: '16px', color: '#1d4ed8', background: '#e8f0fe', border: '1px solid #d3e2fb', borderRadius: 10, padding: '1px 8px', whiteSpace: 'nowrap' }}>待教师核查</span>
          <span style={{ fontSize: 11, color: '#8896a8', marginLeft: 'auto' }}>非事实结论 · 数字以已核查事实为准</span>
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.8, whiteSpace: 'pre-wrap', color: '#334155' }}>{b.content}</div>
      </div>
    );
  }
  if (b.type === 'limitation') {
    if (isModelFailureLimitation(b)) {
      return <CompactFallbackFootnote summary="已用本地检索结果代替模型解释" detail={`${b.title || ''}：${b.content || ''}`} />;
    }
    return (
      <div data-testid="ai-limitation-block" style={{ margin: '6px 0', border: '1px solid #e8edf3', borderLeft: '3px solid #94a3b8', borderRadius: 6, background: '#f8fafc', padding: '7px 10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 2 }}>
          <InfoCircleOutlined style={{ color: '#64748b', fontSize: 12 }} />
          <strong style={{ fontSize: 12, color: '#475569' }}>{b.title || '结果说明'}</strong>
        </div>
        <div style={{ fontSize: 12, color: '#64748b', lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>{b.content}</div>
      </div>
    );
  }
  if (b.type === 'clarification') {
    return <Alert style={{ margin: '6px 0' }} type="info" message={b.content} />;
  }
  return (
    <div style={{ margin: '6px 0', fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
      {b.verification === 'UNVERIFIED' ? <Tag color="orange">未通过核验说明</Tag> : null}
      {b.title ? <div style={{ fontWeight: 600, fontSize: 12.5, color: '#133a5e', marginBottom: 2 }}>{b.title}</div> : null}
      {b.content}
    </div>
  );
}

/** Model-failure fallback limitation blocks duplicate AssistantErrorNotice; keep them out of prominent boxes. */
export function isModelFailureLimitation(b: AnswerBlock): boolean {
  return b.type === 'limitation' && /模型服务未能完成回答|模型响应协议错误/.test(String(b.title || ''));
}

/** Footnote-style low-attention reminder: tiny grey text, click to expand details; no box/border/background. */
function CompactFallbackFootnote({ summary, detail, testId = 'ai-model-fallback-note' }: { summary: string; detail: string; testId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 6, fontSize: 11, lineHeight: 1.5, color: '#a1aab6' }}>
      <span
        role="button"
        tabIndex={0}
        data-testid={testId}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen((v) => !v); } }}
        style={{ cursor: 'pointer', userSelect: 'none' }}
      >
        {summary} · {open ? '收起' : '详情'} <DownOutlined style={{ fontSize: 8, transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform .15s' }} />
      </span>
      {open ? <div style={{ marginTop: 2, color: '#8d97a5', whiteSpace: 'pre-wrap', fontWeight: 400 }}>{detail}</div> : null}
    </div>
  );
}

/** Neutral, deduplicated run notices (e.g. reused duplicate query) — tiny grey footnote text, no box. */
export function AnswerNotices({ warnings }: { warnings: string[] }) {
  const unique = Array.from(new Set((warnings || []).filter(Boolean)));
  if (!unique.length) return null;
  return (
    <div data-testid="ai-answer-notices" style={{ marginTop: 4, fontSize: 11, color: '#a1aab6', lineHeight: 1.5 }}>
      {unique.map((w, i) => <div key={i}>说明：{w}</div>)}
    </div>
  );
}

/**
 * Model/runtime failure footnote: tiny grey inline summary with click-to-expand details, never a box
 * or red banner. Placed at the bottom of a message so the verified answer is read first.
 */
export function AssistantErrorNotice({ error, hasBlocks, hint }: { error: { code: string; message: string }; hasBlocks: boolean; hint?: string }) {
  const [open, setOpen] = useState(false);
  const advice = hint || '可改用本地检索助手，或在“模型设置”检查配置后重试。';
  const summary = hasBlocks ? '已由本地检索助手回答' : '本次回答未完成，可改用本地检索助手';
  return (
    <div
      data-testid="ai-error-soft-note"
      data-has-blocks={hasBlocks ? 'true' : 'false'}
      style={{ marginTop: 6, fontSize: 11, color: '#a1aab6', lineHeight: 1.5 }}
    >
      <span
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen((v) => !v); } }}
        style={{ cursor: 'pointer', userSelect: 'none' }}
      >
        {summary} · {open ? '收起' : '详情'} <DownOutlined style={{ fontSize: 8, transform: open ? 'rotate(0deg)' : 'rotate(-90deg)', transition: 'transform .15s' }} />
      </span>
      {open ? (
        <div data-testid="ai-error-soft-detail" style={{ marginTop: 2, color: '#8d97a5', fontWeight: 400 }}>
          <div>错误代码：{error.code}{error.message ? `；${error.message}` : ''}</div>
          <div>
            {hasBlocks
              ? '已自动降级为本地检索助手基于真实数据给出已核查结果，可直接使用；'
              : '非 AI 功能（导入、统计、导出、备份）仍可正常使用；'}
            {advice}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default function GlobalAIAssistant({ disabledByAppLock }: { disabledByAppLock?: boolean }) {
  const pageContext = useContextStore((s) => s.pageContext);
  const workspaceId = useContextStore((s) => s.workspaceId);
  const currentRevision = useContextStore((s) => s.dataRevision);

  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [profiles, setProfiles] = useState<any[]>([]);
  const [profileId, setProfileId] = useState<string>(() => {
    try { return localStorage.getItem('studytrack.ai.profileId') || 'local-deterministic'; } catch { return 'local-deterministic'; }
  });
  const [aiDisabled, setAiDisabled] = useState(false);
  const [scopeMode, setScopeMode] = useState<'FOLLOW_PAGE' | 'PINNED'>('FOLLOW_PAGE');
  const [scopeSelection, setScopeSelection] = useState<'PAGE' | 'STUDENT' | 'EXAM' | 'CLASS' | 'SPECIFIED' | 'WORKSPACE'>('PAGE');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [sessions, setSessions] = useState<any[]>([]);
  const [sessionSearch, setSessionSearch] = useState('');
  const [detailCard, setDetailCard] = useState<{ card: EvidenceCard; runId?: string } | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const entriesRef = useRef<ChatEntry[]>(entries);
  entriesRef.current = entries;
  const runToEntry = useRef<Map<string, string>>(new Map());
  const pendingByRun = useRef<Map<string, AIRunEvent[]>>(new Map());
  const sessionRef = useRef<string | null>(null);
  sessionRef.current = sessionId;
  const lastContextRef = useRef<PageContext>(pageContext);

  // Detect page entity changes for clear non-silent switch indication.
  const contextChanged = useMemo(() => {
    const prev = lastContextRef.current;
    const changedStudent = Boolean(prev.studentId && pageContext.studentId && prev.studentId !== pageContext.studentId);
    const changedExam = Boolean(prev.examId && pageContext.examId && prev.examId !== pageContext.examId);
    const anyContextChange = prev.pageId !== pageContext.pageId || prev.studentId !== pageContext.studentId || prev.classId !== pageContext.classId;
    lastContextRef.current = pageContext;
    return { changedStudent, changedExam, anyContextChange };
  }, [pageContext]);

  const applyEvent = useCallback((ev: AIRunEvent) => {
    const existingId = runToEntry.current.get(ev.runId);
    if (!existingId) {
      const buf = pendingByRun.current.get(ev.runId) || [];
      buf.push(ev);
      pendingByRun.current.set(ev.runId, buf);
      return;
    }
    setEntries((prev) => prev.map((e) => {
      if (e.id !== existingId) return e;
      return eventReducer(e, ev);
    }));
  }, []);

  useEffect(() => {
    const unsub = window.studyAPI?.events?.onAIRunEvent((ev) => applyEvent(ev));
    return () => { if (typeof unsub === 'function') unsub(); };
  }, [applyEvent]);

  const refreshProfiles = useCallback(async () => {
    try {
      const p = await callApi<any[]>(() => window.studyAPI.ai.listProfiles());
      setProfiles(Array.isArray(p) ? p : []);
      const status = await callApi<any>(() => window.studyAPI.ai.getStatus());
      setAiDisabled(Boolean(status?.disabled));
    } catch { /* ignore transient */ }
  }, []);

  useEffect(() => { void refreshProfiles(); }, [refreshProfiles, open]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [entries, open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && open) setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener('studytrack:open-ai', onOpen);
    return () => window.removeEventListener('studytrack:open-ai', onOpen);
  }, []);

  const ensureSession = async (ctx: PageContext): Promise<string> => {
    if (sessionRef.current) return sessionRef.current;
    const r = await callApi<{ sessionId: string }>(() => window.studyAPI.ai.openSession({ context: ctx, scopeMode }));
    sessionRef.current = r.sessionId;
    setSessionId(r.sessionId);
    return r.sessionId;
  };

  const sendText = async (text: string) => {
    const clean = text.trim();
    if (!clean || disabledByAppLock) return;
    if (entries.some((e) => e.pending)) return;
    if (aiDisabled) return;

    const snapshot: PageContext = JSON.parse(JSON.stringify({
      ...pageContext,
      workspaceId: workspaceId && workspaceId !== 'initializing' ? workspaceId : pageContext.workspaceId,
      dataRevision: currentRevision || pageContext.dataRevision
    }));
    const clientRequestId = crypto.randomUUID();
    const userId = `u-${clientRequestId}`;
    const assistantId = `a-${clientRequestId}`;
    const pinnedIds = scopeMode === 'PINNED' && snapshot.studentId ? [snapshot.studentId] : undefined;

    setEntries((prev) => [
      ...prev,
      { id: userId, role: 'user', text: clean, blocks: [], cards: [], warnings: [] },
      { id: assistantId, role: 'assistant', text: clean, originalQuestion: clean, clientRequestId, pending: true, stateLabel: '正在发送请求…', blocks: [], cards: [], warnings: [], dataRevision: snapshot.dataRevision }
    ]);
    setInput('');
    try {
      const sid = await ensureSession(snapshot);
      const req: AIRequest = {
        sessionId: sid,
        clientRequestId,
        userText: clean,
        contextSnapshot: snapshot,
        scopeSelection,
        scopeMode: scopeMode === 'PINNED' ? 'PINNED' : scopeSelection === 'PAGE' ? 'FOLLOW_PAGE' : 'EXPLICIT_QUERY',
        pinnedIds,
        dataRevision: snapshot.dataRevision,
        providerProfileId: profileId
      };
      const r = await callApi<{ runId: string }>(() => window.studyAPI.ai.send(req));
      const runId = r.runId;
      runToEntry.current.set(runId, assistantId);
      setEntries((prev) => prev.map((e) => e.id === assistantId ? { ...e, runId } : e));
      const buffered = pendingByRun.current.get(runId) || [];
      pendingByRun.current.delete(runId);
      for (const ev of buffered) applyEvent(ev);
    } catch (err) {
      setEntries((prev) => prev.map((e) => e.id === assistantId ? { ...e, pending: false, error: { code: 'IO_ERROR', message: friendlyError(err) }, stateLabel: '未完成' } : e));
    }
  };

  const stopRun = async (entry: ChatEntry) => {
    if (!entry.runId) return;
    try { await callApi(() => window.studyAPI.ai.cancel({ runId: entry.runId })); } catch { /* ignore */ }
  };

  const newSession = async () => {
    sessionRef.current = null;
    setSessionId(null);
    setEntries([]);
    runToEntry.current.clear();
    pendingByRun.current.clear();
  };

  const loadSessions = async () => {
    try {
      const list = await callApi<any[]>(() => window.studyAPI.ai.listSessions({ search: sessionSearch || undefined, limit: 80 }));
      setSessions(Array.isArray(list) ? list : []);
    } catch { setSessions([]); }
  };

  useEffect(() => { if (historyOpen) void loadSessions(); }, [historyOpen, sessionSearch]);

  const openSessionFromHistory = async (s: any) => {
    try {
      const r = await callApi<{ items: any[] }>(() => window.studyAPI.ai.listMessages({ sessionId: s.id, page: 1, pageSize: 100 }));
      const items = r.items || [];
      const loaded: ChatEntry[] = [];
      for (const m of items) {
        const rev = m.dataRevision ?? undefined;
        if (m.role === 'USER') {
          loaded.push({ id: String(m.id), role: 'user', text: String(m.localContent || m.sanitizedContent || m.content || ''), blocks: [], cards: [], warnings: [], dataRevision: rev });
        } else {
          let ctx: any = null;
          try { ctx = typeof m.contextSnapshotJson === 'string' ? JSON.parse(m.contextSnapshotJson) : m.contextSnapshotJson; } catch { ctx = null; }
          const snap = ctx?.uiSnapshot || null;
          const runId = String(ctx?.runId || snap?.runId || '') || undefined;
          const stale = rev !== undefined && currentRevision > rev;
          const hasBlocks = Boolean(snap && Array.isArray(snap.blocks) && snap.blocks.length > 0);
          loaded.push({
            id: String(m.id), role: 'assistant', text: '', dataRevision: rev,
            ...(runId ? { runId } : {}),
            blocks: hasBlocks ? snap.blocks : (m.localContent || m.content ? [{ type: 'narrative', title: '历史会话记录（截至当时数据版本）', content: String(m.localContent || m.content), factRefs: [], verification: 'INTERPRETATION' }] : []),
            cards: hasBlocks && Array.isArray(snap.cards) ? snap.cards : [],
            warnings: stale ? ['历史消息按当时数据版本保留；如需当前数据请重新提问。'] : [],
            stateLabel: stale ? '历史会话记录（数据已更新）' : '历史会话记录'
          });
        }
      }
      sessionRef.current = s.id;
      setSessionId(s.id);
      setEntries(loaded);
      setHistoryOpen(false);
    } catch (err) {
      window.alert(friendlyError(err));
    }
  };

  const resolveClarification = async (entry: ChatEntry, alias: string) => {
    if (!entry.clarification) return;
    const token = entry.clarification.token;
    setEntries((prev) => prev.map((e) => e.id === entry.id ? { ...e, clarification: undefined, pending: true, stateLabel: '已确认对象，继续查询…' } : e));
    try {
      await callApi(() => window.studyAPI.ai.resolveClarification({ clarificationToken: token, selectedAlias: alias, runId: entry.runId }));
    } catch (err) {
      setEntries((prev) => prev.map((e) => e.id === entry.id ? { ...e, pending: false, error: { code: 'IO_ERROR', message: friendlyError(err) } } : e));
    }
  };

  const decideConsent = async (entry: ChatEntry, decision: 'APPROVE' | 'REJECT') => {
    if (!entry.consent) return;
    const { token, checked } = entry.consent;
    setEntries((prev) => prev.map((e) => e.id === entry.id ? { ...e, consent: undefined, pending: decision === 'APPROVE', stateLabel: decision === 'APPROVE' ? '已批准所选范围，开始受控查询…' : '已拒绝出站授权' } : e));
    try {
      await callApi(() => window.studyAPI.ai.authorize({ consentToken: token, decision, categories: checked }));
    } catch (err) {
      setEntries((prev) => prev.map((e) => e.id === entry.id ? { ...e, pending: false, error: { code: 'IO_ERROR', message: friendlyError(err) } } : e));
    }
  };

  const openEvidenceDetail = (card: EvidenceCard, runId?: string) => {
    const rid = runId || entries.find((e) => e.cards.some((c) => c.evidenceId === card.evidenceId))?.runId;
    setDetailCard({ card, ...(rid ? { runId: rid } : {}) });
  };

  const selectedProfile = useMemo(() => profiles.find((p) => p.id === profileId), [profiles, profileId]);
  const anyPending = entries.some((e) => e.pending);
  const examples = pageContext.studentId ? HISTORY_EXAMPLES_STUDENT : pageContext.examId ? HISTORY_EXAMPLES_EXAM : HISTORY_EXAMPLES_EMPTY;

  const isLocalDeterministic = profileId === 'local-deterministic' || selectedProfile?.model === 'local-deterministic';

  return (
    <>
      {/* V2 responsive side panel (opened from page 问 AI buttons via window event; no fixed floating layer). */}
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        placement="right"
        width={expanded ? 'min(820px, 96vw)' : 'min(500px, 96vw)'}
        closable={false}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
      <section
        aria-label="学情 AI 助教侧栏"
        data-testid="ai-panel"
        style={{ display: 'flex', flexDirection: 'column', background: '#ffffff', height: '100%', width: '100%', overflow: 'hidden' }}
      >
        <header style={{ padding: '10px 14px', background: '#133a5e', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexShrink: 0 }}>
          <Space size={8}>
            <RobotOutlined />
            <strong style={{ fontSize: 14 }}>学情 AI 助手</strong>
            <Tag color={isLocalDeterministic ? 'cyan' : 'blue'} style={{ fontSize: 11, marginInlineEnd: 0 }}>
              {isLocalDeterministic ? '本地确定性·真实查询' : '大模型·受控只读'}
            </Tag>
          </Space>
          <Space size={2}>
            <Tooltip title="会话历史与搜索"><Button type="text" size="small" style={{ color: '#fff' }} icon={<HistoryOutlined />} onClick={() => setHistoryOpen(true)} aria-label="AI会话历史" /></Tooltip>
            <Tooltip title="新建会话"><Button type="text" size="small" style={{ color: '#fff' }} icon={<PlusOutlined />} onClick={() => void newSession()} aria-label="新建会话" /></Tooltip>
            <Tooltip title={expanded ? '收起为紧凑面板' : '展开宽面板'}><Button type="text" size="small" style={{ color: '#fff' }} icon={<DownOutlined />} onClick={() => setExpanded((v) => !v)} /></Tooltip>
            <Tooltip title="收起面板（保留对话和页面筛选）"><Button type="text" size="small" style={{ color: '#fff' }} icon={<CloseOutlined />} onClick={() => setOpen(false)} aria-label="收起AI面板" /></Tooltip>
          </Space>
        </header>

        {/* Scope & context bar */}
        <div style={{ padding: '8px 12px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', flexShrink: 0 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 }}>
            <Tag color="teal" style={{ marginInlineEnd: 0 }}>学科：历史</Tag>
            <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>{statusLabel(pageContext.pageId)}</Tag>
            {pageContext.studentId ? <Tag color="purple" style={{ marginInlineEnd: 0 }}>当前学生</Tag> : null}
            {pageContext.classId ? <Tag color="blue" style={{ marginInlineEnd: 0 }}>当前班级</Tag> : null}
            {pageContext.examId ? <Tag color="indigo" style={{ marginInlineEnd: 0 }}>当前考试</Tag> : null}
            <Tag style={{ marginInlineEnd: 0 }}>数据版本 R{currentRevision}</Tag>
            <Space size={4} style={{ marginLeft: 'auto', fontSize: 12 }}>
              {scopeMode === 'PINNED' ? <LockOutlined style={{ color: '#b45309' }} /> : <UnlockOutlined style={{ color: '#64748b' }} />}
              <Switch size="small" checked={scopeMode === 'PINNED'} onChange={(checked) => setScopeMode(checked ? 'PINNED' : 'FOLLOW_PAGE')} aria-label="锁定会话对象" />
              <span style={{ color: '#64748b', fontSize: 12 }}>{scopeMode === 'PINNED' ? '锁定对象' : '随页更新'}</span>
            </Space>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Select
              size="small"
              aria-label="AI模型配置选择"
              data-testid="ai-profile-select"
              style={{ minWidth: 200, flex: 1 }}
              styles={{ popup: { root: { zIndex: 1300 } } }}
              value={profileId}
              onChange={(v) => { setProfileId(v); try { localStorage.setItem('studytrack.ai.profileId', v); } catch { /* ignore */ } }}
              options={profiles.map((p: any) => ({
                value: p.id,
                label: p.id === 'local-deterministic' ? '本地检索助手（离线·全量数据问答）' : `${p.name || p.model} [${p.serviceMode === 'EXTERNAL' ? '外部' : p.serviceMode === 'INTRANET_APPROVED' ? '内网' : '本机'}]${!p.hasCredential && p.serviceMode === 'EXTERNAL' ? '（未配密钥）' : ''}`
              }))}
            />
            <Select
              size="small"
              aria-label="AI查询范围选择"
              style={{ width: 130 }}
              styles={{ popup: { root: { zIndex: 1300 } } }}
              value={scopeSelection}
              onChange={(v) => setScopeSelection(v)}
              options={[
                { value: 'PAGE', label: '当前页范围' },
                { value: 'STUDENT', label: '当前学生' },
                { value: 'CLASS', label: '当前班级' },
                { value: 'EXAM', label: '指定考试' },
                { value: 'WORKSPACE', label: '授权工作区' }
              ]}
            />
          </div>
          {contextChanged.changedStudent || contextChanged.changedExam ? (
            <div style={{ marginTop: 6, fontSize: 12, color: '#92400e' }}>
              页面对象已变化：{scopeMode === 'PINNED' ? '当前会话锁定原对象，不会因切页静默换人；如需讨论新对象请选择“随页更新”或新建会话。' : '追问时请留意上方范围标签，发送瞬间会冻结明确上下文。'}
            </div>
          ) : null}
          {isLocalDeterministic ? (
            <div style={{ marginTop: 6, fontSize: 11, color: '#155e75' }}>
              当前为本地确定性模式：0 网络外发，使用规则解析问法并调用真实只读分析工具计算，结果标注“本地确定性·非大模型生成”。
            </div>
          ) : (
            <div style={{ marginTop: 6, fontSize: 11, color: '#64748b' }}>
              外部模型默认不外发：首次发送将预览并请求授权；个人成绩明细默认不勾选，凭据加密保存。
            </div>
          )}
          {aiDisabled ? <Alert style={{ marginTop: 6 }} type="warning" banner message="AI 功能已被禁用。可在设置页重新启用；非 AI 业务不受影响。" /> : null}
        </div>

        {/* Messages */}
        <div ref={scrollRef} className="ai-panel-scroll" data-testid="ai-messages" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px', background: '#fbfcfe' }}>
          {entries.length === 0 ? (
            <div style={{ padding: '14px 4px' }}>
              <Typography.Text strong style={{ color: '#133a5e', fontSize: 13 }}>基于当前页面上下文，通过真实业务数据回答</Typography.Text>
              <div style={{ fontSize: 12, color: '#64748b', margin: '6px 0 10px' }}>支持跨页面多轮、只读历史业务查询、事实与解释分离、证据下钻；不会改成绩、删考试或导出全库。</div>
              <Space wrap size={6}>
                {examples.map((q) => (
                  <Button key={q} size="small" style={{ fontSize: 12 }} onClick={() => void sendText(q)}>{q}</Button>
                ))}
              </Space>
            </div>
          ) : null}

          {entries.map((e) => {
            if (e.role === 'user') {
              return (
                <div key={e.id} style={{ display: 'flex', justifyContent: 'flex-end', margin: '8px 0' }}>
                  <div style={{ maxWidth: '86%', background: '#1677ff', color: '#fff', padding: '8px 11px', borderRadius: 8, fontSize: 13, whiteSpace: 'pre-wrap' }}>{e.text}</div>
                </div>
              );
            }
            const isStale = e.dataRevision !== undefined && currentRevision > e.dataRevision && !e.pending;
            return (
              <div key={e.id} data-testid="ai-assistant-message" style={{ margin: '8px 0 12px', background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <Space size={4} wrap>
                    {e.pending ? <Spin size="small" /> : null}
                    <span style={{ fontSize: 12, color: e.state === 'CANCELLED' || (e.error && e.blocks.length === 0) ? '#b45309' : '#133a5e', fontWeight: 600 }}>{e.stateLabel || (e.pending ? '处理中…' : '已完成')}</span>
                    {e.source === 'LOCAL_DETERMINISTIC' ? <Tag color="cyan" style={{ fontSize: 10, marginInlineEnd: 0 }}>本地确定性·非大模型</Tag> : e.source === 'MODEL' ? <Tag color={e.error ? 'default' : 'blue'} style={{ fontSize: 10, marginInlineEnd: 0 }}>{e.error ? '本地检索结果' : '模型编排'}</Tag> : null}
                    {e.dataRevision !== undefined ? <span style={{ fontSize: 11, color: '#64748b' }}>数据截至 R{e.dataRevision}</span> : null}
                    {e.usage ? <span style={{ fontSize: 11, color: '#64748b' }}>模型报告 Tokens {e.usage.promptTokens}+{e.usage.completionTokens}</span> : null}
                  </Space>
                  {e.pending ? (
                    <Button size="small" danger icon={<StopOutlined />} onClick={() => void stopRun(e)} data-testid="ai-stop-btn">停止</Button>
                  ) : null}
                </div>

                {isStale ? (
                  <div style={{ marginTop: 6, fontSize: 11.5, color: '#64748b', background: '#f8fafc', border: '1px solid #eef2f6', borderLeft: '3px solid #d6b46a', borderRadius: 6, padding: '5px 9px', lineHeight: 1.65 }}>
                    数据已更新（当前 R{currentRevision}，本回答截至 R{e.dataRevision}），旧结果不冒充当前统计。
                    <Button size="small" type="link" style={{ padding: '0 4px', fontSize: 11.5 }} onClick={() => void sendText(e.originalQuestion || e.text)}>按最新数据重问</Button>
                  </div>
                ) : null}

                {e.toolLogs && e.toolLogs.length > 0 && (e.pending || e.blocks.length === 0) ? (
                  <div style={{ fontSize: 11, color: '#64748b', margin: '6px 0', background: '#f8fafc', padding: '4px 8px', borderRadius: 4 }}>
                    {e.toolLogs.slice(-4).map((t, i) => <div key={i}>工具 {t.tool}：{t.message || t.state}</div>)}
                  </div>
                ) : null}

                {/* Clarification card */}
                {e.clarification ? (
                  <div data-testid="ai-clarification" style={{ marginTop: 8, border: '1px solid #93c5fd', background: '#eff6ff', borderRadius: 6, padding: 8 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>请确认要查询的对象（名称只在本地显示，选择前不会外发）：</div>
                    <Space wrap size={6}>
                      {e.clarification.options.map((opt) => (
                        <Button key={opt.alias} size="small" onClick={() => void resolveClarification(e, opt.alias)}>{opt.label}</Button>
                      ))}
                    </Space>
                  </div>
                ) : null}

                {/* Consent card */}
                {e.consent ? (
                  <div data-testid="ai-consent-card" style={{ marginTop: 8, border: '1px solid #f5c26b', background: '#fffbeb', borderRadius: 6, padding: 8 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: '#92400e' }}>外部模型出站数据授权确认</div>
                    <div style={{ fontSize: 12, marginTop: 4 }}>目标主机：<strong>{e.consent.targetHost}</strong>（当前 0 字节外发）</div>
                    <div style={{ fontSize: 12, marginTop: 4, whiteSpace: 'pre-wrap' }}>{e.consent.scopeSummary}</div>
                    <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {e.consent.categories.map((cat) => (
                        <Checkbox
                          key={cat}
                          checked={e.consent!.checked.includes(cat)}
                          onChange={(ev) => {
                            setEntries((prev) => prev.map((x) => x.id === e.id && x.consent
                              ? { ...x, consent: { ...x.consent, checked: ev.target.checked ? [...x.consent.checked, cat] : x.consent.checked.filter((c) => c !== cat) } } : x));
                          }}
                        >
                          <span style={{ fontSize: 12 }}>{CATEGORY_LABELS[cat] || cat}</span>
                        </Checkbox>
                      ))}
                    </div>
                    <Space style={{ marginTop: 8 }}>
                      <Button size="small" type="primary" disabled={e.consent.checked.length === 0} onClick={() => void decideConsent(e, 'APPROVE')}>批准所选范围并继续</Button>
                      <Button size="small" onClick={() => void decideConsent(e, 'REJECT')}>拒绝（不外发）</Button>
                    </Space>
                  </div>
                ) : null}

                {e.warnings.length > 0 ? <AnswerNotices warnings={e.warnings} /> : null}

                {e.blocks.filter((b) => !(e.error && isModelFailureLimitation(b))).map((b, i) => <BlockView key={`${e.id}-b-${i}`} b={b} />)}

                {e.cards.length > 0 ? (
                  <Collapse
                    size="small"
                    ghost
                    style={{ marginTop: 6, background: '#fafbfe', borderRadius: 6 }}
                    items={[{
                      key: 'cards',
                      label: <span style={{ fontSize: 12, fontWeight: 600, color: '#133a5e' }}><DatabaseOutlined /> 可核查证据卡片（{e.cards.length}）</span>,
                      children: <div>{e.cards.map((c) => <EvidenceCardView key={c.evidenceId} card={c} onOpenDetail={(card) => void openEvidenceDetail(card, e.runId)} />)}</div>
                    }]}
                  />
                ) : null}

                {e.error ? <AssistantErrorNotice error={e.error} hasBlocks={e.blocks.length > 0} /> : null}
              </div>
            );
          })}
        </div>

        {/* Input footer */}
        <footer style={{ padding: '8px 10px', borderTop: '1px solid #e2e8f0', background: '#fff', flexShrink: 0 }}>
          <Input.TextArea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={aiDisabled ? 'AI 已禁用（请到设置页启用）' : `针对当前上下文提问，Enter 发送 / Shift+Enter 换行`}
            autoSize={{ minRows: 1, maxRows: 4 }}
            disabled={aiDisabled || disabledByAppLock}
            data-testid="ai-input"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void sendText(input);
              }
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
            <span style={{ fontSize: 11, color: '#94a3b8' }}>只读工具 · 不改成绩 · 事实与建议分离 · {sessionId ? '多轮会话中' : '新会话'}</span>
            <Space size={6}>
              {anyPending ? (
                <Button size="small" danger icon={<StopOutlined />} onClick={() => {
                  for (const e of entries) if (e.pending) void stopRun(e);
                }}>全部停止</Button>
              ) : null}
              <Button size="small" type="primary" icon={<SendOutlined />} disabled={!input.trim() || anyPending || aiDisabled} onClick={() => void sendText(input)} data-testid="ai-send-btn">发送</Button>
            </Space>
          </div>
        </footer>
      </section>
      </Drawer>

      {/* Session history modal */}
      <Modal
        title="本地会话历史（仅存本机，可搜索与清理）"
        open={historyOpen}
        onCancel={() => setHistoryOpen(false)}
        footer={<Button onClick={() => setHistoryOpen(false)}>关闭</Button>}
        width={640}
      >
        <Space style={{ marginBottom: 10, width: '100%' }} wrap>
          <Input.Search placeholder="按会话标题搜索" value={sessionSearch} onChange={(e) => setSessionSearch(e.target.value)} onSearch={() => void loadSessions()} style={{ width: 260 }} allowClear />
          <Button danger size="small" icon={<DeleteOutlined />} onClick={async () => {
            if (!window.confirm('确认清理当前选中的全部本地 AI 会话记录？业务成绩与跟进数据不受影响。')) return;
            await callApi(() => window.studyAPI.ai.clearHistory({ scope: 'ALL', confirm: true }));
            await newSession();
            await loadSessions();
          }}>清空本地会话</Button>
        </Space>
        <List
          size="small"
          dataSource={sessions}
          locale={{ emptyText: '暂无历史会话' }}
          renderItem={(s: any) => (
            <List.Item
              actions={[
                <Button key="open" size="small" type="link" onClick={() => void openSessionFromHistory(s)}>打开</Button>,
                <Button key="del" size="small" type="link" danger onClick={async () => {
                  await callApi(() => window.studyAPI.ai.clearHistory({ scope: 'SESSION', sessionId: s.id, confirm: true }));
                  if (sessionId === s.id) await newSession();
                  await loadSessions();
                }}>删除</Button>
              ]}
            >
              <List.Item.Meta
                title={s.title || '未命名会话'}
                description={`更新：${formatDateTime(s.updatedAt)} · 消息数 ${s.messageCount ?? '—'} · ${s.scopeMode || ''}`}
              />
            </List.Item>
          )}
        />
      </Modal>

      {/* Evidence detail modal */}
      <EvidenceDetailModal target={detailCard} onClose={() => setDetailCard(null)} />
    </>
  );
}
