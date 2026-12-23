import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Checkbox, Collapse, Divider, Input, List, Modal, Select, Space, Spin, Switch, Tag, Tooltip, Typography } from 'antd';
import {
  CloseOutlined, DeleteOutlined, DownOutlined, HistoryOutlined, PlusOutlined, RobotOutlined,
  SendOutlined, StopOutlined, LockOutlined, UnlockOutlined, DatabaseOutlined, RightOutlined
} from '@ant-design/icons';
import type { AIResult, AIRunEvent, AnswerBlock, EvidenceCard, PageContext, AIRequest } from '../../../shared/contracts/ai';
import { callApi, friendlyError } from '../../api';
import { useContextStore } from '../../stores/context';
import { formatDateTime, statusLabel } from '../../utils/format';

interface ChatEntry {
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

const CATEGORY_LABELS: Record<string, string> = {
  QUESTION_TEXT: '脱敏后的问题文本（替换已知姓名/编号）',
  AGGREGATE: '班级/群体聚合统计（小样本群体自动抑制）',
  INDIVIDUAL_DETAIL: '个人成绩/排名明细（仅以本 run 匿名别名发送，需单独许可）'
};

const EXAMPLES: Record<string, string[]> = {
  'student-detail': ['他的数学成绩和排名趋势怎样？', '他最近在同口径下进步还是退步了？', '他的市排名是多少？', '建立跟进后目标变化怎么看？'],
  dashboard: ['最近进步最多的五人是谁？列依据', '全班各科均分和有效人数是多少？', '目前有哪些关注信号？', '缺考、未选考和数据覆盖情况怎样？'],
  compare: ['最近进步最多的五人是谁？列依据', '同口径退步明显的学生有哪些？'],
  'class-analysis': ['全班各科均分和有效人数是多少？', '班级最近几次考试趋势怎样？', '有哪些关注信号？'],
  'question-analysis': ['全班历史选择题低于3分的有多少人？列证据', '这道题班内得分率和失分情况怎样？'],
  knowledge: ['哪些知识点得分表现偏低？证据是否充分？'],
  'exam-list': ['各考试的数据覆盖和缺考情况怎样？'],
  'exam-detail': ['这次考试的数据质量和科目覆盖怎样？', '本次考试均分和有效人数？'],
  followup: ['目前有关注或跟进中的学生吗？', '近期有哪些待复查事项？'],
  data: ['当前导入数据覆盖和异常有哪些？'],
  settings: ['AI 当前如何连接业务数据？'],
  reports: ['报告数据口径和版本怎样核对？'],
  'student-list': ['本班有哪些学生档案？', '最近进步最多的五人是谁？']
};

function eventReducer(entry: ChatEntry, ev: AIRunEvent): ChatEntry {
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
      next.toolLogs = [...(next.toolLogs || []), { tool: ev.tool, message: ev.message, state: ev.state }].slice(-30);
      next.stateLabel = `查询中：${ev.tool}`;
      break;
    case 'EVIDENCE':
      if (!next.cards.some((c) => c.evidenceId === ev.card.evidenceId)) next.cards.push(ev.card);
      break;
    case 'ANSWER_BLOCK':
      next.streamedBlocks = [...(next.streamedBlocks || []), ev.block];
      break;
    case 'WARNING':
      next.warnings.push(ev.message);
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
      next.stateLabel = r.state === 'CANCELLED' ? '已取消' : r.status === 'COMPLETE' ? '已完成' : r.status === 'PARTIAL' ? '已完成（含限制或部分结果）' : r.status === 'CLARIFICATION' ? '需要补充信息' : '未完成';
      next.blocks = r.answerBlocks?.length ? r.answerBlocks : (entry.streamedBlocks || []);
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

function EvidenceCardView({ card, onOpenDetail }: { card: EvidenceCard; onOpenDetail: (c: EvidenceCard) => void }) {
  const navigate = useNavigate();
  const jump = () => {
    const a = card.localAction;
    if (!a) return;
    if (a.kind === 'OPEN_STUDENT') navigate(`/students/${encodeURIComponent(a.entityId)}`);
    else if (a.kind === 'OPEN_EXAM') navigate(`/exams/${encodeURIComponent(a.entityId)}`);
    else if (a.kind === 'OPEN_COMPARE') navigate('/compare');
    else if (a.kind === 'OPEN_QUESTION') navigate(`/questions?questionId=${encodeURIComponent(a.entityId)}`);
    else navigate('/data');
  };
  const previewVals = (card.values || []).slice(0, 3);
  return (
    <div style={{ border: '1px solid #e2e8f0', borderRadius: 6, padding: '8px 10px', background: '#fbfdff', marginBottom: 6 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 12, color: '#133a5e' }}>{card.label}</strong>
        <Space size={4}>
          <Tag style={{ fontSize: 11, marginInlineEnd: 0 }}>R{card.dataRevision}</Tag>
          {card.localAction ? <Button size="small" type="link" style={{ padding: 0, fontSize: 12 }} onClick={jump}>下钻 <RightOutlined style={{ fontSize: 10 }} /></Button> : null}
          <Button size="small" type="link" style={{ padding: 0, fontSize: 12 }} onClick={() => onOpenDetail(card)}>详情</Button>
        </Space>
      </div>
      <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>{card.querySummary}</div>
      {previewVals.length > 0 ? (
        <div style={{ fontSize: 12, marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {previewVals.map((v, i) => (
            <span key={i} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {v.value === null || v.value === undefined ? '—' : Number(v.value.toFixed(v.precision ?? 1))}{v.unit === 'percent' ? '%' : v.unit === 'point' ? '分' : v.unit === 'rank' ? '名' : ''}
            </span>
          ))}
        </div>
      ) : null}
      <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>可核查来源 {card.sourceRefs?.length || 0} 处 · 指标版本 {card.metricVersion}</div>
    </div>
  );
}

function BlockView({ b }: { b: AnswerBlock }) {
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
  if (b.type === 'suggestion' || b.verification === 'INTERPRETATION') {
    return (
      <Alert style={{ margin: '6px 0' }} type="info" showIcon={false}
        message={<div style={{ fontSize: 12 }}><Tag color="blue" style={{ fontSize: 11 }}>解释与建议 · 待教师核查</Tag><div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{b.content}</div></div>} />
    );
  }
  if (b.type === 'limitation') {
    return (
      <Alert style={{ margin: '6px 0' }} type="warning" showIcon
        message={<div style={{ fontSize: 12 }}><strong>{b.title || '数据限制 / 说明'}</strong><div style={{ marginTop: 3, whiteSpace: 'pre-wrap' }}>{b.content}</div></div>} />
    );
  }
  if (b.type === 'clarification') {
    return <Alert style={{ margin: '6px 0' }} type="info" message={b.content} />;
  }
  return (
    <div style={{ margin: '6px 0', fontSize: 12.5, whiteSpace: 'pre-wrap' }}>
      {b.verification === 'UNVERIFIED' ? <Tag color="orange">未通过核验说明</Tag> : null}
      {b.content}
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
  const [detailEvidence, setDetailEvidence] = useState<any>(null);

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
        if (m.role === 'USER') {
          loaded.push({ id: String(m.id), role: 'user', text: String(m.localContent || m.sanitizedContent || m.content || ''), blocks: [], cards: [], warnings: [], dataRevision: m.dataRevision ?? undefined });
        } else {
          loaded.push({
            id: String(m.id), role: 'assistant', text: '', dataRevision: m.dataRevision ?? undefined,
            blocks: m.localContent || m.content ? [{ type: 'narrative', title: '历史会话记录（截至当时数据版本）', content: String(m.localContent || m.content), factRefs: [], verification: 'INTERPRETATION' }] : [],
            cards: [], warnings: ['历史消息按当时数据版本保留；如需当前数据请重新提问。']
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

  const openEvidenceDetail = async (card: EvidenceCard, runId?: string) => {
    setDetailCard({ card, runId });
    setDetailEvidence(null);
    const rid = runId || entries.find((e) => e.cards.some((c) => c.evidenceId === card.evidenceId))?.runId;
    if (rid) {
      try {
        const r = await callApi<any>(() => window.studyAPI.ai.getEvidence({ runId: rid, evidenceId: card.evidenceId }));
        setDetailEvidence(r);
      } catch { setDetailEvidence(null); }
    }
  };

  const selectedProfile = useMemo(() => profiles.find((p) => p.id === profileId), [profiles, profileId]);
  const anyPending = entries.some((e) => e.pending);
  const examples = EXAMPLES[pageContext.pageId] || EXAMPLES.dashboard;

  const isLocalDeterministic = profileId === 'local-deterministic' || selectedProfile?.model === 'local-deterministic';

  return (
    <>
      {/* Persistent floating entry; mounted outside Outlet so route/filter state is untouched */}
      <div
        data-testid="ai-floating-entry"
        style={{ position: 'fixed', right: 20, bottom: 20, zIndex: 1100, display: open ? 'none' : 'block' }}
      >
        <Button
          type="primary"
          size="large"
          shape="round"
          icon={<RobotOutlined />}
          aria-label="打开学情 AI 助手"
          onClick={() => setOpen(true)}
          style={{ height: 48, padding: '0 20px', boxShadow: '0 6px 20px rgba(19,58,94,0.25)', background: '#135d8c', borderColor: '#135d8c' }}
        >
          学情 AI 助手
        </Button>
      </div>

      {/* Kept mounted while collapsed so drafts, streaming and scroll position survive close/reopen */}
      <section
        aria-label="全局学情 AI 助手面板"
        data-testid="ai-panel"
        style={{
          position: 'fixed',
          right: 16,
          bottom: open ? 16 : -20,
          width: expanded ? 'min(860px, calc(100vw - 32px))' : 'min(500px, calc(100vw - 32px))',
          height: expanded ? 'calc(100vh - 32px)' : 'min(660px, calc(100vh - 92px))',
          zIndex: 1200,
          display: open ? 'flex' : 'none',
          flexDirection: 'column',
          background: '#ffffff',
          borderRadius: 10,
          border: '1px solid #cfdbe8',
          boxShadow: '0 14px 42px rgba(15,45,74,0.24)',
          overflow: 'hidden'
        }}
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
            <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>页面：{statusLabel(pageContext.pageId)}</Tag>
            {pageContext.studentId ? <Tag color="purple" style={{ marginInlineEnd: 0 }}>学生：{pageContext.studentId.slice(0, 8)}…</Tag> : null}
            {pageContext.classId ? <Tag color="blue" style={{ marginInlineEnd: 0 }}>班级已选</Tag> : null}
            {pageContext.subjectCode ? <Tag style={{ marginInlineEnd: 0 }}>学科：{pageContext.subjectCode}</Tag> : null}
            <Tag style={{ marginInlineEnd: 0 }}>R{currentRevision}</Tag>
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
                label: p.id === 'local-deterministic' ? '本地确定性助手（离线·真实业务查询）' : `${p.name || p.model} [${p.serviceMode === 'EXTERNAL' ? '外部' : p.serviceMode === 'INTRANET_APPROVED' ? '内网' : '本机'}]${!p.hasCredential && p.serviceMode === 'EXTERNAL' ? '（未配密钥）' : ''}`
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
              <div style={{ fontSize: 12, color: '#64748b', margin: '6px 0 10px' }}>支持跨页面多轮、只读 13 类工具查询、事实与解释分离、证据下钻；不会改成绩、删考试或导出全库。</div>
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
                    <span style={{ fontSize: 12, color: e.state === 'CANCELLED' || e.error ? '#b45309' : '#133a5e', fontWeight: 600 }}>{e.stateLabel || (e.pending ? '处理中…' : '已完成')}</span>
                    {e.source === 'LOCAL_DETERMINISTIC' ? <Tag color="cyan" style={{ fontSize: 10, marginInlineEnd: 0 }}>本地确定性·非大模型</Tag> : e.source === 'MODEL' ? <Tag color="blue" style={{ fontSize: 10, marginInlineEnd: 0 }}>模型编排</Tag> : null}
                    {e.dataRevision !== undefined ? <span style={{ fontSize: 11, color: '#64748b' }}>数据截至 R{e.dataRevision}</span> : null}
                    {e.usage ? <span style={{ fontSize: 11, color: '#64748b' }}>模型报告 Tokens {e.usage.promptTokens}+{e.usage.completionTokens}</span> : null}
                  </Space>
                  {e.pending ? (
                    <Button size="small" danger icon={<StopOutlined />} onClick={() => void stopRun(e)} data-testid="ai-stop-btn">停止</Button>
                  ) : null}
                </div>

                {isStale ? (
                  <Alert
                    style={{ marginTop: 6 }}
                    type="warning"
                    message={<span style={{ fontSize: 12 }}>数据已更新（当前 R{currentRevision}，本回答截至 R{e.dataRevision}），旧结果不冒充当前统计。
                      <Button size="small" type="link" onClick={() => void sendText(e.originalQuestion || e.text)}>按最新数据重问</Button></span>}
                  />
                ) : null}

                {e.error ? (
                  <Alert style={{ marginTop: 6 }} type="error" showIcon message={<span style={{ fontSize: 12 }}><Tag color="red" style={{ fontSize: 10 }}>{e.error.code}</Tag>{e.error.message}</span>}
                    description={e.error.code === 'MODEL_NOT_CONFIGURED' || e.error.code === 'MODEL_TIMEOUT' || e.error.code === 'IO_ERROR' ? '非 AI 功能（导入、统计、导出、备份）仍可正常使用；可改用本地确定性助手查询真实数据。' : undefined} />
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

                {e.warnings.length > 0 ? (
                  <div style={{ marginTop: 6, fontSize: 11, color: '#92400e' }}>{e.warnings.slice(0, 5).map((w, i) => <div key={i}>提示：{w}</div>)}</div>
                ) : null}

                {e.blocks.map((b, i) => <BlockView key={`${e.id}-b-${i}`} b={b} />)}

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
      <Modal
        title="证据卡核查详情（本地视图）"
        open={Boolean(detailCard)}
        onCancel={() => { setDetailCard(null); setDetailEvidence(null); }}
        width={680}
        footer={<Button onClick={() => { setDetailCard(null); setDetailEvidence(null); }}>关闭</Button>}
      >
        {detailCard ? (
          <div>
            <Typography.Paragraph><strong>{detailCard.card.label}</strong>（dataRevision {detailCard.card.dataRevision}，metricVersion {detailCard.card.metricVersion}）</Typography.Paragraph>
            <Typography.Paragraph type="secondary">{detailCard.card.querySummary}</Typography.Paragraph>
            <Divider style={{ margin: '8px 0' }} />
            <div style={{ fontSize: 12, fontWeight: 600 }}>核查数值</div>
            <pre style={{ maxHeight: 200, overflow: 'auto', background: '#f8fafc', padding: 8, fontSize: 11 }}>{JSON.stringify(detailCard.card.values, null, 2)}</pre>
            <div style={{ fontSize: 12, fontWeight: 600 }}>来源引用数：{detailCard.card.sourceRefs?.length || 0}</div>
            {detailEvidence ? <div style={{ marginTop: 8, fontSize: 12, color: '#166534' }}>已从本地持久化证据库核验并读取（非仅模型文本）。</div> : null}
          </div>
        ) : null}
      </Modal>
    </>
  );
}
